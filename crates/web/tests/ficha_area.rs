//! Ficha da área escolhida na Divisão (`?area=` da fazenda, Django `fazenda_ficha_corpo`), servida por `/…/area/{id}`.
//!
//! Fixture: sub-área 100 é a raiz, 101 é filha da 100, 102 é neta da 101; a fazenda 21 tem a sub-área 104.
//! A pessoa 35 só alcança a 101 (e a descendente 102); a pessoa 30 alcança a fazenda 20 inteira; a 36 não tem concessão.

mod common;

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
    response::Response,
};
use serde_json::Value;
use tower::ServiceExt;

const PESSOA_SO_SUB_AREA: i64 = 35;
const PESSOA_FAZENDA_INTEIRA: i64 = 30;
const PESSOA_SEM_CONCESSAO_NA_FAZENDA: i64 = 36;

async fn requisitar(app: &Router, cookie: &str, uri: &str) -> Response {
    app.clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(uri)
                .header(header::COOKIE, cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap()
}

async fn corpo_de(resposta: Response) -> (StatusCode, String) {
    let status = resposta.status();
    let corpo = to_bytes(resposta.into_body(), 1024 * 1024).await.unwrap();
    (status, String::from_utf8_lossy(&corpo).into_owned())
}

/// Concessão de `usuario` só na sub-área 101 da fazenda 20.
async fn concessao_so_na_sub_area_101(pool: &sqlx::PgPool) {
    sqlx::query(
        "INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id)
         VALUES (69, 35, 10, 20, 101, 43)",
    )
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn ficha_com_acesso_inteiro_mostra_o_pai_visivel() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, PESSOA_FAZENDA_INTEIRA).await;
    let (status, corpo) =
        corpo_de(requisitar(&app, &cookie, "/empresa/10/fazenda/20/area/101").await).await;
    assert_eq!(status, StatusCode::OK, "{corpo}");
    let json: Value = serde_json::from_str(&corpo).unwrap();
    assert_eq!(json["nome"], "Subarea Sintetica Filha", "{corpo}");
    assert_eq!(json["pai"], "Subarea Sintetica Raiz", "{corpo}");
    assert_eq!(json["arquivada"], false, "{corpo}");
    // Área, cultura e fonte não existem no esquema Rust para sub-área: saem nulos, nunca zero.
    assert!(json["area"].is_null(), "{corpo}");
    assert!(json["cultura"].is_null(), "{corpo}");
    assert!(json["fonte"].is_null(), "{corpo}");
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn ficha_da_raiz_tem_a_fazenda_como_nivel_pai() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, PESSOA_FAZENDA_INTEIRA).await;
    let (status, corpo) =
        corpo_de(requisitar(&app, &cookie, "/empresa/10/fazenda/20/area/100").await).await;
    assert_eq!(status, StatusCode::OK, "{corpo}");
    let json: Value = serde_json::from_str(&corpo).unwrap();
    assert_eq!(json["rotulo_pai"], "Fazenda", "{corpo}");
    assert!(json["pai"].is_string(), "fazenda da raiz é o pai: {corpo}");
    common::limpar(&base, &nome).await;
    pool.close().await;
}

/// Negativo: quem só alcança a 101 não vê a raiz 100 como pai, e não consegue a ficha da raiz.
#[tokio::test]
async fn ficha_de_quem_so_alcanca_a_sub_area_nao_mostra_o_pai_oculto() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    concessao_so_na_sub_area_101(&pool).await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, PESSOA_SO_SUB_AREA).await;

    let (status, corpo) =
        corpo_de(requisitar(&app, &cookie, "/empresa/10/fazenda/20/area/101").await).await;
    assert_eq!(status, StatusCode::OK, "{corpo}");
    let json: Value = serde_json::from_str(&corpo).unwrap();
    assert!(json["pai"].is_null(), "pai oculto não vaza: {corpo}");
    assert!(
        !corpo.contains("Subarea Sintetica Raiz"),
        "nome da raiz não pode aparecer: {corpo}"
    );

    let (status, corpo) =
        corpo_de(requisitar(&app, &cookie, "/empresa/10/fazenda/20/area/100").await).await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "raiz fora do alcance: {corpo}"
    );
    assert!(!corpo.contains("Subarea Sintetica Raiz"), "{corpo}");
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn ficha_sem_concessao_na_fazenda_recebe_404() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    concessao_so_na_sub_area_101(&pool).await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, PESSOA_SEM_CONCESSAO_NA_FAZENDA).await;
    let (status, corpo) =
        corpo_de(requisitar(&app, &cookie, "/empresa/10/fazenda/20/area/101").await).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{corpo}");
    common::limpar(&base, &nome).await;
    pool.close().await;
}

/// Sub-área de outra fazenda (104 da fazenda 21) pedida pela fazenda 20 recebe 404, igual ao inexistente.
#[tokio::test]
async fn ficha_de_sub_area_de_outra_fazenda_recebe_404() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, PESSOA_FAZENDA_INTEIRA).await;
    let (status, corpo) =
        corpo_de(requisitar(&app, &cookie, "/empresa/10/fazenda/20/area/104").await).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{corpo}");
    common::limpar(&base, &nome).await;
    pool.close().await;
}

/// Ids hostis ou inválidos: texto, sinal, zero e injeção não chegam ao banco e saem como 404.
#[tokio::test]
async fn ficha_com_id_hostil_recebe_404() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, PESSOA_FAZENDA_INTEIRA).await;
    for uri in [
        "/empresa/10/fazenda/20/area/abc",
        "/empresa/10/fazenda/20/area/-1",
        "/empresa/10/fazenda/20/area/0",
        "/empresa/10/fazenda/20/area/1%27%20OR%201%3D1",
    ] {
        let (status, corpo) = corpo_de(requisitar(&app, &cookie, uri).await).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{uri}: {corpo}");
    }
    common::limpar(&base, &nome).await;
    pool.close().await;
}

/// Sem sessão, a ficha não responde dado: a resposta é a de login, sem o nome da área.
#[tokio::test]
async fn ficha_sem_sessao_nao_vaza_o_nome() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let resposta = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri("/empresa/10/fazenda/20/area/101")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let (_, corpo) = corpo_de(resposta).await;
    assert!(!corpo.contains("Subarea Sintetica Filha"), "{corpo}");
    common::limpar(&base, &nome).await;
    pool.close().await;
}
