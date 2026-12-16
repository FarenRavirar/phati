mod common;

use axum::{body::to_bytes, http::Request};
use tower::ServiceExt;
use web::roteador;

#[tokio::test]
async fn csp_e_nonce_chegam_na_resposta_e_no_html() {
    let (pool, base, nome) = common::banco_isolado().await;
    let resposta = roteador(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        true,
    )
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
        .unwrap()
        .to_owned();
    assert!(politica.contains("nonce-") && !politica.contains("unsafe-inline"));
    let corpo = to_bytes(resposta.into_body(), 128 * 1024).await.unwrap();
    let html = String::from_utf8(corpo.to_vec()).unwrap();
    let style_nonce = nonce_da_diretiva(&politica, "style-src");
    let script_nonce = nonce_da_diretiva(&politica, "script-src");
    assert!(!style_nonce.is_empty());
    assert!(!script_nonce.is_empty());
    assert_eq!(nonce_do_elemento(&html, "style"), style_nonce);
    assert_eq!(nonce_do_elemento(&html, "script"), script_nonce);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

fn nonce_da_diretiva(politica: &str, diretiva: &str) -> String {
    let conteudo = politica
        .split(';')
        .map(str::trim)
        .find(|item| item.split_whitespace().next() == Some(diretiva))
        .unwrap_or_else(|| panic!("diretiva {diretiva} ausente na CSP"));
    conteudo
        .split_whitespace()
        .find_map(|token| {
            token
                .strip_prefix("'nonce-")
                .and_then(|valor| valor.strip_suffix('\''))
        })
        .unwrap_or_else(|| panic!("nonce ausente em {diretiva}"))
        .to_owned()
}

fn nonce_do_elemento(html: &str, tag: &str) -> String {
    let abertura = format!("<{tag} ");
    let inicio = html
        .find(&abertura)
        .unwrap_or_else(|| panic!("elemento <{tag}> ausente"));
    let resto = &html[inicio + abertura.len()..];
    let fim_tag = resto.find('>').expect("tag fechada");
    let atributos = &resto[..fim_tag];
    let pos = atributos.find("nonce=\"").expect("atributo nonce");
    let resto = &atributos[pos + "nonce=\"".len()..];
    let fim = resto.find('"').expect("nonce fechado");
    resto[..fim].to_owned()
}

#[tokio::test]
async fn proxy_controlado_redireciona_http_mas_deixa_saude_publica() {
    let (pool, base, nome) = common::banco_isolado().await;
    let app = roteador(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        true,
    );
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
