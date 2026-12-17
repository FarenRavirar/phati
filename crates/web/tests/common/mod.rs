#![allow(dead_code)]

#[path = "../../../banco/tests/common.rs"]
pub mod banco_apoio;

pub use banco_apoio::{chave_teste, url_com_banco};

// Cobertura do subprocesso instrumentado: `env_clear` não pode apagar o perfil do cargo-llvm-cov.
pub fn preservar_perfil_std(comando: &mut std::process::Command) {
    banco_apoio::preservar_perfil_std(comando);
}

use argon2::{Argon2, PasswordHasher};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use banco::migrar;
use std::{
    io::Write,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
};
use tower::ServiceExt;

#[derive(Clone)]
pub struct Coletor(Arc<Mutex<Vec<u8>>>);

impl Coletor {
    pub fn novo() -> Self {
        Self(Arc::new(Mutex::new(Vec::new())))
    }

    pub fn texto(&self) -> String {
        String::from_utf8_lossy(&self.0.lock().unwrap()).into_owned()
    }
}

impl Write for Coletor {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

static SEQUENCIA: AtomicU64 = AtomicU64::new(0);
pub const CPF_SINTETICO: &str = "52998224725";

pub async fn banco_isolado() -> (sqlx::PgPool, String, String) {
    let base = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    let nome = format!(
        "phati020_login_{}_{}",
        std::process::id(),
        SEQUENCIA.fetch_add(1, Ordering::Relaxed)
    );
    banco_apoio::criar_banco(&base, &nome).await;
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
    banco_apoio::limpar_banco(base, nome).await;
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
