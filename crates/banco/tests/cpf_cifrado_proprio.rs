//! `app.cpf_cifrado_proprio()` (0018): devolve o CPF cifrado só da pessoa do contexto assinado; sem contexto, NULL.
//! O papel app não lê a coluna `cpf_cifrado` (sem GRANT), então a leitura passa só por esta função. Cada teste roda num
//! banco descartável próprio (o `common::banco()` compartilha o banco da variável e deixa linhas entre rodadas).
mod common;

use sqlx::PgPool;

const CPF_PESSOA: &str = "52998224725";
const CPF_OUTRA: &str = "11144477735";

async fn banco_proprio(sufixo: &str) -> (PgPool, String, String) {
    let base = std::env::var("PHATI_TEST_DATABASE_URL")
        .expect("PHATI_TEST_DATABASE_URL exclusiva exigida para teste de banco descartável");
    let nome = format!("cpf_proprio_{sufixo}_{}", std::process::id());
    common::criar_banco(&base, &nome).await;
    let url = common::url_com_banco(&base, &nome);
    let pool = banco::conectar(&url).await.unwrap();
    common::provisionar_papeis(&pool).await;
    banco::migrar(&pool).await.unwrap();
    common::avancar_sequencias_de_teste(&pool).await;
    sqlx::query("INSERT INTO app.rls_segredo (segredo) VALUES (gen_random_bytes(32)) ON CONFLICT DO NOTHING")
        .execute(&pool)
        .await
        .unwrap();
    (pool, base, nome)
}

async fn inserir_pessoa(pool: &PgPool, id: i64, cpf: &str) {
    let chave = common::chave_teste();
    sqlx::query(
        "INSERT INTO app.pessoa (id, cpf, senha_hash, cpf_busca, cpf_cifrado)
         VALUES ($1, $2, 'hash', $3, $4)",
    )
    .bind(id)
    .bind(format!("removido:{id}"))
    .bind(chave.busca(cpf))
    .bind(chave.cifrar(cpf).unwrap())
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn cpf_cifrado_proprio_devolve_so_a_pessoa_do_contexto() {
    let (pool, base, nome) = banco_proprio("contexto").await;
    inserir_pessoa(&pool, 930, CPF_PESSOA).await;
    inserir_pessoa(&pool, 931, CPF_OUTRA).await;
    let segredo = common::segredo(&pool).await;

    let mut tx = banco::transacao_com_contexto(&pool, 930, "", "", "", "", &segredo)
        .await
        .unwrap();
    let cifrado: Option<Vec<u8>> = sqlx::query_scalar("SELECT app.cpf_cifrado_proprio()")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    tx.rollback().await.unwrap();

    let cifrado = cifrado.expect("pessoa do contexto tem CPF cifrado");
    assert_eq!(
        common::chave_teste().decifrar(&cifrado).unwrap(),
        CPF_PESSOA
    );
    let da_outra = common::chave_teste().cifrar(CPF_OUTRA).unwrap();
    assert_ne!(cifrado, da_outra, "não devolve o CPF de outra pessoa");
    pool.close().await;
    common::limpar_banco(&base, &nome).await;
}

#[tokio::test]
async fn cpf_cifrado_proprio_sem_contexto_devolve_nulo() {
    let (pool, base, nome) = banco_proprio("sem_contexto").await;
    inserir_pessoa(&pool, 932, CPF_PESSOA).await;

    // Papel app sem contexto assinado: a função não acha pessoa e devolve NULL.
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let cifrado: Option<Vec<u8>> = sqlx::query_scalar("SELECT app.cpf_cifrado_proprio()")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(cifrado, None);
    pool.close().await;
    common::limpar_banco(&base, &nome).await;
}
