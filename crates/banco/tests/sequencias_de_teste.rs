// Piso das sequências de id do banco de teste compartilhado (common::banco). Testes gravam ids fixos sem avançar a
// sequência; sem o piso, um INSERT sem id colide com o id fixo (23505), conforme a ordem dos testes.
mod common;

use sqlx::{AssertSqlSafe, PgPool};

async fn proximo_id(pool: &PgPool, tabela: &str) -> i64 {
    sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT nextval(pg_get_serial_sequence('app.{tabela}', 'id'))"
    )))
    .fetch_one(pool)
    .await
    .unwrap()
}

// Caminho feliz: depois de common::banco(), as sequências de id de pessoa e empresa começam no piso.
#[tokio::test]
async fn banco_de_teste_eleva_sequencias_acima_dos_ids_fixos() {
    let pool = common::banco().await;
    let pessoa = proximo_id(&pool, "pessoa").await;
    let empresa = proximo_id(&pool, "empresa").await;
    assert!(
        pessoa >= common::BASE_SEQUENCIA_TESTE,
        "sequência de pessoa abaixo do piso: {pessoa}"
    );
    assert!(
        empresa >= common::BASE_SEQUENCIA_TESTE,
        "sequência de empresa abaixo do piso: {empresa}"
    );
}

// Caminho infeliz: a elevação só sobe. Sequência já acima do piso não pode voltar para ele.
// Roda em banco isolado: o setval 2000000 não pode ficar no banco compartilhado (a 2ª rodada do CI o herdaria).
#[tokio::test]
async fn avancar_sequencias_nao_baixa_sequencia_ja_acima_do_piso() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL")
        .expect("PHATI_TEST_DATABASE_URL exclusiva exigida para teste de banco descartável");
    let nome = format!("phati020_seq_{}", std::process::id());
    common::criar_banco(&base, &nome).await;
    let pool = banco::conectar(&common::url_com_banco(&base, &nome))
        .await
        .expect("conecta no banco isolado");
    banco::migrar(&pool).await.expect("migra o banco isolado");
    sqlx::query("SELECT setval(pg_get_serial_sequence('app.pessoa', 'id'), 2000000, false)")
        .execute(&pool)
        .await
        .unwrap();
    common::avancar_sequencias_de_teste(&pool).await;
    let pessoa = proximo_id(&pool, "pessoa").await;
    pool.close().await;
    common::limpar_banco(&base, &nome).await;
    assert!(
        pessoa >= 2_000_000,
        "a elevação baixou a sequência de pessoa: {pessoa}"
    );
}

// Caminho infeliz: id fixo abaixo do piso e INSERT sem id em seguida não colidem.
#[tokio::test]
async fn insert_sem_id_depois_de_id_fixo_nao_colide() {
    let pool = common::banco().await;
    sqlx::query("INSERT INTO app.pessoa (id, cpf, cpf_busca, senha_hash) VALUES (30, 'fixo-30', 'busca-fixo-30', 'hash') ON CONFLICT DO NOTHING")
        .execute(&pool)
        .await
        .unwrap();
    let id: i64 = sqlx::query_scalar("INSERT INTO app.pessoa (cpf, cpf_busca, senha_hash) VALUES (gen_random_uuid()::text, gen_random_uuid()::text, 'hash') RETURNING id")
        .fetch_one(&pool)
        .await
        .expect("INSERT sem id não pode colidir com o id fixo 30");
    assert_ne!(id, 30);
}
