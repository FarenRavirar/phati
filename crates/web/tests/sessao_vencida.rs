mod common;

use axum::http::Request;
use tower::ServiceExt;
use web::roteador;

#[tokio::test]
async fn sessao_vencida_preserva_destino_interno() {
    let (pool, base, nome) = common::banco_isolado().await;
    let resposta = roteador(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        true,
    )
    .oneshot(
        Request::builder()
            .uri("/painel?aba=mapa")
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(
        resposta.headers()["location"],
        "/entrar?aviso=sessao_expirada&proximo=/painel?aba=mapa"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}
