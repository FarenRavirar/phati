mod common;

use axum::{
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use std::{
    fs,
    time::{SystemTime, UNIX_EPOCH},
};
use tower::ServiceExt;
use web::roteador_com_segredo;

static PONTE_AMBIENTE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn caminho_temporario(nome: &str) -> std::path::PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    std::env::temp_dir().join(format!("phati-{nome}-{}-{nanos}", std::process::id()))
}

#[tokio::test]
async fn ponte_mapa_carrega_arquivo_configurado() {
    let _guarda = PONTE_AMBIENTE.lock().await;
    let caminho = caminho_temporario("ponte-wasm");
    fs::write(&caminho, b"fixture wasm").unwrap();
    // A variável de ambiente é a configuração externa do recurso, não dado de cliente.
    unsafe { std::env::set_var("PHATI_PONTE_MAPA_WASM", &caminho) };

    let resposta = web::fazenda::ponte_mapa_wasm().await;
    assert_eq!(resposta.headers()[header::CONTENT_TYPE], "application/wasm");
    let corpo = to_bytes(resposta.into_body(), 1024).await.unwrap();

    assert_eq!(corpo.as_ref(), b"fixture wasm");

    // Segunda leitura sai do cache do recurso (sem reler o arquivo).
    let resposta = web::fazenda::ponte_mapa_wasm().await;
    assert_eq!(resposta.headers()[header::CONTENT_TYPE], "application/wasm");
    let corpo = to_bytes(resposta.into_body(), 1024).await.unwrap();
    assert_eq!(corpo.as_ref(), b"fixture wasm");

    unsafe { std::env::remove_var("PHATI_PONTE_MAPA_WASM") };
    fs::remove_file(caminho).unwrap();
}

#[tokio::test]
async fn ponte_mapa_falha_sem_expor_configuracao_ou_io() {
    let _guarda = PONTE_AMBIENTE.lock().await;
    unsafe { std::env::remove_var("PHATI_PONTE_MAPA_JS") };
    let resposta = web::fazenda::ponte_mapa_js().await;
    assert_eq!(resposta.status(), StatusCode::INTERNAL_SERVER_ERROR);
    let corpo = to_bytes(resposta.into_body(), 1024).await.unwrap();
    let texto = String::from_utf8_lossy(&corpo);
    assert!(!texto.contains("PHATI_PONTE_MAPA_JS"));
    assert!(!texto.contains("não configurada"));

    let caminho = caminho_temporario("ponte-js-ausente");
    unsafe { std::env::set_var("PHATI_PONTE_MAPA_JS", &caminho) };
    let resposta = web::fazenda::ponte_mapa_js().await;
    assert_eq!(resposta.status(), StatusCode::INTERNAL_SERVER_ERROR);
    let corpo = to_bytes(resposta.into_body(), 1024).await.unwrap();
    let texto = String::from_utf8_lossy(&corpo);
    assert!(!texto.contains("PHATI_PONTE_MAPA_JS"));
    assert!(!texto.contains("No such file"));
    unsafe { std::env::remove_var("PHATI_PONTE_MAPA_JS") };
}
#[tokio::test]
async fn recurso_estatico_tem_tipo_e_cache_privado() {
    for (resposta, tipo) in [
        (web::fazenda::maplibre_css().await, "text/css"),
        (web::fazenda::maplibre_js().await, "text/javascript"),
        (web::fazenda::maplibre_worker().await, "text/javascript"),
        (web::fazenda::fundo_google_js().await, "text/javascript"),
    ] {
        assert_eq!(resposta.headers()[header::CONTENT_TYPE], tipo);
        assert_eq!(
            resposta.headers()[header::CACHE_CONTROL],
            "private, no-cache"
        );
    }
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

async fn pedir_fazenda(app: &axum::Router, cookie: Option<&str>) -> axum::response::Response {
    let mut builder = Request::builder().uri("/empresa/10/fazenda/20");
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
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 36).await;
    let resposta = pedir_fazenda(&app, Some(&cookie)).await;
    assert_eq!(resposta.status(), StatusCode::NOT_FOUND);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn fazenda_sem_concessao_retorna_404() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 35).await;
    let resposta = pedir_fazenda(&app, Some(&cookie)).await;
    assert_eq!(resposta.status(), StatusCode::NOT_FOUND);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn fazenda_autorizada_renderiza_mapa_com_html_e_recursos() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;
    let resposta = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/empresa/10/fazenda/20")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::OK);
    assert_eq!(
        resposta.headers()[header::CONTENT_TYPE],
        "text/html; charset=utf-8"
    );
    let corpo = to_bytes(resposta.into_body(), 256 * 1024).await.unwrap();
    let html = String::from_utf8(corpo.to_vec()).unwrap();
    for esperado in [
        "Mapa da fazenda",
        "const empresa = 10;",
        "const fazenda = 20;",
        "Mapa carregando.",
        "data-google-ativo=\"false\"",
        "alertas-destaque-area",
        "fundo-google",
    ] {
        assert!(html.contains(esperado), "HTML sem {esperado}");
    }
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn fazenda_com_id_invalido_retorna_404() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;
    let resposta = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/empresa/invalido/fazenda/20")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::NOT_FOUND);
    common::limpar(&base, &nome).await;
    pool.close().await;
}
