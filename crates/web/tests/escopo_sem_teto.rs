//! Seletor de escopo acima de mil fazendas (spec 020 Fase 6; Django `seletor_da_pessoa`, lista inteira sem fatiar).

use axum::{
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use tower::ServiceExt;

mod common;

// Pessoa 30 tem concessão na empresa 10. Com mil fazendas a mais, o seletor tem de trazer todas, não cortar em 1000.
#[tokio::test]
async fn escopo_nao_trunca_acima_de_mil_fazendas() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    // Concessão da empresa inteira (sem fazenda nem sub-área): vê todas as fazendas da empresa 10.
    sqlx::query(
        "INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id)
         VALUES (7002, 30, 10, NULL, NULL, 40)",
    )
    .execute(&pool)
    .await
    .unwrap();
    let cookie = common::sessao_para(&pool, 30).await;
    let antes = fazendas_do_escopo(&app, &cookie).await;
    sqlx::query(
        "INSERT INTO app.fazenda (id, empresa_id, nome)
         SELECT 900000 + n, 10, 'Fazenda Sintetica Lote ' || lpad(n::text, 4, '0') FROM generate_series(1, 1001) n",
    )
    .execute(&pool)
    .await
    .unwrap();
    let depois = fazendas_do_escopo(&app, &cookie).await;
    assert_eq!(
        depois,
        antes + 1001,
        "nenhuma fazenda sai de fora do seletor"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

async fn fazendas_do_escopo(app: &axum::Router, cookie: &str) -> usize {
    let resposta = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/escopo")
                .header(header::COOKIE, cookie)
                .header(header::ACCEPT, "application/json")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::OK);
    let corpo = to_bytes(resposta.into_body(), 1024 * 1024).await.unwrap();
    let json: serde_json::Value = serde_json::from_slice(&corpo).unwrap();
    json["empresas"]
        .as_array()
        .unwrap()
        .iter()
        .map(|empresa| empresa["fazendas"].as_array().unwrap().len())
        .sum()
}
