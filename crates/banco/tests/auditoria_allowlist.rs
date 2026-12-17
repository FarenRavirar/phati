mod common;

use dominio::auditoria::{ACOES, CAMPOS_PERMITIDOS, ErroAuditoria, detalhe_filtrado};
use serde_json::{Value, json};

#[test]
fn contrato_da_allowlist_recusa_acao_filtra_chave_e_grava_vazio() {
    let erro =
        detalhe_filtrado("acao_inventada", common::objeto(json!({"valor": "x"}))).unwrap_err();
    assert_eq!(
        erro,
        ErroAuditoria::AcaoDesconhecida("acao_inventada".into())
    );

    assert!(ACOES.contains(&"fazenda_criada"));
    assert!(
        !CAMPOS_PERMITIDOS
            .iter()
            .any(|(nome, _)| *nome == "fazenda_criada")
    );
    let vazio = detalhe_filtrado(
        "fazenda_criada",
        common::objeto(json!({"nome": "F1", "valor": "R$ 10", "cpf": "52998224725"})),
    )
    .unwrap();
    assert!(vazio.is_empty());

    let filtrado = detalhe_filtrado(
        "atributo_validado",
        common::objeto(json!({
            "feicao_id": 7,
            "atributo_id": 3,
            "versao": 2,
            "valor": "R$ 10",
            "cpf": "52998224725"
        })),
    )
    .unwrap();
    assert_eq!(
        Value::Object(filtrado),
        json!({"feicao_id": 7, "atributo_id": 3, "versao": 2})
    );

    let bloqueada = detalhe_filtrado(
        "conta_bloqueada",
        common::objeto(json!({"segundos": 30, "cpf": "52998224725", "token": "token-sintetico"})),
    )
    .unwrap();
    assert_eq!(Value::Object(bloqueada), json!({"segundos": 30}));
}

#[tokio::test]
async fn banco_aplica_contrato_e_recusa_acao_desconhecida() {
    let pool = common::banco().await;
    let mut tx = pool.begin().await.unwrap();

    for (acao, entrada, esperado) in [
        (
            "conta_bloqueada",
            json!({"segundos": 30, "cpf": "52998224725"}),
            json!({"segundos": 30}),
        ),
        (
            "login_sucesso",
            json!({"cpf": "52998224725", "segundos": 30}),
            json!({}),
        ),
        (
            "fazenda_criada",
            json!({"nome": "F1", "valor": "R$ 10"}),
            json!({}),
        ),
    ] {
        common::registrar_e_conferir_detalhe(&mut tx, 30, acao, entrada, esperado).await;
    }

    let erro = banco::registrar_auditoria(
        &mut tx,
        Some(30),
        "acao_inventada",
        common::objeto(json!({"valor": "x"})),
    )
    .await
    .unwrap_err();
    common::assert_erro_acao_desconhecida(erro, "acao_inventada");

    tx.rollback().await.unwrap();
    pool.close().await;
}
