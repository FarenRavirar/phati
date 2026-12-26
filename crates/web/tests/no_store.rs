//! `Cache-Control: no-store` nas páginas e respostas de identidade (021 R18, T0A.9, T2.5, T4.7), com o build estático
//! (cascas do SvelteKit) e com o envio ligado. Cada rota da lista precisa de caso; tirar uma reprova.

mod common;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use common::smtp::{
    app_com_envio, config_para, esperar_mensagens, formulario, segredo_do_link, servidor_smtp,
    sessao_e_token,
};
use std::path::PathBuf;
use std::time::Duration;
use tower::ServiceExt;

// Build mínimo: cada casca tem a meta CSP que o axum lê. Sem o arquivo, a casca não sai.
const CASCA: &str = "<!doctype html><html><head><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self'\"><title>GeoPortal</title></head><body>CASCA-SPA</body></html>";

fn build_com_cascas() -> PathBuf {
    let dir =
        PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!("no-store-{}", std::process::id()));
    for caminho in [
        "spa.html",
        "entrar/index.html",
        "inicio/index.html",
        "esqueci-senha/index.html",
        "redefinir-senha/index.html",
    ] {
        let arquivo = dir.join(caminho);
        std::fs::create_dir_all(arquivo.parent().unwrap()).unwrap();
        std::fs::write(arquivo, CASCA).unwrap();
    }
    dir
}

async fn get(app: &Router, uri: &str, cookie: Option<&str>) -> axum::response::Response {
    let mut pedido = Request::builder().method("GET").uri(uri);
    if let Some(cookie) = cookie {
        pedido = pedido.header(header::COOKIE, cookie);
    }
    app.clone()
        .oneshot(pedido.body(Body::empty()).unwrap())
        .await
        .unwrap()
}

/// Confere o cabeçalho de cache de uma resposta de identidade: tem de ser exatamente `no-store`.
fn exige_no_store(resposta: &axum::response::Response, quem: &str) {
    assert_eq!(
        resposta
            .headers()
            .get(header::CACHE_CONTROL)
            .map(|valor| valor.to_str().unwrap()),
        Some("no-store"),
        "{quem} (status {}) sem no-store",
        resposta.status()
    );
}

/// Token CSRF de uma sessão já existente (visita JSON com o cookie dela), com no-store conferido.
async fn token_da_sessao(app: &Router, cookie: &str) -> String {
    let resposta = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/entrar")
                .header(header::ACCEPT, "application/json")
                .header(header::COOKIE, cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::OK);
    exige_no_store(&resposta, "GET /entrar JSON");
    let corpo = to_bytes(resposta.into_body(), 4096).await.unwrap();
    let json: serde_json::Value = serde_json::from_slice(&corpo).unwrap();
    json["csrf_token"].as_str().unwrap().to_owned()
}

#[tokio::test]
async fn paginas_de_identidade_saem_com_no_store_no_build() {
    let (porta, _recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, base, nome) =
        app_com_envio(config_para(porta), Some(build_com_cascas())).await;

    // Sem sessão: raiz (redirecionamento), casca de login, de senha (com barra e com index.html) e painel.
    for uri in [
        "/",
        "/entrar",
        "/esqueci-senha",
        "/esqueci-senha/",
        "/redefinir-senha",
        "/redefinir-senha/index.html",
        "/painel",
    ] {
        let resposta = get(&app, uri, None).await;
        exige_no_store(&resposta, uri);
    }

    // Caso negativo: o `/index.html` da raiz é o arquivo do build, não a página de identidade (cache privado, como antes).
    let arquivo_raiz = get(&app, "/index.html", None).await;
    assert_eq!(
        arquivo_raiz
            .headers()
            .get(header::CACHE_CONTROL)
            .map(|valor| valor.to_str().unwrap()),
        Some("private, no-cache"),
        "/index.html não é página de identidade"
    );

    // Login com sucesso: 303, sessão nova (o id muda no login) e no-store.
    let (cookie_antes, token) = sessao_e_token(&app, "/entrar").await;
    let corpo = common::corpo_login(common::SENHA_SINTETICA, "%2Fpainel");
    let login = app
        .clone()
        .oneshot(formulario("/entrar", &cookie_antes, &token, &corpo))
        .await
        .unwrap();
    assert_eq!(login.status(), StatusCode::SEE_OTHER);
    exige_no_store(&login, "POST /entrar");
    let cookie_depois = common::cookie_da(login.headers());
    assert_ne!(cookie_antes, cookie_depois, "sessão não trocada no login");

    // Com sessão: início (casca do build), painel e sair com sucesso.
    let inicio = get(&app, "/", Some(&cookie_depois)).await;
    assert_eq!(inicio.status(), StatusCode::OK);
    exige_no_store(&inicio, "/ com sessão");
    let painel = get(&app, "/painel", Some(&cookie_depois)).await;
    assert_eq!(painel.status(), StatusCode::OK);
    exige_no_store(&painel, "/painel com sessão");
    let token_sair = token_da_sessao(&app, &cookie_depois).await;
    let sair = app
        .clone()
        .oneshot(formulario("/sair", &cookie_depois, &token_sair, ""))
        .await
        .unwrap();
    assert_eq!(sair.status(), StatusCode::SEE_OTHER);
    exige_no_store(&sair, "POST /sair");

    common::limpar(&base, &nome).await;
    superusuario.close().await;
}

#[tokio::test]
async fn pedido_e_confirmacao_de_senha_saem_com_no_store() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, base, nome) = app_com_envio(config_para(porta), None).await;

    // POST /esqueci-senha com sucesso: 200 e no-store.
    let (cookie, token) = sessao_e_token(&app, "/esqueci-senha").await;
    let corpo = format!("cpf={}", common::CPF_SINTETICO);
    let pedido = app
        .clone()
        .oneshot(formulario("/esqueci-senha", &cookie, &token, &corpo))
        .await
        .unwrap();
    assert_eq!(pedido.status(), StatusCode::OK);
    exige_no_store(&pedido, "POST /esqueci-senha");
    let mensagens = esperar_mensagens(&recebidas, 1).await;
    assert_eq!(mensagens.len(), 1, "um e-mail de redefinição");
    let segredo = segredo_do_link(&mensagens[0]);

    // POST /redefinir-senha/confirmar com sucesso: 204 e no-store.
    let (cookie_r, token_r) = sessao_e_token(&app, "/redefinir-senha").await;
    let corpo = format!("segredo={segredo}&senha_nova=senha-nova-muito-segura-2026");
    let confirmacao = app
        .clone()
        .oneshot(formulario(
            "/redefinir-senha/confirmar",
            &cookie_r,
            &token_r,
            &corpo,
        ))
        .await
        .unwrap();
    assert_eq!(confirmacao.status(), StatusCode::NO_CONTENT);
    exige_no_store(&confirmacao, "POST /redefinir-senha/confirmar");

    common::limpar(&base, &nome).await;
    superusuario.close().await;
}

#[tokio::test]
async fn rota_fora_da_identidade_nao_recebe_no_store() {
    let (porta, _recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, base, nome) = app_com_envio(config_para(porta), None).await;
    let resposta = get(&app, "/saude", None).await;
    assert_eq!(resposta.status(), StatusCode::OK);
    assert!(
        resposta.headers().get(header::CACHE_CONTROL).is_none(),
        "/saude não deve levar cache de identidade"
    );
    common::limpar(&base, &nome).await;
    superusuario.close().await;
}
