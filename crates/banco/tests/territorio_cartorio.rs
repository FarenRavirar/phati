//! Cartório e matrícula (spec 022 T1.7b, parcial; D231 e D232): alias pelo CNS, um principal por CNS, matrícula com
//! número único por empresa, independente do cartório. Caminho feliz e infeliz. Ainda não cobertos (pendentes do
//! T1.7b): linhagem N:N, histórico versionado, transferência do principal, auditoria e negativos de RLS por papel app.
mod common;

use sqlx::PgPool;

const EMPRESA_A: i64 = 9901;
const EMPRESA_B: i64 = 9902;
const FAZENDA_A: i64 = 9911;
const FAZENDA_B: i64 = 9913;

/// Valor único por execução: o banco de teste é compartilhado e as restrições são globais.
fn unico() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos()
}

async fn preparar(pool: &PgPool) {
    common::semear_territorio_sintetico(pool).await;
    sqlx::query("INSERT INTO app.empresa (id,nome) VALUES (9902,'Cartorio J022 Empresa B') ON CONFLICT DO NOTHING")
        .execute(pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO app.fazenda (id,empresa_id,nome) VALUES (9913,9902,'Cartorio J022 Fazenda B') ON CONFLICT DO NOTHING")
        .execute(pool)
        .await
        .unwrap();
}

async fn criar_cartorio(
    pool: &PgPool,
    empresa: i64,
    cns: &str,
    principal: Option<i64>,
) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(
        "INSERT INTO app.cartorio (empresa_id, nome, comarca, uf, cns, principal_id)
         VALUES ($1, 'Cartorio J022', 'Comarca Sintetica', 'PR', $2, $3) RETURNING id",
    )
    .bind(empresa)
    .bind(cns)
    .bind(principal)
    .fetch_one(pool)
    .await
}

async fn criar_matricula(
    pool: &PgPool,
    empresa: i64,
    fazenda: i64,
    cartorio: i64,
    numero: &str,
) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(
        "INSERT INTO app.matricula (empresa_id, fazenda_id, cartorio_id, numero)
         VALUES ($1, $2, $3, $4) RETURNING id",
    )
    .bind(empresa)
    .bind(fazenda)
    .bind(cartorio)
    .bind(numero)
    .fetch_one(pool)
    .await
}

fn restricao(erro: &sqlx::Error) -> (String, String) {
    let banco = erro.as_database_error().expect("erro do banco");
    (
        banco.code().map(|c| c.to_string()).unwrap_or_default(),
        banco.constraint().unwrap_or_default().to_owned(),
    )
}

#[tokio::test]
async fn cns_igual_em_outra_empresa_vira_alias_e_so_um_principal() {
    let pool: PgPool = common::banco().await;
    preparar(&pool).await;
    let cns = format!("{:06}", unico() % 1_000_000);
    let principal = criar_cartorio(&pool, EMPRESA_A, &cns, None)
        .await
        .expect("principal novo");
    let alias = criar_cartorio(&pool, EMPRESA_B, &cns, Some(principal))
        .await
        .expect("mesmo CNS em outra empresa entra como alias do principal");
    let apontado: i64 = sqlx::query_scalar("SELECT principal_id FROM app.cartorio WHERE id=$1")
        .bind(alias)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(apontado, principal);

    let erro = criar_cartorio(&pool, EMPRESA_B, &cns, Some(principal))
        .await
        .expect_err("a unicidade do banco recusa um segundo alias na empresa");
    assert_eq!(restricao(&erro).1, "cartorio_cns_por_empresa");

    let erro = criar_cartorio(&pool, EMPRESA_B, &cns, None)
        .await
        .expect_err("segundo principal com o mesmo CNS é recusado");
    assert_eq!(restricao(&erro).1, "cartorio_principal_por_cns");
}

#[tokio::test]
async fn numero_matricula_e_unico_na_empresa_entre_cartorios() {
    let pool: PgPool = common::banco().await;
    preparar(&pool).await;
    let numero = format!("M{}", unico());
    let cns_a = format!("{:06}", unico() % 1_000_000);
    let cns_b = format!("{:06}", (unico() + 1) % 1_000_000);
    let cartorio_a = criar_cartorio(&pool, EMPRESA_A, &cns_a, None)
        .await
        .unwrap();
    let cartorio_b = criar_cartorio(&pool, EMPRESA_A, &cns_b, None)
        .await
        .unwrap();

    criar_matricula(&pool, EMPRESA_A, FAZENDA_A, cartorio_a, &numero)
        .await
        .expect("primeira matrícula no cartório A");
    let erro = criar_matricula(&pool, EMPRESA_A, FAZENDA_A, cartorio_b, &numero)
        .await
        .expect_err("mesmo número em outro cartório da empresa é recusado");
    assert_eq!(restricao(&erro).1, "matricula_numero_unico_por_empresa");
}

#[tokio::test]
async fn matricula_de_fazenda_de_outra_empresa_e_recusada() {
    let pool: PgPool = common::banco().await;
    preparar(&pool).await;
    let cns = format!("{:06}", unico() % 1_000_000);
    let cartorio = criar_cartorio(&pool, EMPRESA_A, &cns, None).await.unwrap();
    let erro = criar_matricula(
        &pool,
        EMPRESA_A,
        FAZENDA_B,
        cartorio,
        &format!("X{}", unico()),
    )
    .await
    .expect_err("fazenda de outra empresa não recebe matrícula desta empresa");
    assert_eq!(
        restricao(&erro).0,
        "23503",
        "chave estrangeira composta esperada"
    );
}

#[tokio::test]
async fn cartorio_com_uf_ou_cns_fora_do_formato_e_recusado() {
    let pool: PgPool = common::banco().await;
    preparar(&pool).await;
    let erro_uf = sqlx::query(
        "INSERT INTO app.cartorio (empresa_id, nome, comarca, uf, cns) VALUES ($1,'C','Comarca','pr','123456')",
    )
    .bind(EMPRESA_A)
    .execute(&pool)
    .await
    .expect_err("UF minúscula é recusada");
    assert_eq!(restricao(&erro_uf).0, "23514");
    let erro_cns = criar_cartorio(&pool, EMPRESA_A, "12ab56", None)
        .await
        .expect_err("CNS com letra é recusado");
    assert_eq!(restricao(&erro_cns).0, "23514");
}
