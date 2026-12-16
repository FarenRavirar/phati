mod common;

use dominio::auditoria::ErroAuditoria;
use serde_json::{Map, Value, json};
use web::login::{AcaoAuditoria, ErroLogin, registrar_auditoria};

fn mapa(valor: Value) -> Map<String, Value> {
    valor.as_object().cloned().expect("objeto de teste")
}

#[tokio::test]
async fn auditoria_e_contador_desfazem_juntos_no_rollback_e_allowlist_reprova_chave_extra() {
    let (pool, base, nome) = common::banco_isolado().await;
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("UPDATE app.pessoa SET falhas_login=5 WHERE id=7")
        .execute(&mut *tx)
        .await
        .unwrap();
    registrar_auditoria(&mut tx, Some(7), AcaoAuditoria::ContaBloqueada, Some(30))
        .await
        .unwrap();
    let (pessoa_id, acao, detalhe): (Option<i64>, String, String) =
        sqlx::query_as("SELECT pessoa_id, acao, detalhe::text FROM app.evento_auditoria")
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    assert_eq!(pessoa_id, Some(7));
    assert_eq!(acao, "conta_bloqueada");
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&detalhe).unwrap(),
        serde_json::json!({"segundos": 30})
    );
    tx.rollback().await.unwrap();
    let falhas: i32 = sqlx::query_scalar("SELECT falhas_login FROM app.pessoa WHERE id=7")
        .fetch_one(&pool)
        .await
        .unwrap();
    let eventos: i64 = sqlx::query_scalar("SELECT count(*) FROM app.evento_auditoria")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!((falhas, eventos), (0, 0));
    let erro = sqlx::query("INSERT INTO app.evento_auditoria (pessoa_id, acao, detalhe) VALUES (7, 'conta_bloqueada', '{\"segundos\":30,\"cpf\":\"52998224725\"}')").execute(&pool).await;
    assert!(erro.is_err());
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn auditoria_recusa_combinacoes_invalidas_sem_inserir_evento() {
    let (pool, base, nome) = common::banco_isolado().await;
    let mut tx = pool.begin().await.unwrap();
    for (acao, segundos) in [
        (AcaoAuditoria::ContaBloqueada, None),
        (AcaoAuditoria::LoginSucesso, Some(30)),
        (AcaoAuditoria::LoginFalha, Some(30)),
    ] {
        let erro = registrar_auditoria(&mut tx, Some(7), acao, segundos)
            .await
            .unwrap_err();
        assert!(matches!(erro, ErroLogin::AcaoInvalida));
    }
    let eventos: i64 = sqlx::query_scalar("SELECT count(*) FROM app.evento_auditoria")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(eventos, 0);
    tx.rollback().await.unwrap();
    common::limpar(&base, &nome).await;
    pool.close().await;
}

async fn detalhe_da_acao(tx: &mut sqlx::Transaction<'_, sqlx::Postgres>, acao: &str) -> Value {
    let detalhe: String = sqlx::query_scalar(
        "SELECT detalhe::text FROM app.evento_auditoria
         WHERE acao = $1 ORDER BY id DESC LIMIT 1",
    )
    .bind(acao)
    .fetch_one(&mut **tx)
    .await
    .unwrap();
    serde_json::from_str(&detalhe).unwrap()
}

#[tokio::test]
async fn contrato_descarta_chave_extra_grava_vazio_e_falha_acao_desconhecida() {
    let (pool, base, nome) = common::banco_isolado().await;
    let mut tx = pool.begin().await.unwrap();

    banco::registrar_auditoria(
        &mut tx,
        Some(7),
        "conta_bloqueada",
        mapa(json!({"segundos": 30, "cpf": "52998224725", "token": "token-sintetico"})),
    )
    .await
    .unwrap();
    assert_eq!(
        detalhe_da_acao(&mut tx, "conta_bloqueada").await,
        json!({"segundos": 30})
    );

    banco::registrar_auditoria(
        &mut tx,
        Some(7),
        "login_sucesso",
        mapa(json!({"cpf": "52998224725", "segundos": 30})),
    )
    .await
    .unwrap();
    assert_eq!(detalhe_da_acao(&mut tx, "login_sucesso").await, json!({}));

    let erro = banco::registrar_auditoria(
        &mut tx,
        Some(7),
        "acao_inventada",
        mapa(json!({"valor": "x"})),
    )
    .await
    .unwrap_err();
    assert!(matches!(
        erro,
        banco::ErroBanco::Auditoria(ErroAuditoria::AcaoDesconhecida(_))
    ));
    let eventos: i64 = sqlx::query_scalar("SELECT count(*) FROM app.evento_auditoria")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(eventos, 2);

    tx.rollback().await.unwrap();
    common::limpar(&base, &nome).await;
    pool.close().await;
}
