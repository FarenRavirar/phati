mod common;

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
    response::Response,
};
use tower::ServiceExt;

const ROTA: &str = "/empresa/10/fazenda/20/camadas.geojson";

async fn get(
    app: &Router,
    cookie: Option<&str>,
    uri: &str,
    extra: Option<(&str, &str)>,
) -> Response {
    let mut pedido = Request::builder().uri(uri);
    if let Some(cookie) = cookie {
        pedido = pedido.header(header::COOKIE, cookie);
    }
    if let Some((nome, valor)) = extra {
        pedido = pedido.header(nome, valor);
    }
    app.clone()
        .oneshot(pedido.body(Body::empty()).unwrap())
        .await
        .unwrap()
}

async fn corpo_json(resposta: Response) -> (StatusCode, serde_json::Value, axum::http::HeaderMap) {
    let status = resposta.status();
    let headers = resposta.headers().clone();
    let corpo = to_bytes(resposta.into_body(), 512 * 1024).await.unwrap();
    let json = serde_json::from_slice(&corpo).unwrap_or(serde_json::Value::Null);
    (status, json, headers)
}

async fn texto(resposta: Response) -> (StatusCode, String) {
    let status = resposta.status();
    let corpo = to_bytes(resposta.into_body(), 512 * 1024).await.unwrap();
    (status, String::from_utf8_lossy(&corpo).into_owned())
}

fn tem_feature_com(body: &serde_json::Value, chave: &str, valor: &str) -> bool {
    body["features"].as_array().is_some_and(|features| {
        features
            .iter()
            .any(|f| f["properties"]["atributo"] == chave && f["properties"]["valor"] == valor)
    })
}

fn tem_atributo(body: &serde_json::Value, chave: &str) -> bool {
    body["features"].as_array().is_some_and(|features| {
        features
            .iter()
            .any(|f| f["properties"]["atributo"] == chave)
    })
}

fn verificar_geometria_e_campos(feicao: &serde_json::Value) {
    let coords = feicao["geometry"]["coordinates"].as_array().unwrap();
    let aros: Vec<&serde_json::Value> = match feicao["geometry"]["type"].as_str() {
        Some("Polygon") => coords[0].as_array().unwrap().iter().collect(),
        Some("LineString") => coords.iter().collect(),
        _ => vec![&feicao["geometry"]["coordinates"]],
    };
    for coord in aros {
        let lon = coord[0].as_f64().unwrap();
        let lat = coord[1].as_f64().unwrap();
        assert!((-180.0..=180.0).contains(&lon), "lon fora de WGS84: {lon}");
        assert!((-90.0..=90.0).contains(&lat), "lat fora de WGS84: {lat}");
    }
    for campo in [
        "camada", "atributo", "valor", "unidade", "fonte", "data", "situacao", "ressalva",
        "origem", "metodo",
    ] {
        assert!(
            feicao["properties"].get(campo).is_some(),
            "campo {campo} ausente"
        );
    }
}

#[tokio::test]
async fn camadas_autorizadas_devolvem_geojson_wgs84_com_ficha_completa() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;

    let resposta = get(&app, Some(&cookie), ROTA, None).await;
    let status = resposta.status();
    let headers = resposta.headers().clone();
    let bytes = to_bytes(resposta.into_body(), 512 * 1024).await.unwrap();
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        headers[header::CONTENT_TYPE].to_str().unwrap(),
        "application/geo+json"
    );
    let corpo: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(corpo["type"], "FeatureCollection");
    assert_eq!(corpo["paleta"]["versao"], "v1");
    let camadas = corpo["camadas"].as_array().unwrap();
    assert_eq!(camadas.len(), 2);
    assert_eq!(camadas[0]["ordem"], 1);
    assert_eq!(camadas[1]["ordem"], 2);
    assert_eq!(camadas[0]["tipo"], "poligono");
    assert_eq!(camadas[1]["tipo"], "linha");
    for camada in camadas {
        for chave in ["cor", "preenchimento", "contorno", "transparencia"] {
            assert!(camada["estilo"].get(chave).is_some(), "estilo sem {chave}");
        }
    }
    let features = corpo["features"].as_array().unwrap();
    assert!(!features.is_empty());
    assert!(!corpo.to_string().contains("nao_vigente"));
    for feicao in features {
        verificar_geometria_e_campos(feicao);
    }
    assert!(tem_feature_com(&corpo, "argila", "32 %"));
    assert!(tem_feature_com(&corpo, "acidez", "5.8 pH"));
    let origem = |chave: &str| {
        features
            .iter()
            .find(|f| f["properties"]["atributo"] == chave)
            .unwrap()["properties"]["origem"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    assert_eq!(origem("acidez"), "Estimativa");
    assert_eq!(origem("argila"), "Medição de campo");
    let valor = |chave: &str| {
        features
            .iter()
            .find(|f| f["properties"]["atributo"] == chave)
            .unwrap()["properties"]["valor"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    assert_eq!(valor("declividade"), "Sem informação");
    assert_eq!(valor("zero"), "0 %");
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn estimativa_sem_os_quatro_campos_nao_recebe_rotulo_estimativa() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    sqlx::query(
        "INSERT INTO app.valor_atributo
             (id, empresa_id, fazenda_id, sub_area_id, feicao_id, chave, valor, origem,
              unidade, fonte, data_referencia, metodo, situacao, ressalva, restrito, oculto, categoria)
         VALUES (210, 10, 20, 100, 90, 'estimativa_incompleta', '1', 'estimativa',
                 NULL, 'Fonte sintetica', DATE '2026-01-15', 'Interpolacao sintetica',
                 'vigente', 'Dado sintetico.', false, false, NULL)",
    )
    .execute(&pool)
    .await
    .unwrap();
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;
    let (status, corpo, _) = corpo_json(get(&app, Some(&cookie), ROTA, None).await).await;
    assert_eq!(status, StatusCode::OK);
    let feature = corpo["features"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["properties"]["atributo"] == "estimativa_incompleta")
        .expect("feição da estimativa incompleta");
    assert_eq!(feature["properties"]["origem"], "Sem informação");
    assert_ne!(feature["properties"]["origem"], "Estimativa");
    assert_ne!(feature["properties"]["origem"], "Medição de campo");
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn estimativa_sem_metodo_vira_sem_informacao_sem_derrubar_camadas() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    sqlx::query(
        "INSERT INTO app.valor_atributo
             (id, empresa_id, fazenda_id, sub_area_id, feicao_id, chave, valor, origem,
              unidade, fonte, data_referencia, metodo, situacao, ressalva, restrito, oculto, categoria)
         VALUES (213, 10, 20, 100, 90, 'estimativa_sem_metodo', '1', 'estimativa',
                 '%', 'Fonte sintetica', DATE '2026-01-15', NULL,
                 'vigente', 'Dado sintetico.', false, false, NULL)",
    )
    .execute(&pool)
    .await
    .unwrap();
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;
    let (status, corpo, _) = corpo_json(get(&app, Some(&cookie), ROTA, None).await).await;
    assert_eq!(status, StatusCode::OK);
    let feature = corpo["features"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["properties"]["atributo"] == "estimativa_sem_metodo")
        .expect("estimativa sem método não pode derrubar a camada");
    assert_eq!(feature["properties"]["origem"], "Sem informação");
    assert_ne!(feature["properties"]["origem"], "Estimativa");
    assert_ne!(feature["properties"]["origem"], "Medição de campo");
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn origem_ausente_vira_sem_informacao_sem_derrubar_camadas() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    sqlx::query(
        "INSERT INTO app.valor_atributo
             (id, empresa_id, fazenda_id, sub_area_id, feicao_id, chave, valor, origem,
              unidade, fonte, data_referencia, metodo, situacao, ressalva, restrito, oculto, categoria)
         VALUES (211, 10, 20, 100, 90, 'origem_ausente', '1', NULL,
                 NULL, 'Fonte sintetica', NULL, NULL,
                 'vigente', 'Dado sintetico.', false, false, NULL)",
    )
    .execute(&pool)
    .await
    .unwrap();
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;
    let (status, corpo, _) = corpo_json(get(&app, Some(&cookie), ROTA, None).await).await;
    assert_eq!(status, StatusCode::OK);
    let feature = corpo["features"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["properties"]["atributo"] == "origem_ausente")
        .expect("feição da origem ausente");
    assert_eq!(feature["properties"]["origem"], "Sem informação");
    common::limpar(&base, &nome).await;
    pool.close().await;
}

async fn inserir_feicoes_sem_atributo_ou_so_com_restrito_oculto(pool: &sqlx::PgPool) {
    sqlx::query(
        "INSERT INTO app.feicao (id, empresa_id, fazenda_id, sub_area_id, versao_id, geometria, chave) VALUES
            (95, 10, 20, 100, 80, ST_GeomFromText('POINT(-47.2 -15.2)',4326), 'feicao-sem-atributo'),
            (96, 10, 20, 100, 81, ST_GeomFromText('POINT(-47.3 -15.3)',4326), 'feicao-so-restrito')",
    )
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app.valor_atributo
             (id, empresa_id, fazenda_id, sub_area_id, feicao_id, chave, valor, origem,
              unidade, fonte, data_referencia, metodo, situacao, ressalva, restrito, oculto, categoria) VALUES
            (220, 10, 20, 100, 96, 'restrito_chave', 'segredo-restrito', 'medicao',
             '%', 'Fonte sintetica', DATE '2026-01-15', 'campo', 'vigente', 'Dado sintetico.',
             true, false, 'pesquisa'),
            (221, 10, 20, 100, 96, 'oculto_chave', 'segredo-oculto', 'medicao',
             '%', 'Fonte sintetica', DATE '2026-01-15', 'campo', 'vigente', 'Dado sintetico.',
             false, true, 'pesquisa')",
    )
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn feicoes_sem_atributo_ou_so_com_restrito_oculto_preservam_geometria_sem_vazar() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    inserir_feicoes_sem_atributo_ou_so_com_restrito_oculto(&pool).await;
    let app = common::app_catalogo(&pool).await;
    let cookie_usuario = common::sessao_para(&pool, 33).await;
    let (status, corpo, _) = corpo_json(get(&app, Some(&cookie_usuario), ROTA, None).await).await;
    assert_eq!(status, StatusCode::OK);
    let features = corpo["features"].as_array().unwrap();
    for (feicao_id, x, y) in [(95, -47.2, -15.2), (96, -47.3, -15.3)] {
        let da_feicao: Vec<&serde_json::Value> = features
            .iter()
            .filter(|f| f["properties"]["feicao_id"] == feicao_id)
            .collect();
        assert_eq!(
            da_feicao.len(),
            1,
            "feição {feicao_id} precisa aparecer uma vez com geometria preservada"
        );
        let feature = da_feicao[0];
        assert_eq!(feature["geometry"]["type"], "Point");
        assert_eq!(feature["geometry"]["coordinates"][0], x);
        assert_eq!(feature["geometry"]["coordinates"][1], y);
        assert_eq!(feature["properties"]["atributo"], "Sem informação");
        assert_eq!(feature["properties"]["valor"], "Sem informação");
        assert_ne!(feature["properties"]["valor"], "0");
    }
    let texto_usuario = corpo.to_string();
    for segredo in [
        "segredo-restrito",
        "segredo-oculto",
        "restrito_chave",
        "oculto_chave",
    ] {
        assert!(
            !texto_usuario.contains(segredo),
            "usuário sem categoria não pode receber {segredo}"
        );
    }

    let cookie_admin = common::sessao_para(&pool, 30).await;
    let (status, corpo_admin, _) =
        corpo_json(get(&app, Some(&cookie_admin), ROTA, None).await).await;
    assert_eq!(status, StatusCode::OK);
    assert!(tem_atributo(&corpo_admin, "restrito_chave"));
    assert!(tem_atributo(&corpo_admin, "oculto_chave"));
    let texto_admin = corpo_admin.to_string();
    assert!(texto_admin.contains("segredo-restrito"));
    assert!(texto_admin.contains("segredo-oculto"));
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn origem_desconhecida_e_recusada() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    sqlx::query(
        "INSERT INTO app.valor_atributo
             (id, empresa_id, fazenda_id, sub_area_id, feicao_id, chave, valor, origem,
              unidade, fonte, data_referencia, metodo, situacao, ressalva, restrito, oculto, categoria)
         VALUES (212, 10, 20, 100, 90, 'origem_desconhecida', '1', 'campo',
                 NULL, 'Fonte sintetica', NULL, NULL,
                 'vigente', 'Dado sintetico.', false, false, NULL)",
    )
    .execute(&pool)
    .await
    .unwrap();
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;
    let (status, _) = texto(get(&app, Some(&cookie), ROTA, None).await).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn etag_if_none_match_aceita_comparacao_fraca_lista_e_asterisco() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;
    let resposta = get(&app, Some(&cookie), ROTA, None).await;
    assert_eq!(resposta.status(), StatusCode::OK, "200 {ROTA}");
    let etag = resposta.headers()[header::ETAG]
        .to_str()
        .unwrap()
        .to_owned();
    // RFC 9110: comparação fraca, lista de etags e `*` também devolvem 304; lista sem o etag atual não.
    let fraca = format!("W/{etag}");
    let lista = format!("\"velho\", {etag}");
    for valor in [fraca.as_str(), lista.as_str(), "*"] {
        let igual = get(&app, Some(&cookie), ROTA, Some(("if-none-match", valor))).await;
        assert_eq!(
            igual.status(),
            StatusCode::NOT_MODIFIED,
            "304 com If-None-Match {valor}"
        );
    }
    let sem_match = get(
        &app,
        Some(&cookie),
        ROTA,
        Some(("if-none-match", "\"velho\", \"outro\"")),
    )
    .await;
    assert_eq!(sem_match.status(), StatusCode::OK);
    drop(app);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn etag_e_cache_privados_304_so_apos_acesso_e_sem_escrita_ou_download() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;
    let resposta = get(&app, Some(&cookie), ROTA, None).await;
    let headers = resposta.headers().clone();
    assert_eq!(resposta.status(), StatusCode::OK, "200 {ROTA}");
    assert_eq!(headers[header::VARY], "Cookie", "200 {ROTA}");
    let cache = headers[header::CACHE_CONTROL].to_str().unwrap();
    assert!(
        cache.contains("private") && cache.contains("no-cache"),
        "{cache}"
    );
    assert!(
        !cache.contains("public") && !cache.contains("no-store"),
        "{cache}"
    );
    let etag = headers[header::ETAG].to_str().unwrap().to_owned();
    assert!(etag.starts_with('"') && etag.ends_with('"'));

    let igual = get(&app, Some(&cookie), ROTA, Some(("if-none-match", &etag))).await;
    assert_eq!(igual.status(), StatusCode::NOT_MODIFIED, "304 {ROTA}");
    assert_eq!(igual.headers()[header::VARY], "Cookie", "304 {ROTA}");
    assert_eq!(igual.headers()[header::ETAG], etag.as_str());
    assert!(
        igual.headers()[header::CACHE_CONTROL]
            .to_str()
            .unwrap()
            .contains("private")
    );
    assert!(to_bytes(igual.into_body(), 1024).await.unwrap().is_empty());
    let velho = get(
        &app,
        Some(&cookie),
        ROTA,
        Some(("if-none-match", "\"velho\"")),
    )
    .await;
    assert_eq!(velho.status(), StatusCode::OK);
    let deslogado = get(&app, None, ROTA, Some(("if-none-match", &etag))).await;
    assert_eq!(deslogado.status(), StatusCode::FOUND);
    assert_eq!(
        deslogado.headers()[header::LOCATION],
        format!("/entrar?aviso=sessao_expirada&proximo={ROTA}")
    );
    for pessoa in [36, 35] {
        let cookie_negado = common::sessao_para(&pool, pessoa).await;
        let negado = get(
            &app,
            Some(&cookie_negado),
            ROTA,
            Some(("if-none-match", &etag)),
        )
        .await;
        assert_eq!(negado.status(), StatusCode::NOT_FOUND, "pessoa {pessoa}");
    }
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn camadas_nao_aceitam_escrita_nem_rota_de_download() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;
    for metodo in ["POST", "PUT", "PATCH", "DELETE"] {
        let escrita = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(metodo)
                    .uri(ROTA)
                    .header(header::COOKIE, &cookie)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            escrita.status(),
            StatusCode::METHOD_NOT_ALLOWED,
            "método {metodo}"
        );
    }
    let download = get(
        &app,
        Some(&cookie),
        "/empresa/10/fazenda/20/camadas.geojson/download",
        None,
    )
    .await;
    assert_eq!(download.status(), StatusCode::NOT_FOUND);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn atributos_restritos_e_ocultos_seguem_perfil_e_categoria_com_regra_unica() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;

    for (pessoa, ve_restrito_oculto, rotulo) in [
        (30, true, "Administrador sem categoria"),
        (31, true, "Curador sem categoria"),
        (32, true, "Técnico com categoria"),
        (34, true, "Usuário com categoria"),
        (33, false, "Usuário sem categoria"),
    ] {
        let cookie = common::sessao_para(&pool, pessoa).await;
        let (status, corpo, _) = corpo_json(get(&app, Some(&cookie), ROTA, None).await).await;
        assert_eq!(status, StatusCode::OK, "{rotulo}");
        assert!(
            tem_atributo(&corpo, "argila"),
            "{rotulo} precisa receber atributo comum"
        );
        let tem_restrito = tem_atributo(&corpo, "restrito");
        let tem_oculto = tem_atributo(&corpo, "oculto");
        assert_eq!(tem_restrito, ve_restrito_oculto, "{rotulo}: restrito");
        assert_eq!(
            tem_oculto, ve_restrito_oculto,
            "{rotulo}: oculto é igual a restrito (D200)"
        );
        let texto_corpo = corpo.to_string();
        assert_eq!(
            texto_corpo.contains("segredo-restrito"),
            ve_restrito_oculto,
            "{rotulo}: valor restrito"
        );
        assert_eq!(
            texto_corpo.contains("segredo-oculto"),
            ve_restrito_oculto,
            "{rotulo}: valor oculto"
        );
        if !ve_restrito_oculto {
            assert!(!texto_corpo.contains("restrito"));
            assert!(!texto_corpo.contains("oculto"));
        }
    }
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn alertas_seguem_visibilidade_unica_027_r13_e_detalhe_tecnico_so_do_autor() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie_admin = common::sessao_para(&pool, 30).await;
    let cookie_autor = common::sessao_para(&pool, 33).await;
    let cookie_tecnico = common::sessao_para(&pool, 32).await;

    let (status, corpo_admin, _) =
        corpo_json(get(&app, Some(&cookie_admin), ROTA, None).await).await;
    assert_eq!(status, StatusCode::OK);
    let texto_admin = corpo_admin.to_string();
    assert!(texto_admin.contains("Lacuna sintetica de leitura"));
    assert!(
        !texto_admin.contains("Detalhe tecnico sintetico"),
        "detalhe técnico não pode sair para outro perfil (027 R13)"
    );
    assert!(
        corpo_admin["alertas"]
            .as_array()
            .unwrap()
            .iter()
            .all(|a| a["visibilidade"] == "leitura")
    );

    let (_, corpo_tecnico, _) =
        corpo_json(get(&app, Some(&cookie_tecnico), ROTA, None).await).await;
    assert!(
        !corpo_tecnico
            .to_string()
            .contains("Detalhe tecnico sintetico")
    );

    let (status, corpo_autor, _) =
        corpo_json(get(&app, Some(&cookie_autor), ROTA, None).await).await;
    assert_eq!(status, StatusCode::OK);
    let texto_autor = corpo_autor.to_string();
    assert!(texto_autor.contains("Lacuna sintetica de leitura"));
    assert!(
        texto_autor.contains("Detalhe tecnico sintetico"),
        "quem enviou vê o detalhe técnico"
    );
    assert_eq!(corpo_autor["alertas"].as_array().unwrap().len(), 2);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn negacao_de_camadas_tem_o_mesmo_404_do_inexistente_e_nao_vaza_corpo() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie_admin = common::sessao_para(&pool, 30).await;
    let cookie_outra_empresa = common::sessao_para(&pool, 36).await;
    let cookie_sem_ver = common::sessao_para(&pool, 37).await;
    let cookie_sem_concessao = common::sessao_para(&pool, 35).await;

    let (status_nex, corpo_nex) = texto(
        get(
            &app,
            Some(&cookie_admin),
            "/empresa/10/fazenda/999999/camadas.geojson",
            None,
        )
        .await,
    )
    .await;
    assert_eq!(status_nex, StatusCode::NOT_FOUND);
    for cookie in [
        &cookie_outra_empresa,
        &cookie_sem_ver,
        &cookie_sem_concessao,
    ] {
        let (status, corpo) = texto(get(&app, Some(cookie), ROTA, None).await).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(corpo, corpo_nex);
        assert!(!corpo.contains("FeatureCollection"));
    }
    // Contexto inválido (segredo errado) nega antes de qualquer ETag/corpo.
    let cookie_valido = common::sessao_para(&pool, 30).await;
    let segredo = common::banco_apoio::segredo(&pool).await;
    let mut errado = segredo.clone();
    errado[0] ^= 0xff;
    let app_errado = web::roteador_com_segredo(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        false,
        errado,
    );
    let (status, corpo) = texto(get(&app_errado, Some(&cookie_valido), ROTA, None).await).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(corpo, corpo_nex);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn concessao_local_avalia_perfil_e_categoria_na_subarea_sem_propagar() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    common::inserir_concessao_local_e_restrito(&pool).await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 33).await;
    let (status, corpo, _) = corpo_json(get(&app, Some(&cookie), ROTA, None).await).await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        tem_atributo(&corpo, "restrito_local"),
        "concessão local à subárea 101 autoriza o restrito da feição na subárea 101"
    );
    let texto_corpo = corpo.to_string();
    assert!(
        texto_corpo.contains("segredo-local"),
        "valor do atributo restrito local deveria ser exibido"
    );
    assert!(
        !texto_corpo.contains("segredo-restrito") && !texto_corpo.contains("segredo-oculto"),
        "concessão local à subárea 101 não pode valer para a subárea 100"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn camadas_usam_snapshot_repetivel_entre_perfil_e_atributos() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 33).await;
    let mut trava = pool.begin().await.unwrap();
    sqlx::query("LOCK TABLE app.feicao IN ACCESS EXCLUSIVE MODE")
        .execute(&mut *trava)
        .await
        .unwrap();
    let requisicao = tokio::spawn(async move {
        let resposta = get(&app, Some(&cookie), ROTA, None).await;
        let status = resposta.status();
        let corpo = to_bytes(resposta.into_body(), 512 * 1024).await.unwrap();
        (status, corpo)
    });
    common::esperar_bloqueio_de_trava(&pool).await;
    sqlx::query("UPDATE app.valor_atributo SET restrito = false WHERE id = 201")
        .execute(&pool)
        .await
        .unwrap();
    trava.rollback().await.unwrap();
    let (status, corpo) = requisicao.await.unwrap();
    assert_eq!(status, StatusCode::OK);
    let texto_corpo = String::from_utf8(corpo.to_vec()).unwrap();
    assert!(
        !texto_corpo.contains("segredo-restrito"),
        "snapshot repetível mantém o restrito fora quando não havia categoria no início da transação"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}
