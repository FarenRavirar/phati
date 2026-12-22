//! Auxiliares dos testes de busca e coordenada (spec 020 T5.5.4). Dado sintético: nada de fazenda real.

use super::Coletor;
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
    response::Response,
};
use serde_json::Value;
use tower::ServiceExt;

/// Pedido GET; com `json`, `Accept: application/json` (para ver 401 em vez de redirecionamento).
pub async fn pedido(app: &Router, uri: &str, cookie: Option<&str>, json: bool) -> Response {
    let mut requisicao = Request::builder().uri(uri);
    if let Some(cookie) = cookie {
        requisicao = requisicao.header(header::COOKIE, cookie);
    }
    if json {
        requisicao = requisicao.header(header::ACCEPT, "application/json");
    }
    app.clone()
        .oneshot(requisicao.body(Body::empty()).unwrap())
        .await
        .unwrap()
}

/// Status e corpo JSON; corpo que não é JSON vira `Value::Null` (os 400/404 de texto caem aqui).
pub async fn busca(app: &Router, cookie: &str, uri: &str) -> (StatusCode, Value) {
    let resposta = pedido(app, uri, Some(cookie), false).await;
    let status = resposta.status();
    let bytes = to_bytes(resposta.into_body(), 4 * 1024 * 1024)
        .await
        .unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

/// Corpo textual de uma resposta (para comparar 404 genérico com o de inexistente).
pub async fn texto(resposta: Response) -> (StatusCode, String) {
    let status = resposta.status();
    let bytes = to_bytes(resposta.into_body(), 4 * 1024 * 1024)
        .await
        .unwrap();
    (status, String::from_utf8_lossy(&bytes).into_owned())
}

/// Insere `quantidade` fazendas "Lote Sintetico NN" na empresa 10 (ids 300 em diante) e dá a pessoa 30
/// concessão de empresa inteira (`fazenda_id` nulo), para que as linhas sejam visíveis a ela.
pub async fn inserir_lote(pool: &sqlx::PgPool, quantidade: i64) {
    sqlx::query(
        "INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id)
         VALUES (90, 30, 10, NULL, NULL, 40)",
    )
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app.fazenda (id, empresa_id, nome)
         SELECT 299 + n, 10, 'Lote Sintetico ' || lpad(n::text, 2, '0') FROM generate_series(1, $1) n",
    )
    .bind(quantidade)
    .execute(pool)
    .await
    .unwrap();
}

/// Coletor de consultas SQL: o sqlx emite um evento `sqlx::query` por consulta. Guarde o retorno enquanto medir.
pub fn coletor_de_consultas() -> (Coletor, tracing::subscriber::DefaultGuard) {
    let coletor = Coletor::novo();
    let escrita = coletor.clone();
    let assinante = tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::new("sqlx::query=debug"))
        .with_writer(move || escrita.clone())
        .with_ansi(false)
        .finish();
    let guarda = tracing::subscriber::set_default(assinante);
    (coletor, guarda)
}

/// Quantas consultas SQL o coletor já viu.
pub fn consultas(coletor: &Coletor) -> usize {
    coletor.texto().matches("sqlx::query").count()
}
