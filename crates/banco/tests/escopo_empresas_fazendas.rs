// Spec 020 (R33): `escopo_da_pessoa` lê empresas e fazendas numa só avaliação (migração 0004). Prova que o resultado é o
// mesmo do caminho antigo (vinculos_com_base e fazendas_vinculadas, 0002 e 0003), com concessão de empresa inteira e
// por fazenda, e os casos negativos (sem vínculo, revogada, papel sem EXECUTE). Dados sintéticos; banco descartável
// (common::banco). Empresa nova por teste: o banco é compartilhado e outros testes criam fazendas na empresa 10.
mod common;

use banco::{assinatura_pessoa, escopo_da_pessoa};
use sqlx::PgPool;
use std::collections::BTreeSet;

fn codigo_de(erro: &sqlx::Error) -> Option<String> {
    erro.as_database_error()
        .and_then(|e| e.code().map(|c| c.to_string()))
}

async fn nova_empresa(pool: &PgPool) -> i64 {
    sqlx::query_scalar("INSERT INTO app.empresa (nome) VALUES ('Empresa sintetica ' || gen_random_uuid()::text) RETURNING id")
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn novo_cargo(pool: &PgPool, empresa: i64) -> i64 {
    sqlx::query_scalar("INSERT INTO app.cargo (empresa_id, nome) VALUES ($1, 'Leitura sintetica ' || gen_random_uuid()::text) RETURNING id")
        .bind(empresa)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn nova_fazenda(pool: &PgPool, empresa: i64) -> i64 {
    sqlx::query_scalar("INSERT INTO app.fazenda (empresa_id, nome) VALUES ($1, 'Fazenda extra ' || gen_random_uuid()::text) RETURNING id")
        .bind(empresa)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn nova_pessoa(pool: &PgPool) -> i64 {
    sqlx::query_scalar(
        "INSERT INTO app.pessoa (cpf, cpf_busca, senha_hash) VALUES (gen_random_uuid()::text, gen_random_uuid()::text, 'hash') RETURNING id",
    )
    .fetch_one(pool)
    .await
    .unwrap()
}

// Concessão da pessoa na empresa: fazenda nula é empresa inteira; com fazenda, só aquela fazenda.
async fn conceder(
    pool: &PgPool,
    pessoa: i64,
    empresa: i64,
    fazenda: Option<i64>,
    cargo: i64,
) -> i64 {
    sqlx::query_scalar(
        "INSERT INTO app.concessao (pessoa_id, empresa_id, fazenda_id, cargo_id) VALUES ($1, $2, $3, $4) RETURNING id",
    )
    .bind(pessoa)
    .bind(empresa)
    .bind(fazenda)
    .bind(cargo)
    .fetch_one(pool)
    .await
    .unwrap()
}

fn ids(lista: &str) -> BTreeSet<i64> {
    lista
        .split(',')
        .filter(|texto| !texto.is_empty())
        .map(|texto| texto.parse().unwrap())
        .collect()
}

// Caminho antigo: as duas consultas que `escopo_da_pessoa` fazia antes da 0004, sob a mesma identidade assinada.
async fn pelo_caminho_antigo(pool: &PgPool, pessoa: i64) -> (BTreeSet<i64>, BTreeSet<i64>) {
    let segredo = common::segredo(pool).await;
    let mut tx = pool.begin().await.unwrap();
    let txid: i64 = sqlx::query_scalar("SELECT txid_current()::bigint")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    let assinatura = assinatura_pessoa(&segredo, txid, pessoa);
    for (chave, valor) in [
        ("app.pessoa", pessoa.to_string()),
        ("app.assinatura_pessoa", assinatura),
    ] {
        sqlx::query("SELECT set_config($1, $2, true)")
            .bind(chave)
            .bind(valor)
            .execute(&mut *tx)
            .await
            .unwrap();
    }
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let empresas: Vec<i64> = sqlx::query_scalar(
        "SELECT DISTINCT empresa_id FROM app.vinculos_com_base($1, statement_timestamp())",
    )
    .bind(pessoa)
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    let fazendas: Vec<i64> = sqlx::query_scalar(
        "SELECT fazenda_id FROM app.fazendas_vinculadas($1, statement_timestamp())",
    )
    .bind(pessoa)
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    (
        empresas.into_iter().collect(),
        fazendas.into_iter().collect(),
    )
}

async fn pelo_escopo_novo(pool: &PgPool, pessoa: i64) -> (BTreeSet<i64>, BTreeSet<i64>) {
    let segredo = common::segredo(pool).await;
    let escopo = escopo_da_pessoa(pool, pessoa, &segredo).await.unwrap();
    (ids(&escopo.empresas), ids(&escopo.fazendas))
}

#[tokio::test]
async fn escopo_novo_igual_ao_caminho_antigo_com_empresa_inteira_e_por_fazenda() {
    let pool = common::banco().await;
    let empresa = nova_empresa(&pool).await;
    let cargo = novo_cargo(&pool, empresa).await;
    let f1 = nova_fazenda(&pool, empresa).await;
    let f2 = nova_fazenda(&pool, empresa).await;
    let inteira = nova_pessoa(&pool).await;
    conceder(&pool, inteira, empresa, None, cargo).await;
    let por_fazenda = nova_pessoa(&pool).await;
    conceder(&pool, por_fazenda, empresa, Some(f1), cargo).await;

    // Feliz: empresa inteira vira empresa + todas as fazendas dela; por fazenda, só a fazenda do vínculo.
    let antigo_inteira = pelo_caminho_antigo(&pool, inteira).await;
    let novo_inteira = pelo_escopo_novo(&pool, inteira).await;
    assert_eq!(
        novo_inteira, antigo_inteira,
        "empresa inteira: escopo novo difere do antigo"
    );
    assert_eq!(
        novo_inteira.0,
        BTreeSet::from([empresa]),
        "empresas da empresa inteira"
    );
    assert_eq!(
        novo_inteira.1,
        BTreeSet::from([f1, f2]),
        "fazendas da empresa inteira"
    );

    let antigo_fazenda = pelo_caminho_antigo(&pool, por_fazenda).await;
    let novo_fazenda = pelo_escopo_novo(&pool, por_fazenda).await;
    assert_eq!(
        novo_fazenda, antigo_fazenda,
        "por fazenda: escopo novo difere do antigo"
    );
    assert_eq!(
        novo_fazenda.0,
        BTreeSet::from([empresa]),
        "empresas por fazenda"
    );
    assert_eq!(novo_fazenda.1, BTreeSet::from([f1]), "fazendas por fazenda");
}

#[tokio::test]
async fn pessoa_sem_vinculo_ou_com_concessao_revogada_fica_sem_escopo() {
    let pool = common::banco().await;
    let empresa = nova_empresa(&pool).await;
    let cargo = novo_cargo(&pool, empresa).await;
    // Negativo: pessoa sem nenhuma concessão.
    let sem_vinculo = nova_pessoa(&pool).await;
    // Negativo: concessão revogada não alcança empresa nem fazenda.
    let revogada = nova_pessoa(&pool).await;
    let concessao = conceder(&pool, revogada, empresa, None, cargo).await;
    sqlx::query("UPDATE app.concessao SET revogada_em = now() WHERE id = $1")
        .bind(concessao)
        .execute(&pool)
        .await
        .unwrap();
    for pessoa in [sem_vinculo, revogada] {
        assert_eq!(
            pelo_caminho_antigo(&pool, pessoa).await,
            (BTreeSet::new(), BTreeSet::new())
        );
        assert_eq!(
            pelo_escopo_novo(&pool, pessoa).await,
            (BTreeSet::new(), BTreeSet::new()),
            "pessoa {pessoa}"
        );
    }
}

#[tokio::test]
async fn papel_sem_execute_nao_chama_a_funcao() {
    let pool = common::banco().await;
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("CREATE ROLE sem_escopo_teste NOLOGIN")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("GRANT USAGE ON SCHEMA app TO sem_escopo_teste")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE sem_escopo_teste")
        .execute(&mut *tx)
        .await
        .unwrap();
    // Negativo: sem EXECUTE a função é negada (42501), não devolve linhas vazias.
    let negada = sqlx::query(
        "SELECT empresa_id FROM app.empresas_e_fazendas_vinculadas(30, statement_timestamp())",
    )
    .fetch_all(&mut *tx)
    .await;
    let erro = negada.expect_err("papel sem EXECUTE chamou a função");
    assert_eq!(codigo_de(&erro).as_deref(), Some("42501"), "{erro}");
    tx.rollback().await.unwrap();
}
