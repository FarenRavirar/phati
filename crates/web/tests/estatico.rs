mod common;

use axum::{
    body::to_bytes,
    http::{Request, header},
};
use base64::Engine;
use sha2::{Digest, Sha256};
use std::fs;
use tower::ServiceExt;
use web::roteador_com_leituras;

const SCRIPT_BOOT: &str = "console.log('boot');";

fn hash_csp(texto: &str) -> String {
    let digest = Sha256::digest(texto.as_bytes());
    format!(
        "'sha256-{}'",
        base64::engine::general_purpose::STANDARD.encode(digest)
    )
}

// Build falso com a meta CSP que o kit grava: o hash do script inline de boot. Sem dado de cliente.
fn build_falso(nome: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("phati-estatico-{nome}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(dir.join("_app")).unwrap();
    let meta = format!(
        "<meta http-equiv=\"content-security-policy\" content=\"default-src 'self'; script-src 'self' {}; style-src 'self'\">",
        hash_csp(SCRIPT_BOOT)
    );
    fs::write(
        dir.join("index.html"),
        format!("<!doctype html>{meta}<title>GeoPortal</title><script>{SCRIPT_BOOT}</script>"),
    )
    .unwrap();
    fs::write(dir.join("_app/app.js"), "console.log('ok');").unwrap();
    fs::create_dir_all(dir.join("entrar")).unwrap();
    fs::write(
        dir.join("entrar/index.html"),
        format!("<!doctype html>{meta}<title>Entrar casca</title>"),
    )
    .unwrap();
    dir
}

// Devolve o pool e o banco para o teste limpar: `encerrar` remove o banco e fecha o pool.
async fn app_com_estatico(
    nome: &str,
) -> (
    axum::Router,
    std::path::PathBuf,
    sqlx::PgPool,
    String,
    String,
) {
    let (pool, base, nome_banco) = common::banco_catalogo_isolado().await;
    let dir = build_falso(nome);
    let segredo = common::banco_apoio::segredo(&pool).await;
    let app = roteador_com_leituras(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        false,
        segredo,
        None,
        4,
        Some(dir.clone()),
    );
    (app, dir, pool, base, nome_banco)
}

async fn encerrar(pool: sqlx::PgPool, base: &str, nome_banco: &str) {
    common::limpar(base, nome_banco).await;
    pool.close().await;
}

fn pedido(uri: &str) -> Request<axum::body::Body> {
    Request::builder()
        .uri(uri)
        .body(axum::body::Body::empty())
        .unwrap()
}

#[tokio::test]
async fn serve_index_e_asset_do_build() {
    let (app, dir, pool, base, nome_banco) = app_com_estatico("feliz").await;
    let resposta = app.clone().oneshot(pedido("/_app/app.js")).await.unwrap();
    assert_eq!(resposta.status(), 200);
    let corpo = to_bytes(resposta.into_body(), 4096).await.unwrap();
    assert_eq!(corpo.as_ref(), b"console.log('ok');");
    let index = app.oneshot(pedido("/index.html")).await.unwrap();
    assert_eq!(index.status(), 200);
    fs::remove_dir_all(dir).unwrap();
    encerrar(pool, &base, &nome_banco).await;
}

#[tokio::test]
async fn csp_do_index_leva_o_hash_do_script_inline_sem_unsafe_inline() {
    let (app, dir, pool, base, nome_banco) = app_com_estatico("csp-feliz").await;
    let resposta = app.oneshot(pedido("/index.html")).await.unwrap();
    let csp = resposta.headers()["content-security-policy"]
        .to_str()
        .unwrap()
        .to_owned();
    let corpo = to_bytes(resposta.into_body(), 4096).await.unwrap();
    let html = String::from_utf8(corpo.to_vec()).unwrap();
    assert!(html.contains(&format!("<script>{SCRIPT_BOOT}</script>")));
    assert!(csp.contains(&format!("script-src 'self' {}", hash_csp(SCRIPT_BOOT))));
    // A diretiva inline proibida fica montada em partes: o teste confere a ausência sem repetir o literal.
    assert!(!csp.contains(concat!("unsafe", "-inline")), "CSP: {csp}");
    fs::remove_dir_all(dir).unwrap();
    encerrar(pool, &base, &nome_banco).await;
}

#[tokio::test]
async fn script_inline_alterado_sem_novo_build_nao_bate_com_o_hash_do_header() {
    // Infeliz: o HTML muda, a meta (e o header) continuam com o hash antigo; a conferência reprova.
    let (app, dir, pool, base, nome_banco) = app_com_estatico("csp-mutacao").await;
    let index = dir.join("index.html");
    let original = fs::read_to_string(&index).unwrap();
    fs::write(&index, original.replace(SCRIPT_BOOT, "alert(1);")).unwrap();
    let resposta = app.oneshot(pedido("/index.html")).await.unwrap();
    let csp = resposta.headers()["content-security-policy"]
        .to_str()
        .unwrap()
        .to_owned();
    assert!(!csp.contains(&hash_csp("alert(1);")));
    assert!(csp.contains(&hash_csp(SCRIPT_BOOT)));
    fs::remove_dir_all(dir).unwrap();
    encerrar(pool, &base, &nome_banco).await;
}

#[tokio::test]
async fn asset_e_html_do_build_levam_cache_privado() {
    // Medido antes da correção: o ServeDir não punha Cache-Control nos assets (o MapLibre saiu do Rust sem o cabeçalho).
    let (app, dir, pool, base, nome_banco) = app_com_estatico("cache-privado").await;
    for uri in ["/_app/app.js", "/index.html"] {
        let resposta = app.clone().oneshot(pedido(uri)).await.unwrap();
        assert_eq!(resposta.status(), 200, "{uri}");
        assert_eq!(
            resposta.headers()[header::CACHE_CONTROL],
            "private, no-cache",
            "{uri}"
        );
        assert_eq!(resposta.headers()[header::VARY], "Cookie", "{uri}");
    }
    fs::remove_dir_all(dir).unwrap();
    encerrar(pool, &base, &nome_banco).await;
}

#[tokio::test]
async fn arquivo_ausente_responde_404() {
    let (app, dir, pool, base, nome_banco) = app_com_estatico("ausente").await;
    let resposta = app.oneshot(pedido("/nao-existe.js")).await.unwrap();
    assert_eq!(resposta.status(), 404);
    fs::remove_dir_all(dir).unwrap();
    encerrar(pool, &base, &nome_banco).await;
}

#[tokio::test]
async fn path_traversal_fora_do_build_responde_404() {
    let (app, dir, pool, base, nome_banco) = app_com_estatico("traversal").await;
    let segredo = dir
        .parent()
        .unwrap()
        .join(format!("segredo-{}.txt", std::process::id()));
    fs::write(&segredo, "NAO_PODE_VAZAR").unwrap();
    let nome = segredo.file_name().unwrap().to_str().unwrap().to_owned();
    for uri in [
        format!("/../{nome}"),
        format!("/%2e%2e/{nome}"),
        format!("/_app/../../{nome}"),
    ] {
        let resposta = app.clone().oneshot(pedido(&uri)).await.unwrap();
        assert_eq!(resposta.status(), 404, "uri {uri}");
        let corpo = to_bytes(resposta.into_body(), 4096).await.unwrap();
        assert!(!String::from_utf8_lossy(&corpo).contains("NAO_PODE_VAZAR"));
    }
    fs::remove_file(segredo).unwrap();
    fs::remove_dir_all(dir).unwrap();
    encerrar(pool, &base, &nome_banco).await;
}

#[tokio::test]
async fn rota_da_api_nao_e_sobreposta_pelo_build() {
    // Com `Accept: application/json`, `/entrar` é a API (token CSRF), mesmo com o build que tem `entrar/index.html`.
    let (app, dir, pool, base, nome_banco) = app_com_estatico("api").await;
    let pedido_json = Request::builder()
        .uri("/entrar")
        .header(axum::http::header::ACCEPT, "application/json")
        .body(axum::body::Body::empty())
        .unwrap();
    let resposta = app.oneshot(pedido_json).await.unwrap();
    assert_eq!(resposta.status(), 200);
    let corpo = to_bytes(resposta.into_body(), 128 * 1024).await.unwrap();
    let texto = String::from_utf8_lossy(&corpo);
    assert!(texto.contains("csrf_token"), "{texto}");
    assert!(!texto.contains("Entrar casca"));
    fs::remove_dir_all(dir).unwrap();
    encerrar(pool, &base, &nome_banco).await;
}

#[tokio::test]
async fn entrar_sem_json_serve_a_casca_do_build() {
    let (app, dir, pool, base, nome_banco) = app_com_estatico("casca-entrar").await;
    let resposta = app.oneshot(pedido("/entrar")).await.unwrap();
    assert_eq!(resposta.status(), 200);
    let corpo = to_bytes(resposta.into_body(), 128 * 1024).await.unwrap();
    assert!(String::from_utf8_lossy(&corpo).contains("Entrar casca"));
    fs::remove_dir_all(dir).unwrap();
    encerrar(pool, &base, &nome_banco).await;
}

// Resíduo da ponte wasm (T5.9.1): as rotas `/static/ponte-mapa.*` saíram com o SSR Leptos. Sem
// banco: o pool é preguiçoso e nenhuma destas rotas o consulta; o pedido só precisa devolver 404.
#[tokio::test]
async fn rotas_da_ponte_wasm_removidas_respondem_404() {
    let pool = sqlx::PgPool::connect_lazy("postgres://nao-conecta@127.0.0.1:1/nada").unwrap();
    let app = roteador_com_leituras(
        pool,
        common::chave_teste(),
        "https://exemplo.test",
        false,
        Vec::new(),
        None,
        4,
        None,
    );
    for uri in ["/static/ponte-mapa.wasm", "/static/ponte-mapa.js"] {
        let resposta = app.clone().oneshot(pedido(uri)).await.unwrap();
        assert_eq!(resposta.status(), 404, "rota residual em {uri}");
    }
}
