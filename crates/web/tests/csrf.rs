mod common;

use axum::{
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
