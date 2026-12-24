//! Aba Camadas da fazenda (Django `versoes_da_fazenda`, `fazenda.py` COLUNAS_CAMADAS): versão, data de envio e nome de quem
//! enviou, pelo catálogo da fazenda (`/…/catalogo`). Ausente vira `null` (a tela mostra "Sem informação"), nunca zero.
//!
//! Fixture (`common::FIXTURE_CATALOGO_SQL`): camada 70 tem a versão vigente 80 (enviada pela pessoa 33) e uma não vigente 84;
//! camada 71 tem a versão vigente 81, sem número nem data. A pessoa 30 é Administrador da fazenda 20; a 36 é de outra empresa.

mod common;

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use serde_json::Value;
use tower::ServiceExt;

const PESSOA_ADMIN: i64 = 30;
const PESSOA_OUTRA_EMPRESA: i64 = 36;
const PESSOA_QUE_ENVIOU: i64 = 33;

async fn catalogo(app: &Router, cookie: &str, uri: &str) -> (StatusCode, Value) {
    let pedido = Request::builder()
        .method("GET")
        .uri(uri)
        .header(header::COOKIE, cookie)
        .body(Body::empty())
        .unwrap();
    let resposta = app.clone().oneshot(pedido).await.unwrap();
    let status = resposta.status();
    let corpo = to_bytes(resposta.into_body(), 256 * 1024).await.unwrap();
    let json = serde_json::from_slice(&corpo).unwrap_or(Value::Null);
    (status, json)
}

fn camada(corpo: &Value, id: i64) -> &Value {
    corpo["camadas"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == id)
        .unwrap_or_else(|| panic!("camada {id} ausente em {corpo}"))
}

#[tokio::test]
async fn aba_camadas_mostra_versao_data_e_quem_enviou() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    // 02:30 UTC é 23:30 do dia anterior em São Paulo (TIME_ZONE do Django): a data mostrada é 14/01, não 15/01.
    sqlx::query("UPDATE app.versao_camada SET numero = 3, criada_em = TIMESTAMPTZ '2026-01-15 02:30:00+00' WHERE id = 80")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("UPDATE app.pessoa SET nome = 'Pessoa Sintetica Envio' WHERE id = $1")
        .bind(PESSOA_QUE_ENVIOU)
        .execute(&pool)
        .await
        .unwrap();
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, PESSOA_ADMIN).await;
    let (status, corpo) = catalogo(&app, &cookie, "/empresa/10/fazenda/20/catalogo").await;
    assert_eq!(status, StatusCode::OK, "{corpo}");
    let linha = camada(&corpo, 70);
    assert_eq!(linha["versao"], 3, "{corpo}");
    assert_eq!(linha["enviada_em"], "2026-01-14", "{corpo}");
    assert_eq!(linha["enviada_por"], "Pessoa Sintetica Envio", "{corpo}");
    // A versão não vigente (84) não vira a linha: a camada segue com 1 feição da vigente 80.
    assert_eq!(linha["feicoes"], 1, "{corpo}");
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn aba_camadas_ausente_ou_em_branco_vira_null_e_a_contagem_segue() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    // Camada 71: versão 81 sem número e sem data (fixture). A pessoa que enviou fica com nome só de espaços.
    sqlx::query("UPDATE app.pessoa SET nome = '   ' WHERE id = $1")
        .bind(PESSOA_QUE_ENVIOU)
        .execute(&pool)
        .await
        .unwrap();
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, PESSOA_ADMIN).await;
    let (status, corpo) = catalogo(&app, &cookie, "/empresa/10/fazenda/20/catalogo").await;
    assert_eq!(status, StatusCode::OK, "{corpo}");
    let linha = camada(&corpo, 71);
    assert!(linha["versao"].is_null(), "{corpo}");
    assert!(linha["enviada_em"].is_null(), "{corpo}");
    assert!(linha["enviada_por"].is_null(), "{corpo}");
    // Contagem real de feições continua: 1, não nulo.
    assert_eq!(linha["feicoes"], 1, "{corpo}");
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn aba_camadas_nega_quem_nao_ve_a_fazenda() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    sqlx::query("UPDATE app.pessoa SET nome = 'Pessoa Sintetica Envio' WHERE id = $1")
        .bind(PESSOA_QUE_ENVIOU)
        .execute(&pool)
        .await
        .unwrap();
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, PESSOA_OUTRA_EMPRESA).await;
    let (status, corpo) = catalogo(&app, &cookie, "/empresa/10/fazenda/20/catalogo").await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{corpo}");
    assert!(
        !corpo.to_string().contains("Pessoa Sintetica Envio"),
        "{corpo}"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}
