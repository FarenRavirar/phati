mod common;

use std::time::Duration;

// A trava fica no banco administrativo `postgres`, com a mesma chave para todos os chamadores:
// outro processo ou outro banco de teste espera em vez de disputar a criação dos papéis.
#[tokio::test]
async fn provisionamento_espera_trava_no_banco_administrativo() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    let admin_url = common::url_com_banco(&base, "postgres");
    let bloqueio = banco::conectar(&admin_url).await.unwrap();
    sqlx::query("SELECT pg_advisory_lock($1)")
        .bind(common::CHAVE_LOCK_PROVISIONAMENTO)
        .execute(&bloqueio)
        .await
        .unwrap();
    let pool = banco::conectar(&admin_url).await.unwrap();
    let mut tentativa = tokio::spawn(async move {
        common::provisionar_papeis(&pool).await;
        pool
    });
    let antes = tokio::time::timeout(Duration::from_millis(500), &mut tentativa).await;
    assert!(
        antes.is_err(),
        "provisionar_papeis não bloqueou na trava administrativa"
    );
    sqlx::query("SELECT pg_advisory_unlock($1)")
        .bind(common::CHAVE_LOCK_PROVISIONAMENTO)
        .execute(&bloqueio)
        .await
        .unwrap();
    let pool = tokio::time::timeout(Duration::from_secs(10), tentativa)
        .await
        .expect("provisionar_papeis não retomou depois da trava")
        .unwrap();
    pool.close().await;
    bloqueio.close().await;
}
