mod common;

use axum::{
    Router,
    body::to_bytes,
    http::{Request, StatusCode, header},
};
use std::sync::Arc;
use time::{Duration, OffsetDateTime};
use tower::ServiceExt;
use tower_sessions::{Expiry, Session};
use tower_sessions_sqlx_store::PostgresStore;
use web::roteador;

async fn app() -> (Router, sqlx::PgPool, String, String) {
    let (pool, base, nome) = common::banco_isolado().await;
    let app = roteador(pool.clone(), "https://exemplo.test", true);
    (app, pool, base, nome)
}

#[tokio::test]
async fn pagina_protegida_sem_sessao_redireciona_e_resposta_tem_cabecalhos() {
    let (app, pool, base, nome) = app().await;
    let resposta = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/painel?aba=mapa")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::SEE_OTHER);
    assert_eq!(
        resposta.headers()[header::LOCATION],
        "/entrar?aviso=sessao_expirada&proximo=/painel?aba=mapa"
    );
    assert_eq!(resposta.headers()["x-frame-options"], "DENY");
    assert_eq!(resposta.headers()["referrer-policy"], "same-origin");
    assert_eq!(resposta.headers()["x-content-type-options"], "nosniff");
    assert!(
        resposta.headers()["content-security-policy"]
            .to_str()
            .unwrap()
            .contains("nonce-")
    );
    let expirou = app
        .oneshot(
            Request::builder()
                .uri("/entrar?aviso=sessao_expirada&proximo=/painel?aba=mapa")
                .header("x-forwarded-proto", "https")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert!(expirou.headers().contains_key("strict-transport-security"));
    let corpo = to_bytes(expirou.into_body(), 128 * 1024).await.unwrap();
    assert!(
        std::str::from_utf8(&corpo)
            .unwrap()
            .contains("Sua sessão expirou.")
    );
    let texto = std::str::from_utf8(&corpo).unwrap();
    assert!(texto.contains("<style nonce=\""));
    assert!(texto.contains("name=destino value=\"/painel?aba=mapa\""));
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn mutacao_sem_origin_e_com_origin_de_outra_origem_e_negada() {
    let (app, pool, base, nome) = app().await;
    for origem in [None, Some("https://atacante.test")] {
        let mut builder = Request::builder().method("POST").uri("/sair");
        builder = builder.header(header::CONTENT_LENGTH, "0");
        if let Some(origem) = origem {
            builder = builder.header(header::ORIGIN, origem);
        }
        let resposta = app
            .clone()
            .oneshot(builder.body(axum::body::Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(resposta.status(), StatusCode::FORBIDDEN);
    }
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn limite_e_redirecionamento_recusam_entrada_hostil() {
    let (app, pool, base, nome) = app().await;
    let sem_tamanho = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/entrar")
                .header(header::ORIGIN, "https://exemplo.test")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(sem_tamanho.status(), StatusCode::LENGTH_REQUIRED);

    let gigante = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/entrar")
                .header(header::ORIGIN, "https://exemplo.test")
                .header(header::CONTENT_LENGTH, "65537")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(gigante.status(), StatusCode::PAYLOAD_TOO_LARGE);

    let resposta = app
        .oneshot(
            Request::builder()
                .uri("/entrar")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let corpo = to_bytes(resposta.into_body(), 128 * 1024).await.unwrap();
    let texto = String::from_utf8(corpo.to_vec()).unwrap();
    assert!(texto.contains("name=csrf_token"));
    assert!(!texto.contains("javascript:"));
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn login_cria_sessao_postgres_rotaciona_id_e_sair_exige_csrf() {
    let (app, pool, base, nome) = app().await;
    let (cookie_antigo, token) = obter_sessao_inicial(&app).await;
    let login = enviar_login(&app, &cookie_antigo, &token).await;
    assert_eq!(login.status(), StatusCode::SEE_OTHER);
    assert_eq!(login.headers()[header::LOCATION], "/painel");
    let cookie_novo = cookie_da(login.headers());
    assert_ne!(cookie_novo, cookie_antigo);
    let atributos = login.headers()[header::SET_COOKIE].to_str().unwrap();
    assert!(atributos.contains("HttpOnly"));
    assert!(atributos.contains("Secure"));
    assert!(atributos.contains("SameSite=Lax"));

    let painel = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/painel")
                .header(header::COOKIE, &cookie_novo)
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(painel.status(), StatusCode::OK);

    let sair = enviar_sair(&app, &cookie_novo, &token).await;
    assert_eq!(sair.status(), StatusCode::SEE_OTHER);

    let depois = app
        .oneshot(
            Request::builder()
                .uri("/painel")
                .header(header::COOKIE, &cookie_novo)
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(depois.status(), StatusCode::SEE_OTHER);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn destino_com_caractere_de_controle_cai_no_painel() {
    let (app, pool, base, nome) = app().await;
    let destinos_corpo = [
        "%2F%09%2Fatacante.test",
        "/%09/atacante.test",
        "%2F%0A%2Fatacante.test",
        "%2F%0D%2Fatacante.test",
    ];
    for destino_corpo in destinos_corpo {
        let (cookie, token) = obter_sessao_inicial(&app).await;
        let resposta = enviar_login_com_destino(&app, &cookie, &token, destino_corpo).await;
        assert_eq!(resposta.status(), StatusCode::SEE_OTHER, "{destino_corpo}");
        let local = resposta.headers()[header::LOCATION].to_str().unwrap();
        assert_eq!(local, "/painel", "{destino_corpo}");
        assert!(!local.contains("atacante.test"), "{destino_corpo}");
    }
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn sessao_postgres_expira_depois_de_31_minutos_de_inatividade() {
    let (app, pool, base, nome) = app().await;
    let cookie = sessao_sintetica(&pool, OffsetDateTime::now_utc()).await;
    let id = cookie.strip_prefix("phati_sessao=").unwrap();
    sqlx::query(
        "UPDATE tower_sessions.session SET expiry_date = now() - interval '1 minute' WHERE id = $1",
    )
    .bind(id)
    .execute(&pool)
    .await
    .unwrap();
    let expiracao: bool = sqlx::query_scalar(
        "SELECT expiry_date <= now() - interval '1 minute' FROM tower_sessions.session WHERE id = $1",
    )
    .bind(id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(
        expiracao,
        "a sessão ficou 31 min ociosa no store PostgreSQL"
    );

    let resposta = app
        .oneshot(
            Request::builder()
                .uri("/painel")
                .header(header::COOKIE, cookie)
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::SEE_OTHER);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn sessao_postgres_expira_no_teto_de_12_horas_e_um_segundo() {
    let (app, pool, base, nome) = app().await;
    let cookie = sessao_sintetica(
        &pool,
        OffsetDateTime::now_utc() - Duration::hours(12) - Duration::seconds(1),
    )
    .await;
    let resposta = app
        .oneshot(
            Request::builder()
                .uri("/painel")
                .header(header::COOKIE, cookie)
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::SEE_OTHER);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

async fn sessao_sintetica(pool: &sqlx::PgPool, entrada: OffsetDateTime) -> String {
    let store = Arc::new(PostgresStore::new(pool.clone()));
    let session = Session::new(
        None,
        store,
        Some(Expiry::OnInactivity(Duration::minutes(30))),
    );
    session.insert("pessoa_id", 7_i64).await.unwrap();
    session.insert("entrada_em", entrada).await.unwrap();
    session.save().await.unwrap();
    format!("phati_sessao={}", session.id().unwrap())
}

async fn obter_sessao_inicial(app: &Router) -> (String, String) {
    let entrada = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/entrar")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let cookie = cookie_da(entrada.headers());
    let corpo = to_bytes(entrada.into_body(), 128 * 1024).await.unwrap();
    let token = token_do_html(std::str::from_utf8(&corpo).unwrap());
    (cookie, token)
}

async fn enviar_login(app: &Router, cookie: &str, token: &str) -> axum::response::Response {
    enviar_login_com_destino(app, cookie, token, "%2F%2Fatacante.test").await
}

async fn enviar_login_com_destino(
    app: &Router,
    cookie: &str,
    token: &str,
    destino_corpo: &str,
) -> axum::response::Response {
    let corpo = format!("cpf=52998224725&senha=senha-correta&destino={destino_corpo}");
    app.clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/entrar")
                .header(header::ORIGIN, "https://exemplo.test")
                .header("x-csrf-token", token)
                .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
                .header(header::CONTENT_LENGTH, corpo.len().to_string())
                .header(header::COOKIE, cookie)
                .body(axum::body::Body::from(corpo))
                .unwrap(),
        )
        .await
        .unwrap()
}

async fn enviar_sair(app: &Router, cookie: &str, token: &str) -> axum::response::Response {
    app.clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/sair")
                .header(header::ORIGIN, "https://exemplo.test")
                .header("x-csrf-token", token)
                .header(header::CONTENT_LENGTH, "0")
                .header(header::COOKIE, cookie)
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap()
}

fn cookie_da(headers: &axum::http::HeaderMap) -> String {
    headers[header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned()
}

fn token_do_html(texto: &str) -> String {
    texto
        .split("name=csrf_token value=\"")
        .nth(1)
        .unwrap()
        .split('"')
        .next()
        .unwrap()
        .to_owned()
}
