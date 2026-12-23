//! Token CSRF do login por JSON (T5.9.6): `GET /entrar` com `Accept: application/json` devolve o token da
//! sessão, e o `POST /entrar` que o usa passa pelo CSRF. Sem o cabeçalho, o `GET /entrar` entrega a casca do
//! build do SvelteKit (T5.9.1: o SSR Leptos saiu), sem token no corpo.

mod common;

use axum::body::to_bytes;
use axum::http::{Request, StatusCode, header};
use tower::ServiceExt;
use web::contrato::TokenCsrf;
use web::{roteador, roteador_com_camadas};

fn pedido_get(uri: &str, aceita_json: bool) -> Request<axum::body::Body> {
    let mut pedido = Request::builder().method("GET").uri(uri);
    if aceita_json {
        pedido = pedido.header(header::ACCEPT, "application/json");
    }
    pedido.body(axum::body::Body::empty()).unwrap()
}

#[tokio::test]
async fn get_entrar_json_devolve_token_que_o_post_aceita() {
    let (pool, base, nome) = common::banco_isolado().await;
    let app = roteador(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        false,
    );
    let resposta = app
        .clone()
        .oneshot(pedido_get("/entrar", true))
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::OK);
    assert_eq!(resposta.headers()[header::CONTENT_TYPE], "application/json");
    let cookie = common::cookie_da(resposta.headers());
    let corpo = to_bytes(resposta.into_body(), 4096).await.unwrap();
    let token: TokenCsrf = serde_json::from_slice(&corpo).expect("corpo é TokenCsrf");
    assert!(!token.csrf_token.is_empty());

    // Token certo com senha errada: chega à checagem de senha (401), não ao CSRF (403).
    let tentativa = app
        .oneshot(common::pedido_login(
            &cookie,
            &token.csrf_token,
            &common::corpo_login(common::SENHA_ERRADA_SINTETICA, "%2Fpainel"),
        ))
        .await
        .unwrap();
    assert_eq!(tentativa.status(), StatusCode::UNAUTHORIZED);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

const CASCA_LOGIN: &str = "<!doctype html><meta http-equiv=\"content-security-policy\" content=\"default-src 'self'; script-src 'self' 'sha256-login'\"><title>Entrar casca</title>";

#[tokio::test]
async fn get_entrar_sem_accept_json_entrega_a_casca_do_build_sem_token() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let dir = std::env::temp_dir().join(format!("phati-entrar-casca-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("entrar")).unwrap();
    std::fs::write(dir.join("entrar/index.html"), CASCA_LOGIN).unwrap();
    let segredo = common::banco_apoio::segredo(&pool).await;
    let app = roteador_com_camadas(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        false,
        segredo,
        None,
        Some(dir.clone()),
    );
    let resposta = app.oneshot(pedido_get("/entrar", false)).await.unwrap();
    assert_eq!(resposta.status(), StatusCode::OK);
    assert!(
        resposta.headers()[header::CONTENT_TYPE]
            .to_str()
            .unwrap()
            .starts_with("text/html")
    );
    let csp = resposta.headers()["content-security-policy"]
        .to_str()
        .unwrap()
        .to_owned();
    assert!(csp.contains("'sha256-login'"), "CSP da casca: {csp}");
    let corpo = to_bytes(resposta.into_body(), 64 * 1024).await.unwrap();
    let texto = String::from_utf8_lossy(&corpo);
    assert_eq!(texto, CASCA_LOGIN);
    assert!(
        !texto.contains("csrf_token"),
        "casca não leva token: {texto}"
    );
    std::fs::remove_dir_all(dir).unwrap();
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn get_entrar_sem_build_e_sem_json_responde_503() {
    let (pool, base, nome) = common::banco_isolado().await;
    let app = roteador(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        false,
    );
    let resposta = app.oneshot(pedido_get("/entrar", false)).await.unwrap();
    assert_eq!(resposta.status(), StatusCode::SERVICE_UNAVAILABLE);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn post_entrar_com_token_json_falso_e_negado() {
    let (pool, base, nome) = common::banco_isolado().await;
    let app = roteador(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        false,
    );
    let resposta = app
        .clone()
        .oneshot(pedido_get("/entrar", true))
        .await
        .unwrap();
    let cookie = common::cookie_da(resposta.headers());
    let negado = app
        .oneshot(common::pedido_login(
            &cookie,
            "token-inventado",
            &common::corpo_login(common::SENHA_ERRADA_SINTETICA, "%2Fpainel"),
        ))
        .await
        .unwrap();
    assert_eq!(negado.status(), StatusCode::FORBIDDEN);
    common::limpar(&base, &nome).await;
    pool.close().await;
}
