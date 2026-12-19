mod common;

use axum::http::{Request, StatusCode, header};
use tower::ServiceExt;
use web::roteador;

#[tokio::test]
async fn mutacao_sem_token_ou_origem_e_negada() {
    let (pool, base, nome) = common::banco_isolado().await;
    let resposta = roteador(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        false,
    )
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
    let app = roteador(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        false,
    );
    let (cookie_antigo, token) = common::obter_sessao_inicial(&app).await;
    let login = common::enviar_login(&app, &cookie_antigo, &token, "%2Fpainel").await;
    assert_eq!(login.status(), StatusCode::SEE_OTHER);
    let cookie = common::cookie_da(login.headers());

    for token_enviado in [None, Some("token-incorreto")] {
        let resposta = common::enviar_sair(&app, &cookie, token_enviado).await;
        assert_eq!(
            resposta.status(),
            StatusCode::FORBIDDEN,
            "token {token_enviado:?}"
        );
        assert_eq!(
            common::status_painel(&app, &cookie).await,
            StatusCode::OK,
            "token {token_enviado:?}"
        );
    }

    let sair = common::enviar_sair(&app, &cookie, Some(token.as_str())).await;
    assert_eq!(sair.status(), StatusCode::SEE_OTHER);
    assert_eq!(sair.headers()[header::LOCATION], "/entrar");
    assert_eq!(
        common::status_painel(&app, &cookie).await,
        StatusCode::SEE_OTHER
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}
