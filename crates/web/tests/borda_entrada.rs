mod common;

use axum::{
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use std::sync::Arc;
use time::{Duration, OffsetDateTime};
use tower::ServiceExt;
use tower_sessions::{Expiry, Session};
use tower_sessions_sqlx_store::PostgresStore;
use web::{id_url_valido, roteador};

const TETO: usize = 64 * 1024;

#[tokio::test]
async fn corpo_acima_do_limite_e_recusado_antes_do_parse() {
    let (pool, base, nome) = common::banco_isolado().await;
    let resposta = roteador(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        false,
    )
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
async fn corpo_no_teto_e_aceito_e_um_byte_acima_e_recusado() {
    let (pool, base, nome) = common::banco_isolado().await;
    let app = roteador(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        false,
    );
    let (cookie, token) = common::obter_sessao_inicial(&app).await;
    let prefixo = "cpf=1&senha=x&pad=";
    let no_teto = format!("{prefixo}{}", "a".repeat(TETO - prefixo.len()));
    assert_eq!(no_teto.len(), TETO);

    let resposta = app
        .clone()
        .oneshot(pedido_form(&cookie, &token, &no_teto))
        .await
        .unwrap();
    assert_eq!(
        resposta.status(),
        StatusCode::UNAUTHORIZED,
        "corpo no teto deveria chegar ao handler, não ser recusado pelo limite"
    );

    let acima = format!("{no_teto}a");
    let resposta = app
        .clone()
        .oneshot(pedido_form(&cookie, &token, &acima))
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::PAYLOAD_TOO_LARGE);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn sem_content_length_e_content_length_invalido_sao_recusados() {
    let (pool, base, nome) = common::banco_isolado().await;
    let app = roteador(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        false,
    );
    let sem = app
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
    assert_eq!(sem.status(), StatusCode::LENGTH_REQUIRED);
    for invalido in ["nao-e-numero", "-1", "1.5", ""] {
        let resposta = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/entrar")
                    .header(header::CONTENT_LENGTH, invalido)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            resposta.status(),
            StatusCode::BAD_REQUEST,
            "Content-Length inválido {invalido:?}"
        );
    }
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn autorizado_e_sem_permissao_recebem_mesma_resposta_de_corpo() {
    let (pool, base, nome) = common::banco_isolado().await;
    let app = roteador(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        false,
    );
    let (cookie_inicial, token) = common::obter_sessao_inicial(&app).await;
    let login = common::enviar_login(&app, &cookie_inicial, &token, "%2Fpainel").await;
    assert_eq!(login.status(), StatusCode::SEE_OTHER);
    let cookie_autorizado = common::cookie_da(login.headers());
    let cookie_sem_permissao = cookie_inicial;

    for (content_length, esperado) in [
        (None, StatusCode::LENGTH_REQUIRED),
        (Some("nao-e-numero"), StatusCode::BAD_REQUEST),
        (Some("65537"), StatusCode::PAYLOAD_TOO_LARGE),
    ] {
        let autorizado = resposta_sair(&app, &cookie_autorizado, content_length).await;
        let sem_permissao = resposta_sair(&app, &cookie_sem_permissao, content_length).await;
        assert_eq!(autorizado.0, esperado, "autorizado {content_length:?}");
        assert_eq!(
            sem_permissao.0, esperado,
            "sem permissão {content_length:?}"
        );
        assert_eq!(autorizado.1, sem_permissao.1);
    }
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn busca_hostil_e_recusada_ou_neutralizada_sem_500() {
    let (pool, base, nome) = common::banco_isolado().await;
    let app = roteador(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        false,
    );
    let cookie = sessao_sintetica(&pool).await;
    let mut casos = vec![
        ("%00".to_owned(), StatusCode::BAD_REQUEST),
        ("a".repeat(101), StatusCode::BAD_REQUEST),
        ("%".to_owned(), StatusCode::BAD_REQUEST),
        ("%0".to_owned(), StatusCode::BAD_REQUEST),
        ("%GG".to_owned(), StatusCode::BAD_REQUEST),
        ("%FF".to_owned(), StatusCode::OK),
        (
            "%3Cscript%3Ealert(1)%3C%2Fscript%3E".to_owned(),
            StatusCode::OK,
        ),
        ("%27%20OR%201%3D1--".to_owned(), StatusCode::OK),
        ("%25".to_owned(), StatusCode::OK),
        ("_".to_owned(), StatusCode::OK),
        ("%5C".to_owned(), StatusCode::OK),
    ];
    for (busca, esperado) in casos.drain(..) {
        let resposta = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/painel?busca={busca}"))
                    .header(header::COOKIE, &cookie)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resposta.status(), esperado, "busca={busca}");
        let corpo = to_bytes(resposta.into_body(), 1024).await.unwrap();
        if esperado == StatusCode::OK {
            assert_eq!(corpo.as_ref(), b"painel");
        } else {
            assert!(corpo.is_empty());
        }
    }
    let grande = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/painel?busca={}", "a".repeat(5000)))
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(grande.status(), StatusCode::BAD_REQUEST);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn ids_de_url_hostis_nao_quebram_nem_escolhem_alvo() {
    for (bruto, esperado) in [
        ("1", Some(1)),
        ("7", Some(7)),
        ("9223372036854775807", Some(i64::MAX)),
    ] {
        assert_eq!(id_url_valido(bruto), esperado);
    }
    for hostil in [
        "".to_owned(),
        "abc".to_owned(),
        "-1".to_owned(),
        "+1".to_owned(),
        "0".to_owned(),
        "1.5".to_owned(),
        "1e3".to_owned(),
        "9".repeat(30),
        "9".repeat(100),
        "9".repeat(101),
        "7\0".to_owned(),
        "%00".to_owned(),
        "%3Cscript%3E".to_owned(),
        " 7".to_owned(),
    ] {
        assert_eq!(id_url_valido(&hostil), None, "id hostil {hostil:?}");
    }

    let (pool, base, nome) = common::banco_isolado().await;
    let app = roteador(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        false,
    );
    let cookie = sessao_sintetica(&pool).await;
    for caminho in [
        "/empresa/%3Cscript%3E/fazenda/0/camadas.geojson",
        "/empresa/1e3/fazenda/999999999999999999999999999999/camadas.geojson",
        "/empresa/0/fazenda/%00/camadas.geojson",
        "/empresa/09/fazenda/09",
    ] {
        for cabecalho in [None, Some((header::COOKIE, cookie.as_str()))] {
            let mut pedido = Request::builder().uri(caminho);
            if let Some((nome, valor)) = cabecalho {
                pedido = pedido.header(nome, valor);
            }
            let resposta = app
                .clone()
                .oneshot(pedido.body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(
                resposta.status(),
                StatusCode::NOT_FOUND,
                "caminho hostil {caminho}"
            );
            let corpo = to_bytes(resposta.into_body(), 1024).await.unwrap();
            assert!(!corpo.windows(6).any(|janela| janela == b"painel"));
        }
    }
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn parametro_busca_valida_limites_e_sessao() {
    let (pool, base, nome) = common::banco_isolado().await;
    let app = roteador(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        false,
    );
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

fn pedido_form(cookie: &str, token: &str, corpo: &str) -> Request<Body> {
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

async fn resposta_sair(
    app: &axum::Router,
    cookie: &str,
    content_length: Option<&str>,
) -> (StatusCode, Vec<u8>) {
    let mut pedido = Request::builder()
        .method("POST")
        .uri("/sair")
        .header(header::COOKIE, cookie);
    if let Some(valor) = content_length {
        pedido = pedido.header(header::CONTENT_LENGTH, valor);
    }
    let resposta = app
        .clone()
        .oneshot(pedido.body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = resposta.status();
    let corpo = to_bytes(resposta.into_body(), 1024).await.unwrap();
    (status, corpo.to_vec())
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
