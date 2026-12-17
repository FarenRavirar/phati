mod common;

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
    response::Response,
};
use tower::ServiceExt;
use web::catalogo::{TAMANHO_MAXIMO_BUSCA, texto_da_busca};

async fn get(app: &Router, cookie: &str, uri: &str) -> Response {
    app.clone()
        .oneshot(
            Request::builder()
                .uri(uri)
                .header(header::COOKIE, cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap()
}

async fn json(resposta: Response) -> (StatusCode, serde_json::Value) {
    let status = resposta.status();
    let corpo = to_bytes(resposta.into_body(), 512 * 1024).await.unwrap();
    (status, serde_json::from_slice(&corpo).unwrap())
}

async fn inserir_fazendas_autorizadas(pool: &sqlx::PgPool, inicio: i64, quantidade: i64) {
    let mut tx = pool.begin().await.unwrap();
    for deslocamento in 0..quantidade {
        let id = inicio + deslocamento;
        sqlx::query(
            "INSERT INTO app.fazenda (id, empresa_id, nome, area_ha, municipio)
             VALUES ($1, 10, $2, $3, 'Municipio Sintetico')",
        )
        .bind(id)
        .bind(format!("Fazenda Extra {deslocamento:02}"))
        .bind(if deslocamento % 3 == 0 {
            None
        } else {
            Some(deslocamento as f64)
        })
        .execute(&mut *tx)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, cargo_id)
             VALUES ($1, 30, 10, $2, 40)",
        )
        .bind(id + 10_000)
        .bind(id)
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    tx.commit().await.unwrap();
}

#[tokio::test]
async fn listagem_pagina_25_em_25_com_contagem_filtrada_e_total() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    inserir_fazendas_autorizadas(&pool, 300, 26).await; // 2 do fixture + 26 = 28
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;

    let (status, primeira) = json(get(&app, &cookie, "/fazendas").await).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(primeira["pagina"], 1);
    assert_eq!(primeira["itens_por_pagina"], 25);
    assert_eq!(primeira["itens"].as_array().unwrap().len(), 25);
    assert_eq!(primeira["total"], 28);
    assert_eq!(primeira["total_filtrado"], 28);

    let (status, segunda) = json(get(&app, &cookie, "/fazendas?pagina=2").await).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(segunda["pagina"], 2);
    assert_eq!(segunda["itens"].as_array().unwrap().len(), 3);
    assert_eq!(segunda["total_filtrado"], 28);

    for (pedida, servida) in [
        ("abc", 1),
        ("", 1),
        ("1.5", 1),
        ("0", 2),
        ("-1", 2),
        ("999", 2),
    ] {
        let uri = format!("/fazendas?pagina={pedida}");
        let (status, pagina) = json(get(&app, &cookie, &uri).await).await;
        assert_eq!(status, StatusCode::OK, "pagina={pedida}");
        assert_eq!(pagina["pagina"], servida, "pagina={pedida}");
        assert!(
            pagina["itens"].as_array().unwrap().len() <= 25,
            "pagina={pedida}"
        );
    }

    let (status, filtrada) = json(get(&app, &cookie, "/fazendas?busca=Extra").await).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(filtrada["total"], 28);
    assert_eq!(filtrada["total_filtrado"], 26);
    let (_, filtrada_pagina_2) =
        json(get(&app, &cookie, "/fazendas?busca=Extra&pagina=2").await).await;
    assert_eq!(filtrada_pagina_2["itens"].as_array().unwrap().len(), 1);

    let (_, uma) = json(get(&app, &cookie, "/fazendas?busca=Extra%2000").await).await;
    assert_eq!(uma["total_filtrado"], 1);
    assert_eq!(uma["itens"][0]["nome"], "Fazenda Extra 00");

    let (_, outra_empresa) = json(get(&app, &cookie, "/fazendas?empresa_id=11").await).await;
    assert_eq!(outra_empresa["total"], 0);
    assert_eq!(outra_empresa["total_filtrado"], 0);
    assert!(outra_empresa["itens"].as_array().unwrap().is_empty());

    let cookie_outra = common::sessao_para(&pool, 36).await;
    let (_, lista_outra) = json(get(&app, &cookie_outra, "/fazendas").await).await;
    assert_eq!(lista_outra["total"], 1);
    assert_eq!(lista_outra["itens"][0]["id"], 22);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn busca_normaliza_acentuado_e_nao_acentuado_igual() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let iguacu: String = sqlx::query_scalar("SELECT app.normalizar_texto('Iguaçu')")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(iguacu, "iguacu");
    let ubere: String = sqlx::query_scalar("SELECT app.normalizar_texto('Über')")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(ubere, "uber");

    sqlx::query(
        "INSERT INTO app.fazenda (id, empresa_id, nome, area_ha, municipio) VALUES
            (320, 10, 'Fazenda Iguaçu Sintetica', 1, 'Municipio Sintetico'),
            (321, 10, 'Fazenda Iguacu Sintetica', 1, 'Municipio Sintetico'),
            (322, 10, 'Fazenda Über Sintetica', 1, 'Municipio Sintetico')",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, cargo_id) VALUES
            (10320, 30, 10, 320, 40), (10321, 30, 10, 321, 40), (10322, 30, 10, 322, 40)",
    )
    .execute(&pool)
    .await
    .unwrap();
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;

    for (busca, esperado) in [
        ("iguacu", 2_usize),
        ("Igua%C3%A7u", 2),
        ("IGUA%C3%87U", 2),
        ("uber", 1),
        ("%C3%9Cber", 1),
    ] {
        let uri = format!("/fazendas?busca={busca}");
        let (status, corpo) = json(get(&app, &cookie, &uri).await).await;
        assert_eq!(status, StatusCode::OK, "busca={busca}");
        assert_eq!(corpo["total_filtrado"], esperado, "busca={busca}");
    }
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn busca_hostil_nul_limite_e_nao_texto_sao_neutralizados_sem_500() {
    assert_eq!(texto_da_busca(None), "");
    assert_eq!(texto_da_busca(Some("")), "");
    assert_eq!(texto_da_busca(Some("   ")), "");
    assert_eq!(texto_da_busca(Some("a\u{0}b")), "ab");
    assert_eq!(
        texto_da_busca(Some(&"a".repeat(5000))).chars().count(),
        TAMANHO_MAXIMO_BUSCA
    );

    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    inserir_fazendas_autorizadas(&pool, 300, 26).await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;

    for (busca, esperado) in [
        ("%25", 0), // %
        ("_", 0),   // _
        ("%27%20OR%20%271%27%3D%271", 0),
        ("%25%25%25", 0),
        ("%00", 28), // NUL removido vira busca vazia
        ("%00Extra", 26),
        ("%20%20", 28),
    ] {
        let (status, corpo) =
            json(get(&app, &cookie, &format!("/fazendas?busca={busca}")).await).await;
        assert_eq!(status, StatusCode::OK, "busca={busca}");
        assert_eq!(corpo["total_filtrado"], esperado, "busca={busca}");
    }
    let longa = "a".repeat(5000);
    let (status, corpo) = json(get(&app, &cookie, &format!("/fazendas?busca={longa}")).await).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(corpo["total_filtrado"], 0);
    common::limpar(&base, &nome).await;
    pool.close().await;
}
