mod common;

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
    response::{IntoResponse, Redirect},
};
use std::sync::Arc;
use time::{Duration, OffsetDateTime};
use tower::ServiceExt;
use tower_sessions::{Expiry, Session};
use tower_sessions_sqlx_store::PostgresStore;
use web::roteador;

fn app_de(pool: &sqlx::PgPool) -> Router {
    roteador(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        false,
    )
}

#[tokio::test]
async fn pagina_autenticada_sem_sessao_e_negada() {
    let (pool, base, nome) = common::banco_isolado().await;
    let app = app_de(&pool);
    let resposta = app
        .oneshot(
            Request::builder()
                .uri("/painel")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::SEE_OTHER);
    assert_eq!(
        resposta.headers()[header::LOCATION],
        "/entrar?aviso=sessao_expirada&proximo=/painel"
    );
    let corpo = to_bytes(resposta.into_body(), 1024).await.unwrap();
    assert_ne!(corpo.as_ref(), b"painel");
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn post_sair_sem_csrf_e_negado_e_nao_encerra_sessao() {
    let (pool, base, nome) = common::banco_isolado().await;
    let app = app_de(&pool);
    let (cookie_inicial, token) = common::obter_sessao_inicial(&app).await;
    let login = common::enviar_login(&app, &cookie_inicial, &token, "%2Fpainel").await;
    assert_eq!(login.status(), StatusCode::SEE_OTHER);
    let cookie = common::cookie_da(login.headers());
    assert_eq!(common::status_painel(&app, &cookie).await, StatusCode::OK);

    for resposta in [
        common::enviar_sair(&app, &cookie, None).await,
        common::enviar_sair(&app, &cookie, Some("token-incorreto")).await,
        app.clone()
            .oneshot(common::pedido_sair(&cookie, Some(&token), None))
            .await
            .unwrap(),
    ] {
        assert_eq!(resposta.status(), StatusCode::FORBIDDEN);
    }
    assert_eq!(common::status_painel(&app, &cookie).await, StatusCode::OK);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn sessao_expirada_volta_ao_login_sem_painel() {
    let (pool, base, nome) = common::banco_isolado().await;
    let app = app_de(&pool);

    let cookie_ociosa = sessao_sintetica(&pool, OffsetDateTime::now_utc()).await;
    let id = cookie_ociosa
        .strip_prefix("phati_sessao=")
        .unwrap()
        .to_owned();
    sqlx::query(
        "UPDATE tower_sessions.session SET expiry_date = now() - interval '1 minute' WHERE id = $1",
    )
    .bind(&id)
    .execute(&pool)
    .await
    .unwrap();
    let resposta = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/painel")
                .header(header::COOKIE, &cookie_ociosa)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::SEE_OTHER);
    assert_eq!(
        resposta.headers()[header::LOCATION],
        "/entrar?aviso=sessao_expirada&proximo=/painel"
    );

    let cookie_teto = sessao_sintetica(
        &pool,
        OffsetDateTime::now_utc() - Duration::hours(12) - Duration::seconds(1),
    )
    .await;
    assert_eq!(
        common::status_painel(&app, &cookie_teto).await,
        StatusCode::SEE_OTHER
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn conta_bloqueada_nao_autentica_nem_abre_sessao() {
    let (pool, base, nome) = common::banco_isolado().await;
    let app = app_de(&pool);
    sqlx::query(
        "UPDATE app.pessoa SET falhas_login = 5, bloqueado_ate = now() + interval '5 minutes' WHERE id = 7",
    )
    .execute(&pool)
    .await
    .unwrap();
    let (cookie, token) = common::obter_sessao_inicial(&app).await;
    let login = common::enviar_login(&app, &cookie, &token, "%2Fpainel").await;
    assert_eq!(login.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(
        common::status_painel(&app, &cookie).await,
        StatusCode::SEE_OTHER
    );
    if login.headers().contains_key(header::SET_COOKIE) {
        let cookie_do_login = common::cookie_da(login.headers());
        let resposta = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/painel")
                    .header(header::COOKIE, &cookie_do_login)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resposta.status(), StatusCode::SEE_OTHER);
        assert!(
            resposta.headers()[header::LOCATION]
                .to_str()
                .unwrap()
                .starts_with("/entrar"),
            "cookie do login recusado deveria redirecionar ao login: {:?}",
            resposta.headers()[header::LOCATION]
        );
    }
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn url_direta_com_cookie_forjado_ou_metodo_errado_e_negada() {
    let (pool, base, nome) = common::banco_isolado().await;
    let app = app_de(&pool);
    let forjado = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/painel")
                .header(header::COOKIE, "phati_sessao=forjada")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(forjado.status(), StatusCode::SEE_OTHER);
    assert_eq!(
        forjado.headers()[header::LOCATION],
        Redirect::to("/entrar?aviso=sessao_expirada&proximo=/painel")
            .into_response()
            .headers()[header::LOCATION]
    );

    let (cookie_inicial, token) = common::obter_sessao_inicial(&app).await;
    let login = common::enviar_login(&app, &cookie_inicial, &token, "%2Fpainel").await;
    let cookie = common::cookie_da(login.headers());
    let get_sair = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/sair")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(get_sair.status(), StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(common::status_painel(&app, &cookie).await, StatusCode::OK);

    let post_painel = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/painel")
                .header(header::CONTENT_LENGTH, "0")
                .header(header::ORIGIN, "https://exemplo.test")
                .header("x-csrf-token", &token)
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(post_painel.status(), StatusCode::METHOD_NOT_ALLOWED);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn contexto_de_acesso_ausente_no_banco_devolve_zero_linhas() {
    let (pool, base, nome) = common::banco_isolado().await;
    sqlx::query("INSERT INTO app.empresa (id, nome) VALUES (100, 'Empresa Sintetica')")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO app.fazenda (id, empresa_id, nome) VALUES (200, 100, 'Fazenda Sintetica')",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app.camada (id, empresa_id, fazenda_id, nome) VALUES (300, 100, 200, 'Camada Sintetica')",
    )
    .execute(&pool)
    .await
    .unwrap();
    let consultas = [
        ("empresa", "SELECT count(*) FROM app.empresa"),
        ("fazenda", "SELECT count(*) FROM app.fazenda"),
        ("camada", "SELECT count(*) FROM app.camada"),
    ];
    for (tabela, sql) in consultas {
        let dono: i64 = sqlx::query_scalar(sql).fetch_one(&pool).await.unwrap();
        assert!(dono > 0, "controle positivo: dono vê linhas em {tabela}");
    }

    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    for (tabela, sql) in consultas {
        let total: i64 = sqlx::query_scalar(sql).fetch_one(&mut *tx).await.unwrap();
        assert_eq!(total, 0, "papel app sem contexto viu {tabela}");
    }
    let valido: bool = sqlx::query_scalar("SELECT app.contexto_valido()")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert!(!valido);
    let permitido = banco::pode_na_transacao(&mut tx, 7, 100, 200, true)
        .await
        .unwrap();
    assert!(!permitido);
    tx.rollback().await.unwrap();
    common::limpar(&base, &nome).await;
    pool.close().await;
}

async fn sessao_sintetica(pool: &sqlx::PgPool, entrada_em: OffsetDateTime) -> String {
    let store = Arc::new(PostgresStore::new(pool.clone()));
    let session = Session::new(
        None,
        store,
        Some(Expiry::OnInactivity(Duration::minutes(30))),
    );
    session.insert("pessoa_id", 7_i64).await.unwrap();
    session.insert("entrada_em", entrada_em).await.unwrap();
    session.save().await.unwrap();
    format!("phati_sessao={}", session.id().unwrap())
}
