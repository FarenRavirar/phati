mod common;

use axum::{body::to_bytes, http::Request};
use tower::ServiceExt;
use web::roteador;

fn nonce_dinamico() -> String {
    axum_tower_sessions_csrf::generate_token()
}

// T5.9.1: a API (JSON) segue com nonce e sem diretiva inline; a casca do login e do mapa leva a CSP do build (hash).
#[tokio::test]
async fn csp_da_api_leva_nonce_e_sem_unsafe_inline() {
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
            .header(axum::http::header::ACCEPT, "application/json")
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    let politica = resposta.headers()["content-security-policy"]
        .to_str()
        .unwrap()
        .to_owned();
    assert!(politica.contains("nonce-") && !politica.contains(concat!("unsafe", "-inline")));
    assert!(!nonce_da_diretiva(&politica, "style-src").is_empty());
    assert!(!nonce_da_diretiva(&politica, "script-src").is_empty());
    let corpo = to_bytes(resposta.into_body(), 128 * 1024).await.unwrap();
    let json = String::from_utf8(corpo.to_vec()).unwrap();
    assert!(json.contains("csrf_token"), "corpo JSON sem token: {json}");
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

// Com o fundo Google ligado, /entrar (casca de login, não o mapa) sai same-origin: a política strict só vale no mapa.
// O pool é preguiçoso e aponta para um endereço fechado: o cabeçalho sai no middleware, sem consultar o banco.
// Sem build (estático None), /entrar responde 503 sem casca e este teste prova só o cabeçalho. A casca com 200 e o
// cabeçalho na página real ficam com navegador/rust-front.spec.js ("sem sessão: entrar e rota inexistente levam CSP...").
#[tokio::test]
async fn entrar_com_fundo_google_segue_same_origin() {
    let pool = sqlx::postgres::PgPoolOptions::new()
        .connect_lazy("postgres://sem-banco@127.0.0.1:1/nada")
        .unwrap();
    let app = web::roteador_com_mapa(
        pool,
        common::chave_teste(),
        "https://exemplo.test",
        true,
        b"segredo-sintetico-de-teste-0123456789".to_vec(),
        None,
        1000,
        None,
        web::ConfiguracaoCspMapa::nova_com_chave(
            true,
            Some("https://tile.googleapis.com"),
            "chave-fixture",
        ),
    );
    let resposta = app
        .oneshot(
            Request::builder()
                .uri("/entrar")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resposta.headers()["referrer-policy"], "same-origin");
}
