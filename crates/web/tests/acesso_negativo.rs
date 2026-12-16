mod common;

use axum::{
    http::{Request, StatusCode},
    response::{IntoResponse, Redirect},
};
use tower::ServiceExt;
use web::roteador;

#[tokio::test]
async fn rota_privada_sem_sessao_nao_entrega_dado() {
    let (pool, base, nome) = common::banco_isolado().await;
    let resposta = roteador(pool.clone(), "https://exemplo.test", false)
        .oneshot(
            Request::builder()
                .uri("/painel")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::SEE_OTHER);
    assert_eq!(
        resposta.headers()["location"],
        Redirect::to("/entrar?aviso=sessao_expirada&proximo=/painel")
            .into_response()
            .headers()["location"]
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}
