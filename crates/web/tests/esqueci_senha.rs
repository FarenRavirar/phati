//! Esqueci a senha e o `/` de início (T6.1, paridade P1). Sem `PHATI_EMAIL_*` completo o canal está desligado e todo
//! POST bem formado responde 503 `indisponivel`, igual para CPF existente, inexistente e malformado (sem oráculo). Com o
//! canal ligado, o envio e a confirmação ficam em `redefinicao_envio.rs`. Os casos aqui cobrem CSRF, Origin, tamanho,
//! casca do build e a checagem de sessão do `/`.

mod common;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use tower::ServiceExt;
use web::contrato::TokenCsrf;
use web::{ConfiguracaoCspMapa, roteador_com_envio};

const ORIGEM: &str = "https://exemplo.test";
const CASCA_ESQUECI: &str = "<!doctype html><meta http-equiv=\"content-security-policy\" content=\"default-src 'self'; script-src 'self' 'sha256-esqueci'\"><title>Esqueci casca</title>";
const CASCA_INICIO: &str = "<!doctype html><meta http-equiv=\"content-security-policy\" content=\"default-src 'self'; script-src 'self' 'sha256-inicio'\"><title>Início casca</title>";

fn build_com(dir: &std::path::Path, arquivos: &[(&str, &str)]) {
    for (caminho, conteudo) in arquivos {
        let alvo = dir.join(caminho);
        std::fs::create_dir_all(alvo.parent().unwrap()).unwrap();
        std::fs::write(alvo, conteudo).unwrap();
    }
}

fn dir_de_teste(nome: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("phati-{nome}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

async fn app(pool: &sqlx::PgPool, build: Option<std::path::PathBuf>) -> Router {
    let segredo = common::banco_apoio::segredo(pool).await;
    // Canal de e-mail passado como `None` (desligado): não lê `PHATI_EMAIL_*` do ambiente, senão o 503 do teste some.
    roteador_com_envio(
        pool.clone(),
        common::chave_teste(),
        ORIGEM,
        false,
        segredo,
        None,
        4,
        build,
        ConfiguracaoCspMapa::do_ambiente(),
        None,
    )
}

fn get(uri: &str, cookie: Option<&str>, json: bool) -> Request<Body> {
    let mut pedido = Request::builder().method("GET").uri(uri);
    if let Some(cookie) = cookie {
        pedido = pedido.header(header::COOKIE, cookie);
    }
    if json {
        pedido = pedido.header(header::ACCEPT, "application/json");
    }
    pedido.body(Body::empty()).unwrap()
}

/// POST de esqueci a senha com os cabeçalhos que o `proteger_mutacao` confere. `None` omite o cabeçalho.
fn post(
    cookie: Option<&str>,
    token: Option<&str>,
    origem: Option<&str>,
    corpo: &str,
) -> Request<Body> {
    let mut pedido = Request::builder()
        .method("POST")
        .uri("/esqueci-senha")
        .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
        .header(header::CONTENT_LENGTH, corpo.len().to_string());
    if let Some(cookie) = cookie {
        pedido = pedido.header(header::COOKIE, cookie);
    }
    if let Some(token) = token {
        pedido = pedido.header("x-csrf-token", token);
    }
    if let Some(origem) = origem {
        pedido = pedido.header(header::ORIGIN, origem);
    }
    pedido.body(Body::from(corpo.to_owned())).unwrap()
}

async fn status_e_corpo(resposta: axum::response::Response) -> (StatusCode, String) {
    let status = resposta.status();
    let bytes = to_bytes(resposta.into_body(), 64 * 1024).await.unwrap();
    (status, String::from_utf8_lossy(&bytes).into_owned())
}

/// Sessão e token CSRF de uma visita ao `GET /esqueci-senha` com `Accept: application/json`.
async fn sessao_e_token(app: &Router) -> (String, String) {
    let resposta = app
        .clone()
        .oneshot(get("/esqueci-senha", None, true))
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::OK);
    let cookie = common::cookie_da(resposta.headers());
    let corpo = to_bytes(resposta.into_body(), 4096).await.unwrap();
    let token: TokenCsrf = serde_json::from_slice(&corpo).expect("corpo é TokenCsrf");
    (cookie, token.csrf_token)
}

#[tokio::test]
async fn get_esqueci_json_devolve_token_e_post_com_token_chega_ao_envio_indisponivel() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = app(&pool, None).await;
    let (cookie, token) = sessao_e_token(&app).await;

    let (status, corpo) = status_e_corpo(
        app.oneshot(post(
            Some(&cookie),
            Some(&token),
            Some(ORIGEM),
            "cpf=52998224725",
        ))
        .await
        .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(corpo, r#"{"erro":"indisponivel"}"#);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn cpf_existente_inexistente_e_malformado_recebem_a_mesma_resposta() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = app(&pool, None).await;
    let mut respostas = Vec::new();
    for corpo in [
        "cpf=52998224725",
        "cpf=11111111111",
        "cpf=abc-nao-e-cpf",
        "cpf=",
    ] {
        let (cookie, token) = sessao_e_token(&app).await;
        respostas.push(
            status_e_corpo(
                app.clone()
                    .oneshot(post(Some(&cookie), Some(&token), Some(ORIGEM), corpo))
                    .await
                    .unwrap(),
            )
            .await,
        );
    }
    assert!(
        respostas.windows(2).all(|par| par[0] == par[1]),
        "respostas diferentes: {respostas:?}"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn post_sem_token_csrf_e_negado() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = app(&pool, None).await;
    let (cookie, _token) = sessao_e_token(&app).await;
    let resposta = app
        .oneshot(post(Some(&cookie), None, Some(ORIGEM), "cpf=52998224725"))
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::FORBIDDEN);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn post_com_token_inventado_e_negado() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = app(&pool, None).await;
    let (cookie, _token) = sessao_e_token(&app).await;
    let resposta = app
        .oneshot(post(
            Some(&cookie),
            Some("token-inventado"),
            Some(ORIGEM),
            "cpf=52998224725",
        ))
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::FORBIDDEN);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn post_de_outra_origem_e_negado_mesmo_com_token() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = app(&pool, None).await;
    let (cookie, token) = sessao_e_token(&app).await;
    let resposta = app
        .oneshot(post(
            Some(&cookie),
            Some(&token),
            Some("https://atacante.test"),
            "cpf=52998224725",
        ))
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::FORBIDDEN);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn post_sem_origin_e_negado() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = app(&pool, None).await;
    let (cookie, token) = sessao_e_token(&app).await;
    let resposta = app
        .oneshot(post(Some(&cookie), Some(&token), None, "cpf=52998224725"))
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::FORBIDDEN);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn post_sem_content_length_pede_411() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = app(&pool, None).await;
    let (cookie, token) = sessao_e_token(&app).await;
    let pedido = Request::builder()
        .method("POST")
        .uri("/esqueci-senha")
        .header(header::COOKIE, cookie)
        .header("x-csrf-token", token)
        .header(header::ORIGIN, ORIGEM)
        .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
        .body(Body::from("cpf=52998224725"))
        .unwrap();
    let resposta = app.oneshot(pedido).await.unwrap();
    assert_eq!(resposta.status(), StatusCode::LENGTH_REQUIRED);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn post_sem_campo_cpf_ou_cpf_acima_do_teto_e_recusado() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = app(&pool, None).await;
    let (cookie, token) = sessao_e_token(&app).await;
    let sem_campo = app
        .clone()
        .oneshot(post(Some(&cookie), Some(&token), Some(ORIGEM), "outro=1"))
        .await
        .unwrap();
    assert_eq!(sem_campo.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let grande = format!("cpf={}", "9".repeat(33));
    let acima = app
        .oneshot(post(Some(&cookie), Some(&token), Some(ORIGEM), &grande))
        .await
        .unwrap();
    assert_eq!(acima.status(), StatusCode::BAD_REQUEST);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn get_esqueci_sem_json_entrega_a_casca_do_build() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let dir = dir_de_teste("esqueci-casca");
    build_com(&dir, &[("esqueci-senha/index.html", CASCA_ESQUECI)]);
    let app = app(&pool, Some(dir.clone())).await;
    let resposta = app
        .clone()
        .oneshot(get("/esqueci-senha", None, false))
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::OK);
    let csp = resposta.headers()["content-security-policy"]
        .to_str()
        .unwrap()
        .to_owned();
    assert!(csp.contains("'sha256-esqueci'"), "CSP: {csp}");
    let (status, corpo) = status_e_corpo(resposta).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(corpo, CASCA_ESQUECI);
    // Tela pública (sem dado nem sessão): o caminho com barra, que o SvelteKit usa ao navegar, também entrega a casca.
    let com_barra = app
        .oneshot(get("/esqueci-senha/", None, false))
        .await
        .unwrap();
    assert_eq!(com_barra.status(), StatusCode::OK);
    std::fs::remove_dir_all(dir).unwrap();
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn raiz_sem_sessao_vai_ao_login_e_com_sessao_entrega_o_inicio() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let dir = dir_de_teste("inicio-casca");
    build_com(&dir, &[("inicio/index.html", CASCA_INICIO)]);
    let app = app(&pool, Some(dir.clone())).await;

    let sem = app.clone().oneshot(get("/", None, false)).await.unwrap();
    assert_eq!(sem.status(), StatusCode::SEE_OTHER);
    assert_eq!(sem.headers()[header::LOCATION], "/entrar?proximo=/");

    let cookie = common::sessao_para(&pool, 30).await;
    let com = app
        .clone()
        .oneshot(get("/", Some(&cookie), false))
        .await
        .unwrap();
    assert_eq!(com.status(), StatusCode::OK);
    let (_, corpo) = status_e_corpo(com).await;
    assert_eq!(corpo, CASCA_INICIO);

    // O início só sai pelo `/`: o caminho direto dá 404 mesmo com sessão.
    let direto = app
        .oneshot(get("/inicio/index.html", Some(&cookie), false))
        .await
        .unwrap();
    assert_eq!(direto.status(), StatusCode::NOT_FOUND);
    std::fs::remove_dir_all(dir).unwrap();
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn raiz_com_sessao_sem_build_responde_indisponivel() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = app(&pool, None).await;
    let cookie = common::sessao_para(&pool, 30).await;
    let resposta = app.oneshot(get("/", Some(&cookie), false)).await.unwrap();
    assert_eq!(resposta.status(), StatusCode::SERVICE_UNAVAILABLE);
    common::limpar(&base, &nome).await;
    pool.close().await;
}
