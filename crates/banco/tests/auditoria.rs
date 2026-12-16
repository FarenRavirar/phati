mod common;

use serde_json::{Map, Value, json};

fn mapa(valor: Value) -> Map<String, Value> {
    valor.as_object().cloned().expect("objeto de teste")
}

#[tokio::test]
async fn evento_e_contador_desfazem_juntos_no_rollback() {
    let pool = common::banco().await;
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("UPDATE app.pessoa SET falhas_login = 5 WHERE id = 30")
        .execute(&mut *tx)
        .await
        .unwrap();
    banco::registrar_auditoria(
        &mut tx,
        Some(30),
        "conta_bloqueada",
        mapa(json!({"segundos": 30})),
    )
    .await
    .unwrap();
    let detalhe: String = sqlx::query_scalar(
        "SELECT detalhe::text FROM app.evento_auditoria
         WHERE pessoa_id = 30 AND acao = 'conta_bloqueada'
         ORDER BY id DESC LIMIT 1",
    )
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&detalhe).unwrap(),
        json!({"segundos": 30})
    );
    tx.rollback().await.unwrap();

    let falhas: i32 = sqlx::query_scalar("SELECT falhas_login FROM app.pessoa WHERE id = 30")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(falhas, 0);
    let eventos: i64 =
        sqlx::query_scalar("SELECT count(*) FROM app.evento_auditoria WHERE pessoa_id = 30")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(eventos, 0, "rollback não pode deixar evento de auditoria");
    pool.close().await;
}

#[tokio::test]
async fn banco_recusa_chave_extra_em_conta_bloqueada() {
    let pool = common::banco().await;
    let erro = sqlx::query(
        "INSERT INTO app.evento_auditoria (pessoa_id, acao, detalhe)
         VALUES (30, 'conta_bloqueada', '{\"segundos\":30,\"cpf\":\"52998224725\"}')",
    )
    .execute(&pool)
    .await;
    assert!(erro.is_err());
    pool.close().await;
}
