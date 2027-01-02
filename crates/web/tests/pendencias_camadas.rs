mod common;

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use tower::ServiceExt;

// Spec 023 T3.8 (R9): lista e contador de camadas pendentes por fazenda. Dados sintéticos do catálogo de teste.
// Pessoas: 32 tem `publicar_camada` na fazenda 20 (cargo 42, com a permissão inserida aqui); 33 é Usuário, sem a ação;
// 36 tem a ação só na empresa 11; 37 não tem `ver`; 38 tem a ação só numa sub-área da fazenda 20.

async fn preparar(pool: &sqlx::PgPool) {
    sqlx::raw_sql(
        "INSERT INTO app.cargo_permissao (cargo_id, permissao_id) VALUES (42, 913), (45, 913);
         INSERT INTO app.pessoa (id, cpf, senha_hash) VALUES (38, 'removido:38', 'hash');
         INSERT INTO app.concessao (pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id) VALUES (38, 10, 20, 100, 42);
         INSERT INTO app.envio_camada (id, criado_por_id, empresa_id, fazenda_id, arquivo_temporario, hash_original,
                                       expira_em, criado_em, publicado_em, nome_original, tipo) VALUES
           (1001, 33, 10, 20, 'tmp/a', repeat('a', 64), now() + interval '1 day', now() - interval '3 hours', NULL, 'de-outro-autor.gpkg', 'GPKG'),
           (1002, 32, 10, 20, 'tmp/b', repeat('b', 64), now() + interval '1 day', now() - interval '2 hours', NULL, 'proprio.shp', 'SHP'),
           (1003, 32, 10, 20, 'tmp/c', repeat('c', 64), now() + interval '1 day', now() - interval '4 hours', now(), 'publicado.shp', 'SHP'),
           (1004, 32, 10, 20, 'tmp/d', repeat('d', 64), now() - interval '1 hour', now() - interval '5 hours', NULL, 'vencido.shp', 'SHP'),
           (1005, 32, 10, 21, 'tmp/e', repeat('e', 64), now() + interval '1 day', now() - interval '6 hours', NULL, 'outra-fazenda.shp', 'SHP');",
    )
    .execute(pool)
    .await
    .unwrap();
}

async fn pedir(app: &Router, cookie: Option<&str>, uri: &str) -> axum::response::Response {
    let mut pedido = Request::builder().method("GET").uri(uri);
    if let Some(cookie) = cookie {
        pedido = pedido.header(header::COOKIE, cookie);
    }
    app.clone()
        .oneshot(pedido.body(Body::empty()).unwrap())
        .await
        .unwrap()
}

async fn json_de(resposta: axum::response::Response) -> serde_json::Value {
    let corpo = to_bytes(resposta.into_body(), 1 << 20).await.unwrap();
    serde_json::from_slice(&corpo).unwrap()
}

const ROTA: &str = "/empresa/10/fazenda/20/pendencias-camadas";

#[tokio::test]
async fn feliz_lista_so_pendentes_nao_vencidas_da_fazenda_de_qualquer_autor() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    preparar(&pool).await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 32).await;
    let resposta = pedir(&app, Some(&cookie), ROTA).await;
    assert_eq!(resposta.status(), StatusCode::OK);
    assert_eq!(
        resposta.headers()[header::CACHE_CONTROL],
        "private, no-cache"
    );
    let corpo = json_de(resposta).await;
    // Sai só 1001 (de outro autor) e 1002 (própria), na ordem de criação. Publicado (1003), vencido (1004) e outra fazenda (1005) ficam de fora.
    assert_eq!(corpo["total"], 2, "{corpo}");
    assert_eq!(corpo["pagina"], 1);
    assert_eq!(corpo["total_paginas"], 1);
    let nomes: Vec<&str> = corpo["itens"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["nome_original"].as_str().unwrap())
        .collect();
    assert_eq!(nomes, ["de-outro-autor.gpkg", "proprio.shp"]);
    let texto = corpo.to_string();
    assert!(
        !texto.contains("tmp/") && !texto.contains("hash"),
        "caminho e hash não saem à lista"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn infeliz_acesso_negado_pendentes_recebe_o_mesmo_404_da_fazenda_inexistente() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    preparar(&pool).await;
    let app = common::app_catalogo(&pool).await;
    let cookie_32 = common::sessao_para(&pool, 32).await;
    let inexistente = pedir(
        &app,
        Some(&cookie_32),
        "/empresa/10/fazenda/999999/pendencias-camadas",
    )
    .await;
    assert_eq!(inexistente.status(), StatusCode::NOT_FOUND);
    let corpo_inexistente = to_bytes(inexistente.into_body(), 1024).await.unwrap();
    for (pessoa, requisito) in [
        (36, "outra empresa com a ação só na empresa 11"),
        (33, "Usuário sem publicar_camada"),
        (37, "pessoa sem ver na fazenda"),
        (38, "concessão só de sub-área"),
    ] {
        let cookie = common::sessao_para(&pool, pessoa).await;
        let negado = pedir(&app, Some(&cookie), ROTA).await;
        assert_eq!(negado.status(), StatusCode::NOT_FOUND, "{requisito}");
        let corpo = to_bytes(negado.into_body(), 1024).await.unwrap();
        assert_eq!(corpo, corpo_inexistente, "{requisito}");
        assert!(!String::from_utf8_lossy(&corpo).contains("de-outro-autor"));
    }
    let id_invalido = pedir(
        &app,
        Some(&cookie_32),
        "/empresa/abc/fazenda/20/pendencias-camadas",
    )
    .await;
    assert_eq!(
        id_invalido.status(),
        StatusCode::NOT_FOUND,
        "id fora do formato"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Alinhamento com o menu e a RLS: `publicar_camada` sem `ver` não recebe o link nem os dados (mesmo 404 da
// fazenda inexistente). O cargo 44 da fixture não tem `ver`; a permissão publicar_camada sozinha não abre a lista.
#[tokio::test]
async fn infeliz_publicar_camada_sem_ver_nao_lista_pendencias() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    preparar(&pool).await;
    sqlx::query("INSERT INTO app.cargo_permissao (cargo_id, permissao_id) VALUES (44, 913)")
        .execute(&pool)
        .await
        .unwrap();
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 37).await;
    let resposta = pedir(&app, Some(&cookie), ROTA).await;
    assert_eq!(resposta.status(), StatusCode::NOT_FOUND);
    let corpo = to_bytes(resposta.into_body(), 1024).await.unwrap();
    assert!(!String::from_utf8_lossy(&corpo).contains("de-outro-autor"));
    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Paridade Django: `publicar_camada` na fazenda inteira e `ver` só numa sub-área mostram o link no menu e os dados
// na lista. Antes da policy `envio_camada_publicar` (0030), a RLS exigia ver na fazenda inteira e a lista vinha vazia.
#[tokio::test]
async fn feliz_publicar_na_fazenda_com_ver_so_em_subarea_ve_link_e_dados() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    preparar(&pool).await;
    sqlx::raw_sql(
        "INSERT INTO app.pessoa (id, cpf, senha_hash) VALUES (39, 'removido:39', 'hash');
         INSERT INTO app.cargo (id, empresa_id, nome, nivel, base) VALUES (47, 10, 'Publica na fazenda', 2, 'tecnico');
         INSERT INTO app.cargo_permissao (cargo_id, permissao_id) VALUES (47, 913);
         INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id) VALUES
             (70, 39, 10, 20, NULL, 47),
             (71, 39, 10, 20, 100, 43);",
    )
    .execute(&pool)
    .await
    .unwrap();
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 39).await;
    let escopo = pedir(&app, Some(&cookie), "/escopo").await;
    assert_eq!(escopo.status(), StatusCode::OK);
    let json = json_de(escopo).await;
    assert_eq!(
        json["empresas"][0]["fazendas"][0]["menu"]["camadas_pendentes"], true,
        "{json}"
    );
    let resposta = pedir(&app, Some(&cookie), ROTA).await;
    assert_eq!(resposta.status(), StatusCode::OK);
    let corpo = json_de(resposta).await;
    assert_eq!(corpo["total"], 2, "quem vê o link vê os dados: {corpo}");
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn infeliz_acesso_negado_pendentes_sem_sessao_vai_ao_login() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    preparar(&pool).await;
    let app = common::app_catalogo(&pool).await;
    let resposta = pedir(&app, None, ROTA).await;
    assert_eq!(resposta.status(), StatusCode::FOUND);
    assert!(
        resposta.headers()[header::LOCATION]
            .to_str()
            .unwrap()
            .starts_with("/entrar")
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn pendentes_paginacao_no_servidor_com_pagina_invalida_cai_em_pagina_servivel() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    preparar(&pool).await;
    sqlx::query(
        "INSERT INTO app.envio_camada (criado_por_id, empresa_id, fazenda_id, arquivo_temporario, hash_original, expira_em, criado_em, nome_original)
         SELECT 32, 10, 20, 'tmp/lote', repeat('f', 64), now() + interval '1 day', now() - interval '1 hour' + (g * interval '1 second'), 'lote-' || g
         FROM generate_series(1, 25) g",
    )
    .execute(&pool)
    .await
    .unwrap();
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 32).await;
    // 27 pendentes (2 + 25): 25 na página 1 e 2 na página 2.
    let pagina_2 = json_de(pedir(&app, Some(&cookie), &format!("{ROTA}?pagina=2")).await).await;
    assert_eq!(pagina_2["total"], 27);
    assert_eq!(pagina_2["total_paginas"], 2);
    assert_eq!(pagina_2["itens"].as_array().unwrap().len(), 2);
    let alem = json_de(pedir(&app, Some(&cookie), &format!("{ROTA}?pagina=99")).await).await;
    assert_eq!(alem["pagina"], 2, "além do fim vai para a última");
    let texto = json_de(pedir(&app, Some(&cookie), &format!("{ROTA}?pagina=abc")).await).await;
    assert_eq!(texto["pagina"], 1, "não numérica vira 1");
    assert_eq!(texto["itens"].as_array().unwrap().len(), 25);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Formato do molde de 0015: `YYYY-MM-DDTHH:MM:SSZ`, 20 caracteres, em UTC.
fn data_utc_valida(texto: &str) -> bool {
    let bytes = texto.as_bytes();
    bytes.len() == 20
        && bytes.iter().enumerate().all(|(i, b)| match i {
            4 | 7 => *b == b'-',
            10 => *b == b'T',
            13 | 16 => *b == b':',
            19 => *b == b'Z',
            _ => b.is_ascii_digit(),
        })
}

#[tokio::test]
async fn pendentes_lista_traz_criado_por_e_datas_no_formato_utc() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    preparar(&pool).await;
    sqlx::query("UPDATE app.pessoa SET nome = '  Autora Sintetica  ' WHERE id = 33")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("UPDATE app.pessoa SET nome = '   ' WHERE id = 32")
        .execute(&pool)
        .await
        .unwrap();
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 32).await;
    let corpo = json_de(pedir(&app, Some(&cookie), ROTA).await).await;
    let itens = corpo["itens"].as_array().unwrap();
    // 1001 é de 33 (nome com espaços nas bordas, aparado); 1002 é de 32 (só espaços, vira null).
    assert_eq!(itens[0]["criado_por"], "Autora Sintetica", "{corpo}");
    assert!(itens[1]["criado_por"].is_null(), "{corpo}");
    for item in itens {
        let criado = item["criado_em"].as_str().unwrap();
        let expira = item["expira_em"].as_str().unwrap();
        assert!(
            data_utc_valida(criado),
            "criado_em fora do formato: {criado}"
        );
        assert!(
            data_utc_valida(expira),
            "expira_em fora do formato: {expira}"
        );
    }
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn pendentes_fazenda_arquivada_nao_tem_pendencia() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    preparar(&pool).await;
    sqlx::query(
        "UPDATE app.fazenda SET arquivada_em = now(), arquivada_por_id = 30, arquivamento = gen_random_uuid() WHERE id = 20",
    )
        .execute(&pool)
        .await
        .unwrap();
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 32).await;
    let corpo = json_de(pedir(&app, Some(&cookie), ROTA).await).await;
    assert_eq!(corpo["total"], 0, "{corpo}");
    assert_eq!(corpo["itens"].as_array().unwrap().len(), 0);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn pendentes_empresa_arquivada_nao_tem_pendencia() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    preparar(&pool).await;
    sqlx::query(
        "UPDATE app.empresa SET arquivada_em = now(), arquivada_por_id = 30, arquivamento = gen_random_uuid() WHERE id = 10",
    )
        .execute(&pool)
        .await
        .unwrap();
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 32).await;
    let resposta = pedir(&app, Some(&cookie), ROTA).await;
    let status = resposta.status();
    let corpo = json_de(resposta).await;
    assert_eq!(status, StatusCode::OK, "{corpo}");
    assert_eq!(corpo["total"], 0, "{corpo}");
    assert_eq!(corpo["itens"].as_array().unwrap().len(), 0);
    common::limpar(&base, &nome).await;
    pool.close().await;
}
