// Spec 021 Fase 4, fatia 1 (paridade Django): `GET /empresas/pode-criar` responde `{"pode_criar": bool}` pela mesma regra
// do `POST /empresas` (`banco::empresa::pode_criar_empresa`). Plataforma recebe true; Administrador de empresa, false; sem
// sessão, o redirecionamento de login de toda rota protegida. A resposta sai com `no-store`. Dados sintéticos; banco
// descartável com o papel app (common::smtp::app_com_envio_e_pool), RLS real.
mod common;

use axum::{
    body::{Body, to_bytes},
    http::{HeaderMap, Request, StatusCode, header},
};
use common::convite::{ORIGEM, cenario, resposta_de};
use common::smtp::{app_com_envio_e_pool, config_para};
use tower::ServiceExt;

const ROTA: &str = "/empresas/pode-criar";
// Pessoa 7 do banco de login (`common::banco_isolado`), como em `criar_empresa.rs`.
const PESSOA_LOGIN: i64 = 7;

fn pedido_get(cookie: Option<&str>) -> Request<Body> {
    let mut pedido = Request::builder()
        .method("GET")
        .uri(ROTA)
        .header(header::ORIGIN, ORIGEM);
    if let Some(valor) = cookie {
        pedido = pedido.header(header::COOKIE, valor);
    }
    pedido.body(Body::empty()).unwrap()
}

fn tem_no_store(cabecalhos: &HeaderMap) -> bool {
    cabecalhos
        .get(header::CACHE_CONTROL)
        .is_some_and(|valor| valor == "no-store")
}

// Sessão logada como a pessoa 7, com a flag de Administrador da plataforma dada.
async fn logada(app: &axum::Router, superusuario: &sqlx::PgPool, plataforma: bool) -> String {
    sqlx::query("UPDATE app.pessoa SET administrador_plataforma = $1 WHERE id = $2")
        .bind(plataforma)
        .bind(PESSOA_LOGIN)
        .execute(superusuario)
        .await
        .unwrap();
    let (cookie, token) = common::obter_sessao_inicial(app).await;
    let resposta = common::enviar_login(app, &cookie, &token, "%2Fpainel").await;
    assert!(
        resposta.status().is_redirection(),
        "login da pessoa de teste: {}",
        resposta.status()
    );
    common::cookie_da(resposta.headers())
}

// Plataforma: `true`, com `no-store`. Feliz.
#[tokio::test]
async fn plataforma_pode_criar_true_com_no_store() {
    let (app, _como_app, superusuario, base, nome_banco) =
        app_com_envio_e_pool(config_para(1), None).await;
    let cookie = logada(&app, &superusuario, true).await;

    let resposta = app
        .clone()
        .oneshot(pedido_get(Some(&cookie)))
        .await
        .unwrap();
    let cabecalhos = resposta.headers().clone();
    let status = resposta.status();
    let bytes = to_bytes(resposta.into_body(), 64 * 1024).await.unwrap();
    assert_eq!(status, StatusCode::OK);
    assert!(tem_no_store(&cabecalhos), "sem no-store");
    let json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(json, serde_json::json!({"pode_criar": true}));

    superusuario.close().await;
    common::limpar(&base, &nome_banco).await;
}

// Administrador de empresa (não de plataforma): `false`. Negativo de acesso à regra de criar empresa.
#[tokio::test]
async fn administrador_de_empresa_recebe_pode_criar_false() {
    let c = cenario(0).await;
    let (status, cabecalhos, corpo) = resposta_de(&c, pedido_get(Some(c.cookie.as_str()))).await;
    assert_eq!((status, tem_no_store(&cabecalhos)), (StatusCode::OK, true));
    let json: serde_json::Value = serde_json::from_str(&corpo).unwrap();
    assert_eq!(json, serde_json::json!({"pode_criar": false}), "{corpo}");
    c.fechar().await;
}

// Sem sessão: o redirecionamento de login, sem a resposta de permissão e sem corpo de `pode_criar`.
#[tokio::test]
async fn sem_sessao_vai_ao_login_sem_responder_o_booleano() {
    let c = cenario(0).await;
    let (status, _, corpo) = resposta_de(&c, pedido_get(None)).await;
    assert_eq!(status, StatusCode::FOUND, "sem sessão, vai ao login");
    assert!(!corpo.contains("pode_criar"), "sem sessão, sem o booleano");
    c.fechar().await;
}
