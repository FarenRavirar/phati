// Spec 020 T5.5.4 (R23, R24, R27): contrato HTTP da busca de imóvel, feição e atributo e da busca por coordenada.
// Paginação, ordenação e EXPLAIN estão em `busca_paginacao.rs`; acesso negado e sub-área irmã em `busca_acesso.rs`.
mod common;

use axum::http::StatusCode;
use common::busca::busca;
use common::raster::{RASTER_OK, app_raster, banco_raster_isolado};
use serde_json::Value;

const ESCOPO_SUB_AREA_100: i64 = 100;

fn ids(corpo: &Value) -> Vec<i64> {
    let mut ids: Vec<i64> = corpo["itens"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["identificador"].as_i64().unwrap())
        .collect();
    ids.sort_unstable();
    ids
}

#[tokio::test]
async fn imovel_lista_so_fazendas_autorizadas_da_empresa() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;

    let (status, corpo) = busca(&app, &cookie, "/empresa/10/busca?texto=Fazenda%20Sintetica").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(corpo["alvo"], "imovel");
    // Fazendas 20 e 21 da empresa 10; a 22 é da empresa 11 e não aparece.
    assert_eq!(corpo["total"], 2);
    assert_eq!(ids(&corpo), vec![20, 21]);
    assert_eq!(corpo["itens"][0]["escopo"]["empresa_id"], 10);

    drop(app);
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn feicao_devolve_so_a_vigente_com_escopo_de_sub_area() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;

    // 'feicao-nao-vigente' também contém "feicao": a versão 84 não é vigente e tem de ficar de fora.
    let (status, corpo) = busca(
        &app,
        &cookie,
        "/empresa/10/fazenda/20/busca?alvo=feicao&texto=feicao",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(corpo["total"], 2);
    assert_eq!(ids(&corpo), vec![90, 91]);
    let primeira = &corpo["itens"][0];
    assert_eq!(primeira["nome"], "feicao-a");
    assert_eq!(primeira["escopo"]["sub_area_id"], ESCOPO_SUB_AREA_100);
    assert_eq!(primeira["feicao_id"], 90);

    drop(app);
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn atributo_devolve_valor_feicao_e_escopo() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;

    let (status, corpo) = busca(
        &app,
        &cookie,
        "/empresa/10/fazenda/20/busca?alvo=atributo&texto=32",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(corpo["total"], 1);
    let item = &corpo["itens"][0];
    assert_eq!(item["identificador"], 200);
    assert_eq!(item["nome"], "argila");
    assert_eq!(item["valor"], "32");
    assert_eq!(item["feicao_id"], 90);
    assert_eq!(item["escopo"]["sub_area_id"], ESCOPO_SUB_AREA_100);
    // Medição de campo (argila, origem `medicao`): rótulo próprio e os quatro campos de rastreabilidade.
    assert_eq!(item["tipo"], "atributo");
    assert_eq!(item["rastreabilidade"]["origem"], "Medição de campo");
    assert_eq!(item["rastreabilidade"]["unidade"], "%");
    assert_eq!(item["rastreabilidade"]["fonte"], "Fonte sintetica");
    assert_eq!(item["rastreabilidade"]["data_referencia"], "2026-01-15");
    assert_eq!(item["rastreabilidade"]["metodo"], "campo");

    // Chave filtra: 'argila' existe também na fazenda 21 e na empresa 11, mas só a 200 é desta fazenda.
    let (_, por_chave) = busca(
        &app,
        &cookie,
        "/empresa/10/fazenda/20/busca?alvo=atributo&chave=argila",
    )
    .await;
    assert_eq!(por_chave["total"], 1);
    assert_eq!(ids(&por_chave), vec![200]);

    drop(app);
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn coordenada_devolve_valor_com_rastreabilidade() {
    let (pool, base, nome, raiz) = banco_raster_isolado().await;
    let app = app_raster(&pool, Some(&raiz)).await;
    let cookie = common::sessao_para(&pool, 30).await;

    // (-44.1, -21.1) cai na célula (linha 2, coluna 1) do raster 4x4: valor 9.
    let (status, corpo) = busca(
        &app,
        &cookie,
        "/empresa/10/fazenda/20/coordenada?crs=EPSG%3A4326&lon=-44.1&lat=-21.1",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(corpo["estado"], "valor");
    assert_eq!(corpo["crs"], "EPSG:4326");
    assert_eq!(corpo["valor"]["raster_id"], RASTER_OK);
    assert_eq!(corpo["valor"]["valor"], 9.0);
    assert_eq!(corpo["valor"]["unidade"], "mm");
    assert_eq!(corpo["valor"]["fonte"], "Levantamento sintetico");
    assert_eq!(corpo["valor"]["data_referencia"], "2026-01-15");
    assert_eq!(corpo["valor"]["metodo"], "Interpolacao sintetica");
    // Todo valor de raster é estimativa (R25), nunca medição de campo.
    assert_eq!(corpo["valor"]["origem"], "Estimativa");
    // Contrato T5.5.5: tipo, camada (nome do raster), atributo (banda lida), sub-área autorizada (fazenda inteira = nula).
    assert_eq!(corpo["valor"]["tipo"], "raster");
    assert_eq!(corpo["valor"]["camada"], "MDT sintetico");
    assert_eq!(corpo["valor"]["atributo"], "banda 1");
    assert_eq!(corpo["valor"]["sub_area_id"], Value::Null);

    // SIRGAS 2000 (4674) transforma para o SRID do raster e cai na mesma célula.
    let (_, sirgas) = busca(
        &app,
        &cookie,
        "/empresa/10/fazenda/20/coordenada?crs=EPSG%3A4674&lon=-44.1&lat=-21.1",
    )
    .await;
    assert_eq!(sirgas["estado"], "valor");
    assert_eq!(sirgas["crs"], "EPSG:4674");
    assert_eq!(sirgas["valor"]["valor"], 9.0);

    drop(app);
    common::limpar(&base, &nome).await;
    let _ = std::fs::remove_dir_all(&raiz);
}

#[tokio::test]
async fn coordenada_nodata_e_distinta_de_valor_zero() {
    let (pool, base, nome, raiz) = banco_raster_isolado().await;
    // Só o raster 501 (banda inteira em nodata) fica: a coordenada tem de voltar `nodata`, nunca zero.
    sqlx::query("DELETE FROM app.raster_fonte WHERE id <> 501")
        .execute(&pool)
        .await
        .unwrap();
    let app = app_raster(&pool, Some(&raiz)).await;
    let cookie = common::sessao_para(&pool, 30).await;

    let (status, corpo) = busca(
        &app,
        &cookie,
        "/empresa/10/fazenda/20/coordenada?crs=EPSG%3A4326&lon=-44.1&lat=-21.1",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(corpo["estado"], "nodata");
    assert_eq!(corpo["valor"], Value::Null);

    drop(app);
    common::limpar(&base, &nome).await;
    let _ = std::fs::remove_dir_all(&raiz);
}

#[tokio::test]
async fn coordenada_sem_raster_com_feicao_e_ausente_e_sem_nada_e_fora() {
    let (pool, base, nome, raiz) = banco_raster_isolado().await;
    let app = app_raster(&pool, Some(&raiz)).await;
    let cookie = common::sessao_para(&pool, 30).await;

    // (-47, -15) está dentro da feição 90 (polígono vigente) e fora do raster: ausente, sem valor.
    let (_, dentro_de_feicao) = busca(
        &app,
        &cookie,
        "/empresa/10/fazenda/20/coordenada?crs=EPSG%3A4326&lon=-47&lat=-15",
    )
    .await;
    assert_eq!(dentro_de_feicao["estado"], "ausente");
    assert_eq!(dentro_de_feicao["valor"], Value::Null);

    // (-10, -10) não está em raster nem em feição: fora da extensão.
    let (status, fora) = busca(
        &app,
        &cookie,
        "/empresa/10/fazenda/20/coordenada?crs=EPSG%3A4326&lon=-10&lat=-10",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(fora["estado"], "fora_da_extensao");
    assert_eq!(fora["valor"], Value::Null);

    drop(app);
    common::limpar(&base, &nome).await;
    let _ = std::fs::remove_dir_all(&raiz);
}

// R24 (spec 020, T5.5.5): ponto dentro da extensão das feições autorizadas e fora de qualquer feição é `ausente`;
// ponto fora da extensão é `fora_da_extensao`. A feição 9500 só alarga a caixa (-46.5, -14.5) e não cobre o ponto.
#[tokio::test]
async fn coordenada_dentro_da_extensao_sem_feicao_e_ausente_e_fora_da_caixa_e_fora() {
    let (pool, base, nome, raiz) = banco_raster_isolado().await;
    sqlx::query(
        "INSERT INTO app.feicao (id, empresa_id, fazenda_id, sub_area_id, versao_id, geometria, chave)
         VALUES (9500, 10, 20, 100, 80, ST_GeomFromText('POINT(-46.5 -14.5)',4326), 'feicao-extensao')",
    )
    .execute(&pool)
    .await
    .unwrap();
    let app = app_raster(&pool, Some(&raiz)).await;
    let cookie = common::sessao_para(&pool, 30).await;

    // (-46.7, -14.7): dentro da caixa das feições (x -47.1..-46.5, y -15.1..-14.5) e fora de todas: ausente.
    let (status, dentro) = busca(
        &app,
        &cookie,
        "/empresa/10/fazenda/20/coordenada?crs=EPSG%3A4326&lon=-46.7&lat=-14.7",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(dentro["estado"], "ausente", "{dentro}");
    assert_eq!(dentro["valor"], Value::Null);

    // (-46.2, -14.2): fora da caixa: fora_da_extensao.
    let (status, fora) = busca(
        &app,
        &cookie,
        "/empresa/10/fazenda/20/coordenada?crs=EPSG%3A4326&lon=-46.2&lat=-14.2",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(fora["estado"], "fora_da_extensao", "{fora}");

    drop(app);
    common::limpar(&base, &nome).await;
    let _ = std::fs::remove_dir_all(&raiz);
}

#[tokio::test]
async fn coordenada_invalida_e_400_e_fora_do_alcance_e_404() {
    let (pool, base, nome, raiz) = banco_raster_isolado().await;
    let app = app_raster(&pool, Some(&raiz)).await;
    let cookie = common::sessao_para(&pool, 30).await;

    let invalidas = [
        // CRS fora de EPSG:4326/4674.
        "crs=EPSG%3A3857&lon=-44&lat=-21",
        // Sem CRS.
        "lon=-44&lat=-21",
        // Longitude fora da faixa.
        "crs=EPSG%3A4326&lon=181&lat=-21",
        // Latitude fora da faixa.
        "crs=EPSG%3A4326&lon=-44&lat=-91",
        // Mais de 7 casas decimais.
        "crs=EPSG%3A4326&lon=-44.12345678&lat=-21",
        // Mais de 12 caracteres.
        "crs=EPSG%3A4326&lon=-179.99999999&lat=-21",
        // Texto que não é número, e NUL.
        "crs=EPSG%3A4326&lon=abc&lat=-21",
        "crs=EPSG%3A4326&lon=-44%00&lat=-21",
    ];
    for consulta in invalidas {
        let uri = format!("/empresa/10/fazenda/20/coordenada?{consulta}");
        let resposta = common::busca::pedido(&app, &uri, Some(&cookie), false).await;
        assert_eq!(
            resposta.status(),
            StatusCode::BAD_REQUEST,
            "entrada deveria ser 400: {consulta}"
        );
    }

    // Fazenda de outra empresa (22 da empresa 11) pela URL com a empresa 10: 404 genérico.
    let fora = common::busca::pedido(
        &app,
        "/empresa/11/fazenda/22/coordenada?crs=EPSG%3A4326&lon=-44&lat=-21",
        Some(&cookie),
        false,
    )
    .await;
    assert_eq!(fora.status(), StatusCode::NOT_FOUND);

    drop(app);
    common::limpar(&base, &nome).await;
    let _ = std::fs::remove_dir_all(&raiz);
}

// T5.5.5 (R8, R16, R25): texto hostil sai literal no JSON (sem HTML interpretado) e estimativa sem método não
// recebe o rótulo "Estimativa": vira "Sem informação".
#[tokio::test]
async fn atributo_hostil_sai_literal_e_estimativa_sem_metodo_vira_sem_informacao() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    sqlx::query("UPDATE app.valor_atributo SET valor = '<script>alert(1)</script>' WHERE id = 200")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("UPDATE app.valor_atributo SET metodo = NULL WHERE id = 203")
        .execute(&pool)
        .await
        .unwrap();
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;

    let (status, hostil) = busca(
        &app,
        &cookie,
        "/empresa/10/fazenda/20/busca?alvo=atributo&texto=%3Cscript",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(hostil["total"], 1);
    assert_eq!(hostil["itens"][0]["valor"], "<script>alert(1)</script>");

    let (_, estimado) = busca(
        &app,
        &cookie,
        "/empresa/10/fazenda/20/busca?alvo=atributo&chave=acidez",
    )
    .await;
    assert_eq!(estimado["total"], 1);
    let rastro = &estimado["itens"][0]["rastreabilidade"];
    assert_eq!(rastro["origem"], "Sem informação", "{estimado}");
    assert_eq!(rastro["metodo"], "Sem informação");
    assert_eq!(rastro["unidade"], "pH");

    drop(app);
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn coordenada_sem_vaga_de_leitura_responde_503_ocupado_e_fora_da_extensao_nao_le() {
    let (pool, base, nome, raiz) = banco_raster_isolado().await;
    // Limite 0: a leitura do raster é recusada; o caminho sem leitura (fora da extensão) não toca o semáforo.
    let app = common::raster::app_raster_com_leituras(&pool, Some(&raiz), 0).await;
    let cookie = common::sessao_para(&pool, 30).await;

    let resposta = common::busca::pedido(
        &app,
        "/empresa/10/fazenda/20/coordenada?crs=EPSG%3A4326&lon=-44.1&lat=-21.1",
        Some(&cookie),
        false,
    )
    .await;
    assert_eq!(resposta.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(resposta.headers()[axum::http::header::RETRY_AFTER], "1");
    let (_, texto) = common::busca::texto(resposta).await;
    assert_eq!(texto, "ocupado");

    let (status, corpo) = busca(
        &app,
        &cookie,
        "/empresa/10/fazenda/20/coordenada?crs=EPSG%3A4326&lon=10&lat=10",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(corpo["estado"], "fora_da_extensao");

    drop(app);
    common::limpar(&base, &nome).await;
    let _ = std::fs::remove_dir_all(&raiz);
}
