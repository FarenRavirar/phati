//! `Cache-Control: no-store` nas páginas e respostas de identidade (021 R18, T0A.9, T2.5, T4.7), com o build estático
//! (cascas do SvelteKit) e com o envio ligado. Cada rota da lista precisa de caso; tirar uma reprova.

mod common;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use common::smtp::{
    app_com_envio, app_com_envio_e_pool, config_para, esperar_mensagens, formulario,
    segredo_do_link, servidor_smtp, sessao_e_token,
};
use std::path::PathBuf;
use std::time::Duration;
use tower::ServiceExt;

// Build mínimo: cada casca tem a meta CSP que o axum lê. Sem o arquivo, a casca não sai.
const CASCA: &str = "<!doctype html><html><head><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self'\"><title>GeoPortal</title></head><body>CASCA-SPA</body></html>";

/// Cada chamada ganha um diretório próprio (pid e contador): os testes do mesmo processo rodam em paralelo, e um
/// diretório compartilhado deixaria um teste ler a casca truncada que outro está regravando (CodeRabbit, PR 217).
static PROXIMO_BUILD: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

fn build_com_cascas() -> PathBuf {
    let n = PROXIMO_BUILD.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("no-store-{}-{n}", std::process::id()));
    // O `index.html` da raiz tem corpo próprio: igual a uma casca, o `servir` devolve 404 e o caso negativo não provaria nada.
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("index.html"),
        "<!doctype html><html><head><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self'\"><title>Build raiz</title></head><body>BUILD-RAIZ</body></html>",
    )
    .unwrap();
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

/// Pedido de navegador (`Accept: text/html`): é o caso em que o erro sai como página própria e troca a resposta.
async fn get_html(app: &Router, uri: &str, cookie: Option<&str>) -> axum::response::Response {
    let mut pedido = Request::builder()
        .method("GET")
        .uri(uri)
        .header(header::ACCEPT, "text/html");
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

#[test]
fn build_com_cascas_da_um_diretorio_por_chamada() {
    // Regressão: com diretório só por pid, duas chamadas no mesmo processo caíam no mesmo lugar e se regravavam.
    let primeiro = build_com_cascas();
    let segundo = build_com_cascas();
    assert_ne!(
        primeiro, segundo,
        "duas chamadas do build de teste não podem compartilhar o diretório"
    );
    assert!(
        std::fs::read_to_string(primeiro.join("entrar/index.html"))
            .unwrap()
            .contains("CASCA-SPA")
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

/// Sem sessão: status e corpo esperados de cada rota. Casca (200) traz o HTML do build; redirecionamento e 404 não trazem.
async fn conferir_rotas_sem_sessao(app: &Router) {
    let casos = [
        ("/", StatusCode::SEE_OTHER, false),
        ("/entrar", StatusCode::OK, true),
        ("/esqueci-senha", StatusCode::OK, true),
        ("/esqueci-senha/", StatusCode::NOT_FOUND, false),
        ("/redefinir-senha", StatusCode::OK, true),
        ("/redefinir-senha/index.html", StatusCode::NOT_FOUND, false),
        ("/painel", StatusCode::SEE_OTHER, false),
    ];
    for (uri, status, com_casca) in casos {
        let resposta = get(app, uri, None).await;
        assert_eq!(resposta.status(), status, "{uri}: status");
        exige_no_store(&resposta, uri);
        let corpo = to_bytes(resposta.into_body(), 65_536).await.unwrap();
        let texto = String::from_utf8_lossy(&corpo);
        assert_eq!(
            texto.contains("CASCA-SPA"),
            com_casca,
            "{uri}: corpo da casca do build"
        );
    }
}

#[tokio::test]
async fn paginas_de_identidade_saem_com_no_store_no_build() {
    let (porta, _recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, base, nome) =
        app_com_envio(config_para(porta), Some(build_com_cascas())).await;

    conferir_rotas_sem_sessao(&app).await;

    // Caminho percent-encoded é a mesma página (o ServeDir decodifica `/%65ntrar` como `/entrar`, que vira redirecionamento
    // de pasta para `/entrar/`, medido com 307): a resposta também sai com no-store.
    let codificado = get(&app, "/%65ntrar", None).await;
    assert_eq!(
        codificado.status(),
        StatusCode::TEMPORARY_REDIRECT,
        "/%65ntrar: status"
    );
    exige_no_store(&codificado, "/%65ntrar");

    // Caso negativo: o `/index.html` da raiz é o arquivo do build, não a página de identidade (cache privado, como antes).
    let arquivo_raiz = get(&app, "/index.html", None).await;
    assert_eq!(arquivo_raiz.status(), StatusCode::OK, "/index.html: status");
    assert_eq!(
        arquivo_raiz
            .headers()
            .get(header::CACHE_CONTROL)
            .map(|valor| valor.to_str().unwrap()),
        Some("private, no-cache"),
        "/index.html não é página de identidade"
    );
    let corpo_raiz = to_bytes(arquivo_raiz.into_body(), 65_536).await.unwrap();
    assert!(
        String::from_utf8_lossy(&corpo_raiz).contains("BUILD-RAIZ"),
        "/index.html tem de devolver o arquivo do build"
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

/// 404 de rota de identidade vira página própria para o navegador (`Accept: text/html`): a troca não pode perder o no-store.
#[tokio::test]
async fn pagina_de_erro_de_identidade_mantem_no_store() {
    let (porta, _recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, base, nome) =
        app_com_envio(config_para(porta), Some(build_com_cascas())).await;

    for uri in [
        "/esqueci-senha/",
        "/redefinir-senha/index.html",
        "/%65sq%75eci-senha/",
    ] {
        let resposta = get_html(&app, uri, None).await;
        assert_eq!(resposta.status(), StatusCode::NOT_FOUND, "{uri}: status");
        exige_no_store(&resposta, uri);
        let corpo = to_bytes(resposta.into_body(), 65_536).await.unwrap();
        assert!(
            !String::from_utf8_lossy(&corpo).contains("CASCA-SPA"),
            "{uri}: a casca não pode sair no 404"
        );
    }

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

/// Casca de erro 4xx de rota de identidade (`Accept: text/html`, status de cliente que não é 404): a casca do build sai
/// com o status do erro e com `no-store`. GET /sair é só POST, então a resposta é 405.
#[tokio::test]
async fn casca_de_erro_4xx_de_identidade_sai_com_no_store() {
    let (porta, _recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, base, nome) =
        app_com_envio(config_para(porta), Some(build_com_cascas())).await;

    let resposta = get_html(&app, "/sair", None).await;
    assert_eq!(
        resposta.status(),
        StatusCode::METHOD_NOT_ALLOWED,
        "/sair: status"
    );
    exige_no_store(&resposta, "GET /sair html");
    let corpo = to_bytes(resposta.into_body(), 65_536).await.unwrap();
    assert!(
        String::from_utf8_lossy(&corpo).contains("CASCA-SPA"),
        "o 405 de identidade sai na casca do build"
    );

    common::limpar(&base, &nome).await;
    superusuario.close().await;
}

/// Erro do servidor em rota de identidade (`Accept: text/html`): o banco do app está fechado, então `/painel` falha com
/// 5xx. A página de erro troca a resposta e mantém `no-store`.
#[tokio::test]
async fn erro_do_servidor_em_identidade_sai_com_no_store() {
    let (porta, _recebidas) = servidor_smtp(Duration::ZERO);
    let (app, pool_app, superusuario, base, nome) =
        app_com_envio_e_pool(config_para(porta), Some(build_com_cascas())).await;
    // Login antes de fechar o banco: a sessão precisa existir para o /painel consultar o banco.
    let (cookie_antes, token) = sessao_e_token(&app, "/entrar").await;
    let corpo = common::corpo_login(common::SENHA_SINTETICA, "%2Fpainel");
    let login = app
        .clone()
        .oneshot(formulario("/entrar", &cookie_antes, &token, &corpo))
        .await
        .unwrap();
    assert_eq!(
        login.status(),
        StatusCode::SEE_OTHER,
        "login antes do banco fechado"
    );
    let cookie = common::cookie_da(login.headers());
    pool_app.close().await;

    let resposta = get_html(&app, "/painel", Some(&cookie)).await;
    assert!(
        resposta.status().is_server_error(),
        "/painel com banco fechado tem de dar 5xx, deu {}",
        resposta.status()
    );
    exige_no_store(&resposta, "/painel 5xx html");
    let corpo = to_bytes(resposta.into_body(), 65_536).await.unwrap();
    assert!(
        !String::from_utf8_lossy(&corpo).contains("CASCA-SPA"),
        "o erro do servidor não pode sair na casca"
    );

    common::limpar(&base, &nome).await;
    superusuario.close().await;
}

/// POST de identidade sem Content-Length: a CSRF responde 411 sem cabeçalho de cache, e só a camada mais externa põe
/// `no-store`. Tirar essa camada faz este caso falhar.
#[tokio::test]
async fn post_entrar_sem_content_length_sai_411_com_no_store() {
    let (porta, _recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, base, nome) = app_com_envio(config_para(porta), None).await;

    let resposta = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/entrar")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        resposta.status(),
        StatusCode::LENGTH_REQUIRED,
        "POST /entrar sem Content-Length: status"
    );
    exige_no_store(&resposta, "POST /entrar sem Content-Length");

    common::limpar(&base, &nome).await;
    superusuario.close().await;
}

/// Caminhos equivalentes a uma rota de identidade (barras repetidas, segmento `.`, percent-encoding) saem com `no-store`.
#[tokio::test]
async fn caminhos_equivalentes_de_identidade_saem_com_no_store() {
    let (porta, _recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, base, nome) =
        app_com_envio(config_para(porta), Some(build_com_cascas())).await;

    for uri in ["//entrar/", "/./entrar/", "/%2F%2Fentrar"] {
        let resposta = get(&app, uri, None).await;
        exige_no_store(&resposta, uri);
    }

    common::limpar(&base, &nome).await;
    superusuario.close().await;
}
