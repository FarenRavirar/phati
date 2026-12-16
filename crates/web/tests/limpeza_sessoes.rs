mod common;

use std::time::Duration;
use web::agendar_limpeza_sessoes;

#[tokio::test]
async fn limpeza_remove_sessoes_vencidas_e_preserva_vigentes() {
    let (pool, base, nome) = common::banco_isolado().await;
    sqlx::query(
        "INSERT INTO tower_sessions.session (id, data, expiry_date) VALUES ('vencida', '\\x01', now() - interval '1 minute'), ('vigente', '\\x01', now() + interval '1 hour')",
    )
    .execute(&pool)
    .await
    .unwrap();
    let tarefa = agendar_limpeza_sessoes(pool.clone(), Duration::from_millis(50));
    let mut removeu = false;
    for _ in 0..40 {
        tokio::time::sleep(Duration::from_millis(50)).await;
        let vencidas: i64 =
            sqlx::query_scalar("SELECT count(*) FROM tower_sessions.session WHERE id = 'vencida'")
                .fetch_one(&pool)
                .await
                .unwrap();
        if vencidas == 0 {
            removeu = true;
            break;
        }
    }
    tarefa.abort();
    let _ = tarefa.await;
    let vigentes: i64 =
        sqlx::query_scalar("SELECT count(*) FROM tower_sessions.session WHERE id = 'vigente'")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(removeu, "sessão vencida permaneceu no store");
    assert_eq!(vigentes, 1, "sessão vigente foi removida");
    common::limpar(&base, &nome).await;
    pool.close().await;
}
