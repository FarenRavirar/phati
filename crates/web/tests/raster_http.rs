// Spec 020 T5.5.3 (R21, R22, R26): contrato HTTP do tile raster. Autorização negativa e medições de
// p95, memória e bytes estão em `acesso_raster_tiles.rs`.
mod common;

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
    response::Response,
};
use common::raster::{
    RASTER_OK, RASTER_OUTRA_EMPRESA, RASTER_SEM_ARQUIVO, RASTER_VAZIO, app_raster,
    banco_raster_isolado, tile_do_centro,
};
use tower::ServiceExt;

const ASSINATURA_PNG: [u8; 8] = [137, 80, 78, 71, 13, 10, 26, 10];

fn rota(raster: i64, z: u32, x: u32, y: u32) -> String {
    format!("/empresa/10/fazenda/20/raster/{raster}/tile/{z}/{x}/{y}")
}

async fn get(app: &Router, uri: &str, cookie: Option<&str>, extra: &[(&str, &str)]) -> Response {
    let mut pedido = Request::builder().uri(uri);
    if let Some(cookie) = cookie {
        pedido = pedido.header(header::COOKIE, cookie);
    }
    for (nome, valor) in extra {
        pedido = pedido.header(*nome, *valor);
    }
    app.clone()
        .oneshot(pedido.body(Body::empty()).unwrap())
        .await
        .unwrap()
}

async fn corpo(resposta: Response) -> (StatusCode, axum::http::HeaderMap, Vec<u8>) {
    let status = resposta.status();
    let headers = resposta.headers().clone();
    let bytes = to_bytes(resposta.into_body(), 4 * 1024 * 1024)
        .await
        .unwrap()
        .to_vec();
    (status, headers, bytes)
}

#[tokio::test]
async fn tile_autorizado_devolve_png_com_cache_privado_e_etag() {
    let (pool, base, nome, raiz) = banco_raster_isolado().await;
    let app = app_raster(&pool, Some(&raiz)).await;
    let cookie = common::sessao_para(&pool, 30).await;
    let (x, y) = tile_do_centro();

    let (status, headers, bytes) =
        corpo(get(&app, &rota(RASTER_OK, 6, x, y), Some(&cookie), &[]).await).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers[header::CONTENT_TYPE], "image/png");
    assert_eq!(headers[header::CACHE_CONTROL], "private, no-cache");
    assert_eq!(headers[header::VARY], "Cookie");
    let etag = headers[header::ETAG].to_str().unwrap().to_owned();
    assert!(
        etag.starts_with('"') && etag.ends_with('"'),
        "ETag entre aspas: {etag}"
    );
    assert_eq!(&bytes[..8], &ASSINATURA_PNG, "corpo é PNG");

    // Mesmo tile com o ETag atual: 304 sem corpo, ainda com cache privado.
    let (status, headers, bytes) = corpo(
        get(
            &app,
            &rota(RASTER_OK, 6, x, y),
            Some(&cookie),
            &[("if-none-match", &etag)],
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_MODIFIED);
    assert!(bytes.is_empty(), "304 sem corpo");
    assert_eq!(headers[header::ETAG], etag.as_str());
    assert_eq!(headers[header::CACHE_CONTROL], "private, no-cache");

    drop(app);
    common::limpar(&base, &nome).await;
    let _ = std::fs::remove_dir_all(&raiz);
}

#[tokio::test]
async fn nodata_total_devolve_png_200_e_nao_erro() {
    let (pool, base, nome, raiz) = banco_raster_isolado().await;
    let app = app_raster(&pool, Some(&raiz)).await;
    let cookie = common::sessao_para(&pool, 30).await;
    let (x, y) = tile_do_centro();

    let (status, _, bytes) =
        corpo(get(&app, &rota(RASTER_VAZIO, 6, x, y), Some(&cookie), &[]).await).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(&bytes[..8], &ASSINATURA_PNG);

    drop(app);
    common::limpar(&base, &nome).await;
    let _ = std::fs::remove_dir_all(&raiz);
}

#[tokio::test]
async fn fora_da_extensao_inexistente_e_indice_invalido_tem_o_mesmo_404() {
    let (pool, base, nome, raiz) = banco_raster_isolado().await;
    let app = app_raster(&pool, Some(&raiz)).await;
    let cookie = common::sessao_para(&pool, 30).await;
    let (x, y) = tile_do_centro();

    let referencia = corpo(get(&app, &rota(999_999, 6, x, y), Some(&cookie), &[]).await).await;
    assert_eq!(referencia.0, StatusCode::NOT_FOUND);
    assert_eq!(referencia.2, b"nao encontrado");
    let casos = [
        rota(RASTER_OK, 6, 0, 0),
        rota(RASTER_OK, 6, 64, y),
        rota(RASTER_OK, 6, x, 64),
        rota(RASTER_OK, 23, 0, 0),
        "/empresa/10/fazenda/20/raster/abc/tile/6/1/1".to_owned(),
        "/empresa/10/fazenda/20/raster/500/tile/-1/1/1".to_owned(),
    ];
    for uri in casos {
        let (status, _, bytes) = corpo(get(&app, &uri, Some(&cookie), &[]).await).await;
        assert_eq!(status, referencia.0, "status de {uri}");
        assert_eq!(
            bytes, referencia.2,
            "corpo de {uri} igual ao do inexistente"
        );
    }

    drop(app);
    common::limpar(&base, &nome).await;
    let _ = std::fs::remove_dir_all(&raiz);
}

#[tokio::test]
async fn sem_sessao_vai_ao_login_e_json_recebe_401() {
    let (pool, base, nome, raiz) = banco_raster_isolado().await;
    let app = app_raster(&pool, Some(&raiz)).await;
    let (x, y) = tile_do_centro();

    let html = get(&app, &rota(RASTER_OK, 6, x, y), None, &[]).await;
    assert_eq!(html.status(), StatusCode::FOUND);
    assert!(
        html.headers()[header::LOCATION]
            .to_str()
            .unwrap()
            .starts_with("/entrar?aviso=sessao_expirada"),
        "destino é o login"
    );
    let json = get(
        &app,
        &rota(RASTER_OK, 6, x, y),
        None,
        &[("accept", "application/json")],
    )
    .await;
    assert_eq!(json.status(), StatusCode::UNAUTHORIZED);

    drop(app);
    common::limpar(&base, &nome).await;
    let _ = std::fs::remove_dir_all(&raiz);
}

#[tokio::test]
async fn arquivo_ausente_no_disco_e_erro_interno_distinto_do_404() {
    let (pool, base, nome, raiz) = banco_raster_isolado().await;
    let app = app_raster(&pool, Some(&raiz)).await;
    let cookie = common::sessao_para(&pool, 30).await;
    let (x, y) = tile_do_centro();

    let (status, _, bytes) =
        corpo(get(&app, &rota(RASTER_SEM_ARQUIVO, 6, x, y), Some(&cookie), &[]).await).await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(bytes, b"erro interno");

    drop(app);
    common::limpar(&base, &nome).await;
    let _ = std::fs::remove_dir_all(&raiz);
}

#[tokio::test]
async fn camadas_dir_nao_configurada_responde_500_sem_caminho() {
    let (pool, base, nome, raiz) = banco_raster_isolado().await;
    let app = app_raster(&pool, None).await;
    let cookie = common::sessao_para(&pool, 30).await;
    let (x, y) = tile_do_centro();

    let (status, _, bytes) =
        corpo(get(&app, &rota(RASTER_OK, 6, x, y), Some(&cookie), &[]).await).await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(bytes, b"erro interno");

    common::limpar(&base, &nome).await;
    let _ = std::fs::remove_dir_all(&raiz);
}

#[tokio::test]
async fn raster_de_outra_empresa_pela_url_da_propria_fazenda_e_404() {
    let (pool, base, nome, raiz) = banco_raster_isolado().await;
    let app = app_raster(&pool, Some(&raiz)).await;
    let cookie = common::sessao_para(&pool, 30).await;
    let (x, y) = tile_do_centro();

    let (status, _, bytes) = corpo(
        get(
            &app,
            &rota(RASTER_OUTRA_EMPRESA, 6, x, y),
            Some(&cookie),
            &[],
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(bytes, b"nao encontrado");

    drop(app);
    common::limpar(&base, &nome).await;
    let _ = std::fs::remove_dir_all(&raiz);
}

#[tokio::test]
async fn mudar_a_versao_do_raster_muda_a_chave_do_tile() {
    let (pool, base, nome, raiz) = banco_raster_isolado().await;
    let app = app_raster(&pool, Some(&raiz)).await;
    let cookie = common::sessao_para(&pool, 30).await;
    let (x, y) = tile_do_centro();

    let primeiro = get(&app, &rota(RASTER_OK, 6, x, y), Some(&cookie), &[]).await;
    let etag_v1 = primeiro.headers()[header::ETAG]
        .to_str()
        .unwrap()
        .to_owned();

    // Mesmo conteúdo de PNG, versão 2: o ETag antigo não pode mais valer (chave = versão+escopo+posição).
    common::raster::subir_versao(&pool, RASTER_OK, 2).await;
    let depois = get(
        &app,
        &rota(RASTER_OK, 6, x, y),
        Some(&cookie),
        &[("if-none-match", &etag_v1)],
    )
    .await;
    assert_eq!(
        depois.status(),
        StatusCode::OK,
        "versão nova não responde 304 ao ETag antigo"
    );
    let etag_v2 = depois.headers()[header::ETAG].to_str().unwrap().to_owned();
    assert_ne!(etag_v1, etag_v2, "versão diferente muda o ETag");

    drop(app);
    common::limpar(&base, &nome).await;
    let _ = std::fs::remove_dir_all(&raiz);
}

#[tokio::test]
async fn sem_vaga_de_leitura_responde_503_ocupado_com_retry_after() {
    let (pool, base, nome, raiz) = banco_raster_isolado().await;
    // Limite 0: o semáforo nasce sem vaga, então a leitura é recusada na hora (sem enfileirar).
    let app = common::raster::app_raster_com_leituras(&pool, Some(&raiz), 0).await;
    let cookie = common::sessao_para(&pool, 30).await;
    let (x, y) = tile_do_centro();

    let resposta = get(&app, &rota(RASTER_OK, 6, x, y), Some(&cookie), &[]).await;
    assert_eq!(resposta.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(resposta.headers()[header::RETRY_AFTER], "1");
    let (_, _, bytes) = corpo(resposta).await;
    assert_eq!(bytes, b"ocupado", "corpo próprio, distinto de indisponivel");

    drop(app);
    common::limpar(&base, &nome).await;
    let _ = std::fs::remove_dir_all(&raiz);
}

#[tokio::test]
async fn vaga_liberada_volta_a_responder_png_depois_da_saturacao() {
    let (pool, base, nome, raiz) = banco_raster_isolado().await;
    // Limite 1: a vaga volta ao fim de cada leitura, então pedidos seguidos continuam respondendo 200.
    let app = common::raster::app_raster_com_leituras(&pool, Some(&raiz), 1).await;
    let cookie = common::sessao_para(&pool, 30).await;
    let (x, y) = tile_do_centro();

    for _ in 0..2 {
        let (status, _, bytes) =
            corpo(get(&app, &rota(RASTER_OK, 6, x, y), Some(&cookie), &[]).await).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(&bytes[..8], &ASSINATURA_PNG);
    }

    drop(app);
    common::limpar(&base, &nome).await;
    let _ = std::fs::remove_dir_all(&raiz);
}

#[tokio::test]
async fn zoom_sem_visao_geral_responde_422_e_zoom_com_janela_pequena_responde_png() {
    let (pool, base, nome, raiz) = banco_raster_isolado().await;
    common::raster::inserir_raster_sem_overview(&pool, &raiz).await;
    let app = app_raster(&pool, Some(&raiz)).await;
    let cookie = common::sessao_para(&pool, 30).await;

    // Zoom 6 sobre o GeoTIFF 2048 sem overview: janela de ~32 MB, acima de 1 MiB, então 422.
    let (x, y) = tile_do_centro();
    let (status, _, bytes) = corpo(
        get(
            &app,
            &rota(common::raster::RASTER_SEM_OVERVIEW, 6, x, y),
            Some(&cookie),
            &[],
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(bytes, b"zoom sem visao geral");

    // Controle feliz: zoom 10 cabe na janela pequena, então o mesmo raster responde PNG.
    let (x10, y10) = common::raster::tile_de(-44.0, -21.0, 10);
    let (status, _, bytes) = corpo(
        get(
            &app,
            &rota(common::raster::RASTER_SEM_OVERVIEW, 10, x10, y10),
            Some(&cookie),
            &[],
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(&bytes[..8], &ASSINATURA_PNG);

    drop(app);
    common::limpar(&base, &nome).await;
    let _ = std::fs::remove_dir_all(&raiz);
}
