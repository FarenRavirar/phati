mod common;

use axum::{
    http::StatusCode,
    http::{Request, header},
};
use std::sync::Arc;
use time::{Duration, OffsetDateTime};
use tower::ServiceExt;
use tower_sessions::{Expiry, Session};
use tower_sessions_sqlx_store::PostgresStore;
use web::roteador;

#[tokio::test]
async fn corpo_acima_do_limite_e_recusado_antes_do_parse() {
    let (pool, base, nome) = common::banco_isolado().await;
    let resposta = roteador(pool.clone(), "https://exemplo.test", false)
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/entrar")
                .header(header::CONTENT_LENGTH, "65537")
                .header(header::ORIGIN, "https://exemplo.test")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::PAYLOAD_TOO_LARGE);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn parametro_busca_valida_limites_e_sessao() {
    let (pool, base, nome) = common::banco_isolado().await;
    let app = roteador(pool.clone(), "https://exemplo.test", false);
    let cookie = sessao_sintetica(&pool).await;

    for (busca, esperado) in [
        ("", StatusCode::OK),
        ("a", StatusCode::OK),
        (
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            StatusCode::OK,
        ),
        (
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            StatusCode::BAD_REQUEST,
        ),
        ("%00", StatusCode::BAD_REQUEST),
    ] {
        let resposta = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/painel?busca={busca}"))
                    .header(header::COOKIE, &cookie)
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resposta.status(), esperado, "busca={busca}");
    }

    let sem_sessao = app
        .oneshot(
            Request::builder()
                .uri("/painel?busca=%00")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(sem_sessao.status(), StatusCode::SEE_OTHER);

    common::limpar(&base, &nome).await;
    pool.close().await;
}

async fn sessao_sintetica(pool: &sqlx::PgPool) -> String {
    let store = Arc::new(PostgresStore::new(pool.clone()));
    let session = Session::new(
        None,
        store,
        Some(Expiry::OnInactivity(Duration::minutes(30))),
    );
    session.insert("pessoa_id", 7_i64).await.unwrap();
    session
        .insert("entrada_em", OffsetDateTime::now_utc())
        .await
        .unwrap();
    session.save().await.unwrap();
    format!("phati_sessao={}", session.id().unwrap())
}
