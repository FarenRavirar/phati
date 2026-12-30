//! Prazos de transação do território (spec 022 T1.5 e T0A.6): `lock_timeout` local que estoura numa trava e é
//! restaurado ao fim da transação, e o plano da listagem de fazendas usando o índice `fazenda_listagem_idx` (0025).
//! O `statement_timeout` local de 30 s não é testado aqui: estourar exigiria esperar 30 s; `pool_timeout.rs` prova a
//! ausência do global e o valor local.
mod common;

use banco::{LOCK_TIMEOUT_MS, aplicar_lock_timeout_local};
use sqlx::PgPool;
use std::time::Instant;

const FAZENDA_SEED: i64 = 9911;
const FAZENDA_LIVRE: i64 = 9912;
const EMPRESA_SEED: i64 = 9901;

#[tokio::test]
async fn lock_timeout_local_estoura_na_trava_e_e_restaurado() {
    let pool: PgPool = common::banco().await;
    common::semear_territorio_sintetico(&pool).await;
    let antes: String = sqlx::query_scalar("SELECT current_setting('lock_timeout')")
        .fetch_one(&pool)
        .await
        .unwrap();

    // Outra transação segura a linha da fazenda: a consulta abaixo fica presa na trava.
    let mut segura = pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM app.fazenda WHERE id=$1 FOR UPDATE")
        .bind(FAZENDA_SEED)
        .fetch_one(&mut *segura)
        .await
        .unwrap();

    let mut tx = pool.begin().await.unwrap();
    aplicar_lock_timeout_local(&mut tx).await.unwrap();
    let dentro: String = sqlx::query_scalar("SELECT current_setting('lock_timeout')")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    // O Postgres devolve o valor normalizado ("5s" para 5000 ms).
    assert_eq!(dentro, format!("{}s", LOCK_TIMEOUT_MS / 1000));

    let inicio = Instant::now();
    let erro = sqlx::query("SELECT id FROM app.fazenda WHERE id=$1 FOR UPDATE")
        .bind(FAZENDA_SEED)
        .fetch_one(&mut *tx)
        .await
        .expect_err("a trava devia estourar o lock_timeout");
    let codigo = erro
        .as_database_error()
        .and_then(|e| e.code().map(|c| c.to_string()));
    assert_eq!(
        codigo.as_deref(),
        Some("55P03"),
        "lock_not_available esperado"
    );
    assert!(
        inicio.elapsed().as_millis() >= u128::from(LOCK_TIMEOUT_MS) - 500,
        "estourou antes do prazo: {:?}",
        inicio.elapsed()
    );
    tx.rollback().await.unwrap();
    segura.rollback().await.unwrap();

    let depois: String = sqlx::query_scalar("SELECT current_setting('lock_timeout')")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(
        depois, antes,
        "lock_timeout local vazou para fora da transação"
    );
}

#[tokio::test]
async fn lock_timeout_local_sem_trava_deixa_a_consulta_passar() {
    let pool: PgPool = common::banco().await;
    common::semear_territorio_sintetico(&pool).await;
    // Fazenda 9912 é só deste teste: os testes rodam em paralelo no mesmo banco e a 9911 fica travada em outro.
    let mut tx = pool.begin().await.unwrap();
    aplicar_lock_timeout_local(&mut tx).await.unwrap();
    let linha: i64 = sqlx::query_scalar("SELECT id FROM app.fazenda WHERE id=$1 FOR UPDATE")
        .bind(FAZENDA_LIVRE)
        .fetch_one(&mut *tx)
        .await
        .expect("sem trava, a consulta passa dentro do prazo");
    assert_eq!(linha, FAZENDA_LIVRE);
    tx.commit().await.unwrap();
}

#[tokio::test]
async fn listagem_de_fazendas_usa_o_indice_de_escopo() {
    let pool: PgPool = common::banco().await;
    common::semear_territorio_sintetico(&pool).await;
    let mut tx = pool.begin().await.unwrap();
    // Desliga varreduras sequencial e bitmap só nesta transação: o plano escolhe o índice ordenado de listagem.
    for comando in [
        "SET LOCAL enable_seqscan = off",
        "SET LOCAL enable_bitmapscan = off",
    ] {
        sqlx::query(comando).execute(&mut *tx).await.unwrap();
    }
    let linhas: Vec<String> = sqlx::query_scalar(
        "EXPLAIN SELECT id, nome FROM app.fazenda WHERE empresa_id = $1 ORDER BY arquivada_em, nome",
    )
    .bind(EMPRESA_SEED)
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    let plano = linhas.join("\n");
    assert!(
        plano.contains("fazenda_listagem_idx"),
        "o plano não usa fazenda_listagem_idx:\n{plano}"
    );
}
