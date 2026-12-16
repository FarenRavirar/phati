#![allow(dead_code)]

use argon2::{Argon2, PasswordHasher};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use banco::{ChaveCpf, migrar};
use sqlx::AssertSqlSafe;
use std::sync::atomic::{AtomicU64, Ordering};
use tower::ServiceExt;

static SEQUENCIA: AtomicU64 = AtomicU64::new(0);
pub const CHAVE_CPF_TESTE: &str = "Y2hhdmUtZGUtdGVzdGUtY2ktMzItYnl0ZXMtLS0tLS0=";
pub const CPF_SINTETICO: &str = "52998224725";

pub fn chave_teste() -> ChaveCpf {
    ChaveCpf::de_texto(CHAVE_CPF_TESTE).expect("chave de teste canônica")
}

pub async fn banco_isolado() -> (sqlx::PgPool, String, String) {
    let base = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    let nome = format!(
        "phati020_login_{}_{}",
        std::process::id(),
        SEQUENCIA.fetch_add(1, Ordering::Relaxed)
    );
    let admin = banco::conectar(&url_com_banco(&base, "postgres"))
        .await
        .unwrap();
    sqlx::raw_sql(AssertSqlSafe(format!("CREATE DATABASE {nome}")))
        .execute(&admin)
        .await
        .unwrap();
    admin.close().await;
    let url = url_com_banco(&base, &nome);
    let pool = banco::conectar(&url).await.unwrap();
    migrar(&pool).await.unwrap();
    let hash = Argon2::default()
        .hash_password(b"senha-correta")
        .unwrap()
        .to_string();
    let chave = chave_teste();
    let cpf_busca = chave.busca(CPF_SINTETICO);
    let cpf_cifrado = chave.cifrar(CPF_SINTETICO).unwrap();
    sqlx::query(
        "INSERT INTO app.pessoa (id, cpf, cpf_busca, cpf_cifrado, senha_hash)
         VALUES (7, $1, $2, $3, $4)",
    )
    .bind(banco::valor_legado(7))
    .bind(cpf_busca)
    .bind(cpf_cifrado)
    .bind(hash)
    .execute(&pool)
    .await
    .unwrap();
    (pool, base, nome)
}

pub async fn limpar(base: &str, nome: &str) {
    let admin = banco::conectar(&url_com_banco(base, "postgres"))
        .await
        .unwrap();
    sqlx::raw_sql(AssertSqlSafe(format!(
        "DROP DATABASE IF EXISTS {nome} WITH (FORCE)"
    )))
    .execute(&admin)
    .await
    .unwrap();
    admin.close().await;
}

pub async fn abrir_entrar(app: &Router) -> (String, String, String) {
    abrir_entrar_em(app, "/entrar").await
}

pub async fn abrir_entrar_em(app: &Router, uri: &str) -> (String, String, String) {
    let entrada = app
        .clone()
        .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
        .await
        .unwrap();
    let cookie = cookie_da(entrada.headers());
    let corpo = to_bytes(entrada.into_body(), 128 * 1024).await.unwrap();
    let html = String::from_utf8(corpo.to_vec()).unwrap();
    let token = token_do_html(&html);
    (cookie, token, html)
}

pub async fn obter_sessao_inicial(app: &Router) -> (String, String) {
    let (cookie, token, _) = abrir_entrar(app).await;
    (cookie, token)
}

pub fn pedido_login(cookie: &str, token: &str, corpo: &str) -> Request<Body> {
    Request::builder()
        .method("POST")
        .uri("/entrar")
        .header(header::ORIGIN, "https://exemplo.test")
        .header("x-csrf-token", token)
        .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
        .header(header::CONTENT_LENGTH, corpo.len().to_string())
        .header(header::COOKIE, cookie)
        .body(Body::from(corpo.to_owned()))
        .unwrap()
}

pub async fn enviar_login(
    app: &Router,
    cookie: &str,
    token: &str,
    destino_corpo: &str,
) -> axum::response::Response {
    let corpo = format!("cpf=52998224725&senha=senha-correta&destino={destino_corpo}");
    app.clone()
        .oneshot(pedido_login(cookie, token, &corpo))
        .await
        .unwrap()
}

pub fn pedido_sair(cookie: &str, token: Option<&str>, origem: Option<&str>) -> Request<Body> {
    let mut pedido = Request::builder()
        .method("POST")
        .uri("/sair")
        .header(header::CONTENT_LENGTH, "0")
        .header(header::COOKIE, cookie);
    if let Some(origem) = origem {
        pedido = pedido.header(header::ORIGIN, origem);
    }
    if let Some(valor) = token {
        pedido = pedido.header("x-csrf-token", valor);
    }
    pedido.body(Body::empty()).unwrap()
}

pub async fn enviar_sair(
    app: &Router,
    cookie: &str,
    token: Option<&str>,
) -> axum::response::Response {
    app.clone()
        .oneshot(pedido_sair(cookie, token, Some("https://exemplo.test")))
        .await
        .unwrap()
}

pub async fn status_painel(app: &Router, cookie: &str) -> StatusCode {
    app.clone()
        .oneshot(
            Request::builder()
                .uri("/painel")
                .header(header::COOKIE, cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap()
        .status()
}

pub fn cookie_da(headers: &axum::http::HeaderMap) -> String {
    headers[header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned()
}

pub fn token_do_html(texto: &str) -> String {
    texto
        .split("name=csrf_token value=\"")
        .nth(1)
        .unwrap()
        .split('"')
        .next()
        .unwrap()
        .to_owned()
}

fn url_com_banco(url: &str, banco: &str) -> String {
    let (base, query) = url.split_once('?').unwrap_or((url, ""));
    let prefixo = base.rsplit_once('/').map(|(p, _)| p).unwrap();
    if query.is_empty() {
        format!("{prefixo}/{banco}")
    } else {
        format!("{prefixo}/{banco}?{query}")
    }
}
