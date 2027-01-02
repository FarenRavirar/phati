mod common;

use serde_json::json;
use web::login::{AcaoAuditoria, ErroLogin, registrar_auditoria};

#[tokio::test]
async fn auditoria_e_contador_desfazem_juntos_no_rollback_e_allowlist_reprova_chave_extra() {
    let (pool, base, nome) = common::banco_isolado().await;
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("INSERT INTO app.empresa (id, nome) VALUES (10, 'Empresa Sintetica') ON CONFLICT DO NOTHING")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("UPDATE app.pessoa SET falhas_login=5, empresa_origem_id=10 WHERE id=7")
        .execute(&mut *tx)
        .await
        .unwrap();
    registrar_auditoria(&mut tx, Some(7), AcaoAuditoria::ContaBloqueada, Some(30))
        .await
        .unwrap();
    // Django `conta_bloqueada` (login.py:38): sem ator (pessoa_id NULL), alvo é a própria pessoa e a empresa é a de origem dela.
    let (pessoa_id, acao, detalhe, alvo_tipo, alvo_id, empresa_id): (
        Option<i64>,
        String,
        String,
        String,
        Option<i64>,
        Option<i64>,
    ) = sqlx::query_as(
        "SELECT pessoa_id, acao, detalhe::text, alvo_tipo, alvo_id, empresa_id FROM app.evento_auditoria",
    )
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert_eq!(
        (
            pessoa_id,
            acao.as_str(),
            alvo_tipo.as_str(),
            alvo_id,
            empresa_id
        ),
        (None, "conta_bloqueada", "Pessoa", Some(7), Some(10))
    );
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&detalhe).unwrap(),
        json!({"segundos": 30})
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

#[tokio::test]
async fn contrato_descarta_chave_extra_grava_vazio_e_falha_acao_desconhecida() {
    let (pool, base, nome) = common::banco_isolado().await;
    let mut tx = pool.begin().await.unwrap();

    common::banco_apoio::registrar_e_conferir_detalhe(
        &mut tx,
        7,
        "conta_bloqueada",
        json!({"segundos": 30, "cpf": "52998224725", "token": "token-sintetico"}),
        json!({"segundos": 30}),
    )
    .await;
    common::banco_apoio::registrar_e_conferir_detalhe(
        &mut tx,
        7,
        "login_sucesso",
        json!({"cpf": "52998224725", "segundos": 30}),
        json!({}),
    )
    .await;

    let erro = banco::registrar_auditoria(
        &mut tx,
        Some(7),
        "acao_inventada",
        common::banco_apoio::objeto(json!({"valor": "x"})),
    )
    .await
    .unwrap_err();
    common::banco_apoio::assert_erro_acao_desconhecida(erro, "acao_inventada");
    let eventos: i64 = sqlx::query_scalar("SELECT count(*) FROM app.evento_auditoria")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(eventos, 2);

    tx.rollback().await.unwrap();
    common::limpar(&base, &nome).await;
    pool.close().await;
}
