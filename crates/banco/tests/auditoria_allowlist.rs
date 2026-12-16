mod common;

use dominio::auditoria::{ACOES, CAMPOS_PERMITIDOS, ErroAuditoria, detalhe_filtrado};
use serde_json::{Map, Value, json};

fn mapa(valor: Value) -> Map<String, Value> {
    valor.as_object().cloned().expect("objeto de teste")
}

#[test]
fn acao_fora_da_lista_falha() {
    let erro = detalhe_filtrado("acao_inventada", mapa(json!({"valor": "x"}))).unwrap_err();
    assert_eq!(
        erro,
        ErroAuditoria::AcaoDesconhecida("acao_inventada".into())
    );
}

#[test]
fn acao_sem_entrada_na_allowlist_grava_detalhe_vazio() {
    assert!(ACOES.contains(&"fazenda_criada"));
    assert!(
        !CAMPOS_PERMITIDOS
            .iter()
            .any(|(nome, _)| *nome == "fazenda_criada")
    );
    let detalhe = detalhe_filtrado(
        "fazenda_criada",
        mapa(json!({"nome": "F1", "valor": "R$ 10", "cpf": "52998224725"})),
    )
    .unwrap();
    assert!(detalhe.is_empty());
}

#[test]
fn chave_fora_da_allowlist_e_descartada() {
    let detalhe = detalhe_filtrado(
        "atributo_validado",
        mapa(json!({
            "feicao_id": 7,
            "atributo_id": 3,
            "versao": 2,
            "valor": "R$ 10",
            "cpf": "52998224725"
        })),
    )
    .unwrap();
    assert_eq!(
        Value::Object(detalhe),
        json!({"feicao_id": 7, "atributo_id": 3, "versao": 2})
    );
}

#[test]
fn conta_bloqueada_aceita_so_segundos() {
    let detalhe = detalhe_filtrado(
        "conta_bloqueada",
        mapa(json!({"segundos": 30, "cpf": "52998224725", "token": "token-sintetico"})),
    )
    .unwrap();
    assert_eq!(Value::Object(detalhe), json!({"segundos": 30}));
}

async fn detalhe_da_acao(tx: &mut sqlx::Transaction<'_, sqlx::Postgres>, acao: &str) -> Value {
    let detalhe: String = sqlx::query_scalar(
        "SELECT detalhe::text FROM app.evento_auditoria
         WHERE pessoa_id = 30 AND acao = $1
         ORDER BY id DESC LIMIT 1",
    )
    .bind(acao)
    .fetch_one(&mut **tx)
    .await
    .unwrap();
    serde_json::from_str(&detalhe).unwrap()
}

#[tokio::test]
async fn banco_aplica_contrato_e_recusa_acao_desconhecida() {
    let pool = common::banco().await;
    let mut tx = pool.begin().await.unwrap();

    banco::registrar_auditoria(
        &mut tx,
        Some(30),
        "conta_bloqueada",
        mapa(json!({"segundos": 30, "cpf": "52998224725"})),
    )
    .await
    .unwrap();
    assert_eq!(
        detalhe_da_acao(&mut tx, "conta_bloqueada").await,
        json!({"segundos": 30})
    );

    banco::registrar_auditoria(
        &mut tx,
        Some(30),
        "login_sucesso",
        mapa(json!({"cpf": "52998224725", "segundos": 30})),
    )
    .await
    .unwrap();
    assert_eq!(detalhe_da_acao(&mut tx, "login_sucesso").await, json!({}));

    banco::registrar_auditoria(
        &mut tx,
        Some(30),
        "fazenda_criada",
        mapa(json!({"nome": "F1", "valor": "R$ 10"})),
    )
    .await
    .unwrap();
    assert_eq!(detalhe_da_acao(&mut tx, "fazenda_criada").await, json!({}));

    let erro = banco::registrar_auditoria(
        &mut tx,
        Some(30),
        "acao_inventada",
        mapa(json!({"valor": "x"})),
    )
    .await
    .unwrap_err();
    assert!(matches!(
        erro,
        banco::ErroBanco::Auditoria(ErroAuditoria::AcaoDesconhecida(_))
    ));

    tx.rollback().await.unwrap();
    pool.close().await;
}
