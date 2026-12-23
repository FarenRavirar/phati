mod common;

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use std::fs;
use tower::ServiceExt;
use web::{roteador_com_camadas, roteador_com_segredo};

const CASCA_FIXTURE: &str = "<!doctype html><title>GeoPortal mapa</title><meta http-equiv=\"content-security-policy\" content=\"default-src 'self'; img-src 'self' data: blob:; script-src 'self' 'sha256-fixture'\"><div id=\"casca-fixture\"></div>";

// Build falso só com a casca do mapa e a do login: o servidor entrega o que está no build, sem SSR.
fn build_com_casca(nome: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("phati-fazenda-{nome}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(dir.join("entrar")).unwrap();
    fs::write(dir.join("spa.html"), CASCA_FIXTURE).unwrap();
    fs::write(dir.join("entrar/index.html"), CASCA_FIXTURE).unwrap();
    dir
}

async fn app_com_build(pool: &sqlx::PgPool, nome: &str) -> (Router, std::path::PathBuf) {
    let dir = build_com_casca(nome);
    let segredo = common::banco_apoio::segredo(pool).await;
    let app = roteador_com_camadas(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        false,
        segredo,
        None,
        Some(dir.clone()),
    );
    (app, dir)
}

#[tokio::test]
async fn fazenda_sem_sessao_redireciona_ao_entrar() {
    let pool = sqlx::PgPool::connect_lazy("postgres://app@127.0.0.1:1/phati_teste").unwrap();
    let resposta = roteador_com_segredo(
        pool,
        common::chave_teste(),
        "http://127.0.0.1:30001",
        false,
        vec![0; 32],
    )
    .oneshot(
        Request::builder()
            .uri("/empresa/10/fazenda/20")
            .body(Body::empty())
            .unwrap(),
    )
    .await
    .unwrap();
    assert_eq!(resposta.status(), StatusCode::FOUND);
    assert!(
        resposta.headers()["location"]
            .to_str()
            .unwrap()
            .contains("/entrar")
    );
}

async fn pedir_fazenda(app: &Router, uri: &str, cookie: Option<&str>) -> axum::response::Response {
    let mut builder = Request::builder().uri(uri);
    if let Some(cookie) = cookie {
        builder = builder.header(header::COOKIE, cookie);
    }
    app.clone()
        .oneshot(builder.body(Body::empty()).unwrap())
        .await
        .unwrap()
}

#[tokio::test]
async fn fazenda_de_outra_empresa_retorna_404() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let (app, dir) = app_com_build(&pool, "outra-empresa").await;
    let cookie = common::sessao_para(&pool, 36).await;
    let resposta = pedir_fazenda(&app, "/empresa/10/fazenda/20", Some(&cookie)).await;
    assert_eq!(resposta.status(), StatusCode::NOT_FOUND);
    let corpo = to_bytes(resposta.into_body(), 4096).await.unwrap();
    assert!(!String::from_utf8_lossy(&corpo).contains("casca-fixture"));
    fs::remove_dir_all(dir).unwrap();
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn fazenda_sem_concessao_retorna_404() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let (app, dir) = app_com_build(&pool, "sem-concessao").await;
    let cookie = common::sessao_para(&pool, 35).await;
    let resposta = pedir_fazenda(&app, "/empresa/10/fazenda/20", Some(&cookie)).await;
    assert_eq!(resposta.status(), StatusCode::NOT_FOUND);
    fs::remove_dir_all(dir).unwrap();
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn fazenda_autorizada_entrega_a_casca_do_build_com_a_csp_dela() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let (app, dir) = app_com_build(&pool, "autorizada").await;
    let cookie = common::sessao_para(&pool, 30).await;
    let resposta = pedir_fazenda(&app, "/empresa/10/fazenda/20", Some(&cookie)).await;
    assert_eq!(resposta.status(), StatusCode::OK);
    assert_eq!(
        resposta.headers()[header::CONTENT_TYPE],
        "text/html; charset=utf-8"
    );
    let csp = resposta.headers()["content-security-policy"]
        .to_str()
        .unwrap()
        .to_owned();
    assert!(
        csp.contains("script-src 'self' 'sha256-fixture'"),
        "CSP: {csp}"
    );
    assert!(!csp.contains(concat!("unsafe", "-inline")), "CSP: {csp}");
    let corpo = to_bytes(resposta.into_body(), 256 * 1024).await.unwrap();
    assert_eq!(String::from_utf8(corpo.to_vec()).unwrap(), CASCA_FIXTURE);
    fs::remove_dir_all(dir).unwrap();
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn fazenda_autorizada_sem_build_responde_503_e_nao_renderiza() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;
    let resposta = pedir_fazenda(&app, "/empresa/10/fazenda/20", Some(&cookie)).await;
    assert_eq!(resposta.status(), StatusCode::SERVICE_UNAVAILABLE);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn fazenda_com_id_invalido_retorna_404() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let (app, dir) = app_com_build(&pool, "id-invalido").await;
    let cookie = common::sessao_para(&pool, 30).await;
    let resposta = pedir_fazenda(&app, "/empresa/invalido/fazenda/20", Some(&cookie)).await;
    assert_eq!(resposta.status(), StatusCode::NOT_FOUND);
    fs::remove_dir_all(dir).unwrap();
    common::limpar(&base, &nome).await;
    pool.close().await;
}
