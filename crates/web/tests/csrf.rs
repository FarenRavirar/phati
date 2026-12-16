mod common;

use axum::{
    Router,
    body::to_bytes,
    http::StatusCode,
    http::{Request, header},
};
use tower::ServiceExt;
use web::roteador;

#[tokio::test]
async fn mutacao_sem_token_ou_origem_e_negada() {
    let (pool, base, nome) = common::banco_isolado().await;
    let resposta = roteador(pool.clone(), "https://exemplo.test", false)
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/sair")
                .header(header::CONTENT_LENGTH, "0")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::FORBIDDEN);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn logout_exige_csrf_e_so_encerra_sessao_com_token_correto() {
    let (pool, base, nome) = common::banco_isolado().await;
    let app = roteador(pool.clone(), "https://exemplo.test", false);
    let (cookie_antigo, token) = obter_sessao_inicial(&app).await;
    let login = enviar_login(&app, &cookie_antigo, &token).await;
    assert_eq!(login.status(), StatusCode::SEE_OTHER);
    let cookie = cookie_da(login.headers());

    for token_enviado in [None, Some("token-incorreto")] {
        let resposta = enviar_sair(&app, &cookie, token_enviado).await;
        assert_eq!(
            resposta.status(),
            StatusCode::FORBIDDEN,
            "token {token_enviado:?}"
        );
        assert_eq!(
            status_painel(&app, &cookie).await,
            StatusCode::OK,
            "token {token_enviado:?}"
        );
    }

    let sair = enviar_sair(&app, &cookie, Some(token.as_str())).await;
    assert_eq!(sair.status(), StatusCode::SEE_OTHER);
    assert_eq!(sair.headers()[header::LOCATION], "/entrar");
    assert_eq!(status_painel(&app, &cookie).await, StatusCode::SEE_OTHER);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

async fn enviar_sair(app: &Router, cookie: &str, token: Option<&str>) -> axum::response::Response {
    let mut pedido = Request::builder()
        .method("POST")
        .uri("/sair")
        .header(header::ORIGIN, "https://exemplo.test")
        .header(header::CONTENT_LENGTH, "0")
        .header(header::COOKIE, cookie);
    if let Some(valor) = token {
        pedido = pedido.header("x-csrf-token", valor);
    }
    app.clone()
        .oneshot(pedido.body(axum::body::Body::empty()).unwrap())
        .await
        .unwrap()
}

async fn status_painel(app: &Router, cookie: &str) -> StatusCode {
    app.clone()
        .oneshot(
            Request::builder()
                .uri("/painel")
                .header(header::COOKIE, cookie)
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap()
        .status()
}

async fn obter_sessao_inicial(app: &Router) -> (String, String) {
    let entrada = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/entrar")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let cookie = cookie_da(entrada.headers());
    let corpo = to_bytes(entrada.into_body(), 128 * 1024).await.unwrap();
    let html = String::from_utf8(corpo.to_vec()).unwrap();
    let token = html
        .split("name=csrf_token value=\"")
        .nth(1)
        .unwrap()
        .split('"')
        .next()
        .unwrap()
        .to_owned();
    (cookie, token)
}

async fn enviar_login(app: &Router, cookie: &str, token: &str) -> axum::response::Response {
    let corpo = "cpf=52998224725&senha=senha-correta&destino=%2Fpainel";
    app.clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/entrar")
                .header(header::ORIGIN, "https://exemplo.test")
                .header("x-csrf-token", token)
                .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
                .header(header::CONTENT_LENGTH, corpo.len().to_string())
                .header(header::COOKIE, cookie)
                .body(axum::body::Body::from(corpo))
                .unwrap(),
        )
        .await
        .unwrap()
}

fn cookie_da(headers: &axum::http::HeaderMap) -> String {
    headers[header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned()
}
