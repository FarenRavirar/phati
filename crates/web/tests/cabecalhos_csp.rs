mod common;

use axum::{body::to_bytes, http::Request};
use tower::ServiceExt;
use web::roteador;

fn nonce_dinamico() -> String {
    axum_tower_sessions_csrf::generate_token()
}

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
async fn variante_do_mapa_so_acrescenta_blob_e_nao_vaza_google() {
    let desligado = web::cabecalhos_csp(
        true,
        &nonce_dinamico(),
        &web::ConfiguracaoCspMapa::nova(false, Some("https://tile.googleapis.com")),
    );
    assert!(desligado.politica.contains("img-src 'self' data: blob:"));
    assert!(!desligado.politica.contains("tile.googleapis.com"));
    assert_eq!(desligado.politica_referenciador, "same-origin");

    let fora = web::cabecalhos_csp(
        false,
        &nonce_dinamico(),
        &web::ConfiguracaoCspMapa::nova(true, Some("https://tile.googleapis.com")),
    );
    assert!(!fora.politica.contains("blob:"));
    assert!(!fora.politica.contains("tile.googleapis.com"));
    assert!(!fora.politica.contains("connect-src"));
    assert_eq!(fora.politica_referenciador, "same-origin");
}

#[test]
fn variante_google_restringe_so_a_origem_dos_tiles() {
    let cabecalhos = web::cabecalhos_csp(
        true,
        &nonce_dinamico(),
        &web::ConfiguracaoCspMapa::nova(true, Some("https://tile.googleapis.com")),
    );
    assert!(
        cabecalhos
            .politica
            .contains("connect-src 'self' https://tile.googleapis.com")
    );
    assert!(
        cabecalhos
            .politica
            .contains("img-src 'self' data: blob: https://tile.googleapis.com")
    );
    assert_eq!(
        cabecalhos.politica_referenciador,
        "strict-origin-when-cross-origin"
    );
}

#[test]
fn configuracao_hostil_ou_ausente_falha_fechado() {
    for origem in [
        None,
        Some("http://tiles.exemplo"),
        Some("https://user@tiles.exemplo"),
        Some("https://tiles.exemplo/mapa"),
        Some("https://tiles.exemplo?x=1"),
    ] {
        let configuracao = web::ConfiguracaoCspMapa::nova(true, origem);
        let cabecalhos = web::cabecalhos_csp(true, &nonce_dinamico(), &configuracao);
        assert!(!cabecalhos.politica.contains("connect-src"));
        assert!(!cabecalhos.politica.contains("tiles.exemplo"));
        assert_eq!(cabecalhos.politica_referenciador, "same-origin");
    }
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
