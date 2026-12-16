mod common;

use axum::{body::to_bytes, http::Request};
use tower::ServiceExt;
use web::roteador;

#[tokio::test]
async fn csp_e_nonce_chegam_na_resposta_e_no_html() {
    let (pool, base, nome) = common::banco_isolado().await;
    let resposta = roteador(pool.clone(), "https://exemplo.test", true)
        .oneshot(
            Request::builder()
                .uri("/entrar")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let politica = resposta.headers()["content-security-policy"]
        .to_str()
        .unwrap();
    assert!(politica.contains("nonce-") && !politica.contains("unsafe-inline"));
    let corpo = to_bytes(resposta.into_body(), 128 * 1024).await.unwrap();
    assert!(
        String::from_utf8(corpo.to_vec())
            .unwrap()
            .contains("<style nonce=\"")
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn proxy_controlado_redireciona_http_mas_deixa_saude_publica() {
    let (pool, base, nome) = common::banco_isolado().await;
    let app = roteador(pool.clone(), "https://exemplo.test", true);
    let resposta = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/painel")
                .header("x-forwarded-proto", "http")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        resposta.status(),
        axum::http::StatusCode::TEMPORARY_REDIRECT
    );
    assert_eq!(
        resposta.headers()["location"],
        "https://exemplo.test/painel"
    );
    let saude = app
        .oneshot(
            Request::builder()
                .uri("/saude")
                .header("x-forwarded-proto", "http")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_ne!(saude.status(), axum::http::StatusCode::TEMPORARY_REDIRECT);
    common::limpar(&base, &nome).await;
    pool.close().await;
}
