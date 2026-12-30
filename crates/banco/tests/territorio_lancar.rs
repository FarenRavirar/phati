//! Migração 0026 (spec 022 T1.7b, D231 e D232): permissão `lancar_matricula` nas políticas restritivas de cartório e
//! matrícula, pelo papel `app`, com contexto assinado. Caminho feliz (quem tem a permissão lança) e infeliz (quem só
//! vê, ou lança em cartório de outra empresa, é recusado). Ids próprios (9761 a 9766); CNS único por execução.
mod common;

use sqlx::PgPool;

const EMPRESA_A: i64 = 9901;
const EMPRESA_B: i64 = 9902;
const FAZENDA_A: i64 = 9911;
const FAZENDA_B: i64 = 9913;
const PESSOA_LANCA: i64 = 9761;
const PESSOA_SO_VER: i64 = 9764;

/// Código SQLSTATE do erro do banco (42501 = RLS recusou; 23502 = NOT NULL; 23505 = unicidade; 23514 = CHECK).
fn codigo(erro: &sqlx::Error) -> Option<String> {
    erro.as_database_error()
        .and_then(|e| e.code())
        .map(|c| c.to_string())
}

fn restricao(erro: &sqlx::Error) -> Option<String> {
    erro.as_database_error()
        .and_then(|e| e.constraint())
        .map(str::to_owned)
}

/// Valor único por execução: o banco de teste é compartilhado e o CNS do principal é único no banco inteiro.
fn unico() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos()
}

fn cns_novo() -> String {
    format!("{:06}", unico() % 1_000_000)
}

/// Empresa A (com a fazenda A, de `semear_territorio_sintetico`) e a empresa B. Duas pessoas com vínculo de empresa
/// inteira: uma com `lancar_matricula` (Técnico) e outra só com `ver`.
async fn semear(pool: &PgPool) {
    common::semear_territorio_sintetico(pool).await;
    let comandos = [
        "INSERT INTO app.empresa (id,nome) VALUES (9902,'Lancar J022 Empresa B') ON CONFLICT DO NOTHING",
        "INSERT INTO app.fazenda (id,empresa_id,nome) VALUES (9913,9902,'Lancar J022 Fazenda B') ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo (id,empresa_id,nome) VALUES (9762,9901,'Cargo J022 Lanca Matricula') ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo (id,empresa_id,nome) VALUES (9763,9901,'Cargo J022 So Ver') ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo_permissao (cargo_id,permissao_id) SELECT 9762,id FROM app.permissao WHERE chave IN ('ver','lancar_matricula') ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo_permissao (cargo_id,permissao_id) SELECT 9763,id FROM app.permissao WHERE chave='ver' ON CONFLICT DO NOTHING",
    ];
    for comando in comandos {
        sqlx::query(comando).execute(pool).await.unwrap();
    }
    for (pessoa, cargo, concessao) in [
        (PESSOA_LANCA, 9762_i64, 9765_i64),
        (PESSOA_SO_VER, 9763, 9766),
    ] {
        sqlx::query("INSERT INTO app.pessoa (id,cpf,senha_hash) VALUES ($1,$2,'hash') ON CONFLICT DO NOTHING")
            .bind(pessoa)
            .bind(banco::valor_legado(pessoa))
            .execute(pool)
            .await
            .unwrap();
        // fazenda_id NULL: vínculo de empresa inteira, o alcance que cartório (empresa) exige.
        sqlx::query("INSERT INTO app.concessao (id,pessoa_id,empresa_id,fazenda_id,cargo_id) VALUES ($1,$2,9901,NULL,$3) ON CONFLICT DO NOTHING")
            .bind(concessao)
            .bind(pessoa)
            .bind(cargo)
            .execute(pool)
            .await
            .unwrap();
    }
}

/// Transação com o papel `app` e contexto assinado da pessoa (empresa A, fazenda A).
async fn como_app(pool: &PgPool, pessoa: i64) -> sqlx::Transaction<'_, sqlx::Postgres> {
    let segredo = common::segredo(pool).await;
    let mut tx = banco::transacao_com_contexto(pool, pessoa, "", "9901", "9901", "9911", &segredo)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    tx
}

async fn cartorio_como_app(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    empresa: i64,
    cns: &str,
    principal: Option<i64>,
) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(
        "INSERT INTO app.cartorio (empresa_id, nome, comarca, uf, cns, principal_id)
         VALUES ($1, 'Cartorio J022 Lancar', 'Comarca Sintetica', 'PR', $2, $3) RETURNING id",
    )
    .bind(empresa)
    .bind(cns)
    .bind(principal)
    .fetch_one(&mut **tx)
    .await
}

/// Cartório com superusuário (sem RLS), para montar o cenário antes de cada caso.
async fn cartorio_base(pool: &PgPool, empresa: i64, cns: &str, principal: Option<i64>) -> i64 {
    sqlx::query_scalar(
        "INSERT INTO app.cartorio (empresa_id, nome, comarca, uf, cns, principal_id)
         VALUES ($1, 'Cartorio J022 Base', 'Comarca Sintetica', 'PR', $2, $3) RETURNING id",
    )
    .bind(empresa)
    .bind(cns)
    .bind(principal)
    .fetch_one(pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn quem_lanca_cadastra_cartorio_e_lanca_matricula_vinculada_ao_cartorio() {
    let pool: PgPool = common::banco().await;
    semear(&pool).await;
    let cns = cns_novo();
    let mut tx = como_app(&pool, PESSOA_LANCA).await;
    let cartorio = cartorio_como_app(&mut tx, EMPRESA_A, &cns, None)
        .await
        .expect("técnico com lancar_matricula cadastra cartório da empresa");
    let matricula_id: i64 = sqlx::query_scalar(
        "INSERT INTO app.matricula (empresa_id, fazenda_id, cartorio_id, numero) VALUES ($1, $2, $3, $4) RETURNING id",
    )
    .bind(EMPRESA_A)
    .bind(FAZENDA_A)
    .bind(cartorio)
    .bind(format!("M{}", unico()))
    .fetch_one(&mut *tx)
    .await
    .expect("técnico lança matrícula na fazenda da empresa");
    // Volta ao superusuário na mesma transação para ler a linha que a RLS de `ver` esconderia do papel app.
    sqlx::query("RESET ROLE").execute(&mut *tx).await.unwrap();
    let cartorio_lancado: i64 =
        sqlx::query_scalar("SELECT cartorio_id FROM app.matricula WHERE id = $1")
            .bind(matricula_id)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    assert_eq!(
        cartorio_lancado, cartorio,
        "matrícula fica vinculada ao cartório da empresa"
    );
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn definer_do_cartorio_so_devolve_dado_a_quem_tem_contexto_e_acesso() {
    let pool: PgPool = common::banco().await;
    semear(&pool).await;
    let cns = cns_novo();
    let principal = cartorio_base(&pool, EMPRESA_A, &cns, None).await;

    // Papel app sem contexto, com o registro existente: a função não devolve dado.
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let id: Option<i64> = sqlx::query_scalar("SELECT app.principal_do_cns($1)")
        .bind(&cns)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(id, None, "sem contexto, o principal do CNS não sai");
    tx.rollback().await.unwrap();

    // Contexto assinado sem `lancar_matricula`: continua sem dado.
    let mut tx = como_app(&pool, PESSOA_SO_VER).await;
    let id: Option<i64> = sqlx::query_scalar("SELECT app.principal_do_cns($1)")
        .bind(&cns)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(id, None, "quem só vê não recebe o principal do CNS");
    tx.rollback().await.unwrap();

    // Quem tem contexto e `lancar_matricula` recebe o id do principal.
    let mut tx = como_app(&pool, PESSOA_LANCA).await;
    let id: Option<i64> = sqlx::query_scalar("SELECT app.principal_do_cns($1)")
        .bind(&cns)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(
        id,
        Some(principal),
        "quem lança encontra o principal do CNS"
    );
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn so_ver_nao_cadastra_cartorio() {
    let pool: PgPool = common::banco().await;
    semear(&pool).await;
    let mut tx = como_app(&pool, PESSOA_SO_VER).await;
    let erro = cartorio_como_app(&mut tx, EMPRESA_A, &cns_novo(), None)
        .await
        .expect_err("quem só vê não cadastra cartório");
    assert_eq!(codigo(&erro).as_deref(), Some("42501"), "{erro}");
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn so_ver_nao_lanca_matricula_mesmo_com_cartorio_existente() {
    let pool: PgPool = common::banco().await;
    semear(&pool).await;
    let cartorio = cartorio_base(&pool, EMPRESA_A, &cns_novo(), None).await;
    let mut tx = como_app(&pool, PESSOA_SO_VER).await;
    let erro = sqlx::query(
        "INSERT INTO app.matricula (empresa_id, fazenda_id, cartorio_id, numero) VALUES ($1, $2, $3, $4)",
    )
    .bind(EMPRESA_A)
    .bind(FAZENDA_A)
    .bind(cartorio)
    .bind(format!("M{}", unico()))
    .execute(&mut *tx)
    .await
    .expect_err("quem só vê não lança matrícula");
    assert_eq!(codigo(&erro).as_deref(), Some("42501"), "{erro}");
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn matricula_em_cartorio_de_outra_empresa_e_recusada() {
    let pool: PgPool = common::banco().await;
    semear(&pool).await;
    let cartorio_b = cartorio_base(&pool, EMPRESA_B, &cns_novo(), None).await;
    let mut tx = como_app(&pool, PESSOA_LANCA).await;
    // A FK composta recusa o cartório que pertence à empresa B.
    let erro = sqlx::query(
        "INSERT INTO app.matricula (empresa_id, fazenda_id, cartorio_id, numero) VALUES ($1, $2, $3, $4)",
    )
    .bind(EMPRESA_A)
    .bind(FAZENDA_A)
    .bind(cartorio_b)
    .bind(format!("M{}", unico()))
    .execute(&mut *tx)
    .await
    .expect_err("cartório de outra empresa não recebe matrícula desta empresa");
    assert_eq!(codigo(&erro).as_deref(), Some("23503"), "{erro}");
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn alias_so_aponta_para_principal_do_mesmo_cns() {
    let pool: PgPool = common::banco().await;
    semear(&pool).await;
    let cns = cns_novo();
    let principal = cartorio_base(&pool, EMPRESA_A, &cns, None).await;
    let alias = cartorio_base(&pool, EMPRESA_B, &cns, Some(principal)).await;

    // Alias de alias: o alvo não é principal, então a restrição recusa.
    let erro = sqlx::query(
        "INSERT INTO app.cartorio (empresa_id, nome, comarca, uf, cns, principal_id)
         VALUES ($1, 'Alias de Alias', 'Comarca', 'PR', $2, $3)",
    )
    .bind(EMPRESA_B)
    .bind(&cns)
    .bind(alias)
    .execute(&pool)
    .await
    .expect_err("alias não aponta para outro alias");
    assert_eq!(
        restricao(&erro).as_deref(),
        Some("cartorio_alias_aponta_principal"),
        "{erro}"
    );

    // Principal de outro CNS: a restrição recusa.
    let erro = sqlx::query(
        "INSERT INTO app.cartorio (empresa_id, nome, comarca, uf, cns, principal_id)
         VALUES ($1, 'Alias Outro CNS', 'Comarca', 'PR', $2, $3)",
    )
    .bind(EMPRESA_B)
    .bind(format!("{:06}", (unico() + 7) % 1_000_000))
    .bind(principal)
    .execute(&pool)
    .await
    .expect_err("alias de CNS diferente é recusado");
    assert_eq!(
        restricao(&erro).as_deref(),
        Some("cartorio_alias_aponta_principal"),
        "{erro}"
    );
}

#[tokio::test]
async fn empresas_distintas_repetem_numero_no_mesmo_cns_alias() {
    let pool: PgPool = common::banco().await;
    semear(&pool).await;
    let cns = cns_novo();
    let principal = cartorio_base(&pool, EMPRESA_A, &cns, None).await;
    // Alias da empresa B: CNS compartilhado, número único só dentro de cada empresa (D235).
    let alias = cartorio_base(&pool, EMPRESA_B, &cns, Some(principal)).await;
    let numero = format!("M{}", unico());
    sqlx::query("INSERT INTO app.matricula (empresa_id, fazenda_id, cartorio_id, numero) VALUES ($1,$2,$3,$4)")
        .bind(EMPRESA_A)
        .bind(FAZENDA_A)
        .bind(principal)
        .bind(&numero)
        .execute(&pool)
        .await
        .expect("primeira matrícula no principal");
    // A empresa B pode usar o mesmo número pelo alias do mesmo principal.
    sqlx::query("INSERT INTO app.matricula (empresa_id, fazenda_id, cartorio_id, numero) VALUES ($1,$2,$3,$4)")
        .bind(EMPRESA_B)
        .bind(FAZENDA_B)
        .bind(alias)
        .bind(&numero)
        .execute(&pool)
        .await
        .expect("mesmo número no mesmo CNS é permitido entre empresas (D235)");
}
