mod common;

use axum::http::{Request, header};
use tower::ServiceExt;
use web::roteador;

// T5.9.1: a sessão nasce no `GET /entrar` que pede o token por JSON (o login é a casca do SvelteKit).
#[tokio::test]
async fn entrada_cria_cookie_de_sessao_com_atributos_de_seguranca() {
    let (pool, base, nome) = common::banco_isolado().await;
    let resposta = roteador(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        false,
    )
    .oneshot(
        Request::builder()
            .uri("/entrar")
            .header(header::ACCEPT, "application/json")
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    let cookie = resposta.headers()["set-cookie"].to_str().unwrap();
    assert!(
        cookie.contains("HttpOnly") && cookie.contains("Secure") && cookie.contains("SameSite=Lax")
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}
