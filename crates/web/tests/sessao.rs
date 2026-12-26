mod common;

use axum::http::{Request, StatusCode, header};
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

// A25/R30: o `POST /sair` revoga a sessão no servidor; o cookie de antes do sair não abre rota protegida.
#[tokio::test]
async fn cookie_de_antes_do_sair_nao_abre_rota_protegida() {
    let (pool, base, nome) = common::banco_isolado().await;
    let app = roteador(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        false,
    );
    let (cookie_inicial, token) = common::obter_sessao_inicial(&app).await;
    let login = common::enviar_login(&app, &cookie_inicial, &token, "%2Fpainel").await;
    assert_eq!(login.status(), StatusCode::SEE_OTHER);
    let cookie = common::cookie_da(login.headers());
    assert_eq!(common::status_painel(&app, &cookie).await, StatusCode::OK);

    let sair = common::enviar_sair(&app, &cookie, Some(token.as_str())).await;
    assert_eq!(sair.status(), StatusCode::SEE_OTHER);
    assert_eq!(sair.headers()[header::LOCATION], "/entrar");

    // Acesso negado no painel é redirecionamento 303 para /entrar com aviso de sessão expirada.
    assert_eq!(
        common::status_painel(&app, &cookie).await,
        StatusCode::SEE_OTHER,
        "cookie antigo após sair não pode abrir o painel"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}
