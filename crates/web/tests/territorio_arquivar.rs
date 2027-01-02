//! Rotas de arquivar/desarquivar e seção Arquivadas (spec 022 Fase 3, T3.3 e T3.5): confirmação com efeitos,
//! conflito 409 quando os efeitos mudam, cascata, leitura de arquivado por URL direta, negação de escrita em
//! arquivado, seção Arquivadas paginada no servidor e negativos de acesso (D063: 404 byte a byte).
mod common;

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use serde_json::Value;
use sqlx::PgPool;
use tower::ServiceExt;

const ORIGEM: &str = "https://exemplo.test";
const LIMITE: usize = 256 * 1024;
const ADMIN: i64 = 30;
const CURADOR: i64 = 31;
const OUTRA_EMPRESA: i64 = 36;
const SEM_VER: i64 = 35;

async fn banco() -> (PgPool, String, String) {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    // O fixture só dá `ver` aos cargos; a Fase 3 precisa da permissão de arquivar/desarquivar no cargo base e de
    // concessão da empresa inteira para a pessoa 30 (o fixture tem concessão por fazenda).
    sqlx::raw_sql(
        "INSERT INTO app.cargo_permissao (cargo_id, permissao_id)
             SELECT c.id, p.id FROM (VALUES (40), (45)) AS c(id)
             CROSS JOIN app.permissao p WHERE p.chave IN ('arquivar', 'desarquivar', 'renomear')
             ON CONFLICT DO NOTHING;
         INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id)
             VALUES (69, 30, 10, NULL, NULL, 40) ON CONFLICT DO NOTHING;",
    )
    .execute(&pool)
    .await
    .unwrap();
    (pool, base, nome)
}

async fn app_rls(pool: &PgPool, base: &str, nome: &str) -> Router {
    web::roteador_com_segredo(
        common::smtp::pool_como_app(base, nome).await,
        common::chave_teste(),
        ORIGEM,
        false,
        common::banco_apoio::segredo(pool).await,
    )
}

async fn requisitar(
    app: &Router,
    cookie: Option<&str>,
    uri: &str,
) -> (StatusCode, Vec<u8>, axum::http::HeaderMap) {
    let mut pedido = Request::builder()
        .method("GET")
        .uri(uri)
        .header(header::ACCEPT, "application/json");
    if let Some(cookie) = cookie {
        pedido = pedido.header(header::COOKIE, cookie);
    }
    let resposta = app
        .clone()
        .oneshot(pedido.body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = resposta.status();
    let cabecalhos = resposta.headers().clone();
    let corpo = to_bytes(resposta.into_body(), LIMITE)
        .await
        .unwrap()
        .to_vec();
    (status, corpo, cabecalhos)
}

async fn sessao_e_token(app: &Router, pool: &PgPool, pessoa: i64) -> (String, String) {
    let cookie = common::sessao_para(pool, pessoa).await;
    let resposta = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/entrar")
                .header(header::ACCEPT, "application/json")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let corpo = to_bytes(resposta.into_body(), 64 * 1024).await.unwrap();
    let token = common::token_do_json(core::str::from_utf8(&corpo).unwrap());
    (cookie, token)
}

async fn mutar(
    app: &Router,
    uri: &str,
    cookie: Option<&str>,
    token: Option<&str>,
    corpo: &str,
) -> (StatusCode, Vec<u8>) {
    let mut pedido = Request::builder()
        .method("POST")
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_LENGTH, corpo.len().to_string())
        .header(header::ORIGIN, ORIGEM);
    if let Some(cookie) = cookie {
        pedido = pedido.header(header::COOKIE, cookie);
    }
    if let Some(token) = token {
        pedido = pedido.header("x-csrf-token", token);
    }
    let resposta = app
        .clone()
        .oneshot(pedido.body(Body::from(corpo.to_owned())).unwrap())
        .await
        .unwrap();
    let status = resposta.status();
    let bytes = to_bytes(resposta.into_body(), LIMITE)
        .await
        .unwrap()
        .to_vec();
    (status, bytes)
}

async fn mutar_como(
    app: &Router,
    pool: &PgPool,
    pessoa: i64,
    uri: &str,
    corpo: &str,
) -> (StatusCode, Vec<u8>) {
    let (cookie, token) = sessao_e_token(app, pool, pessoa).await;
    mutar(app, uri, Some(&cookie), Some(&token), corpo).await
}

async fn json_quando_ok(app: &Router, cookie: &str, uri: &str) -> Value {
    let (status, corpo, cabecalhos) = requisitar(app, Some(cookie), uri).await;
    assert_eq!(
        status,
        StatusCode::OK,
        "{uri}: {}",
        String::from_utf8_lossy(&corpo)
    );
    assert_eq!(
        cabecalhos[header::CACHE_CONTROL],
        "private, no-cache",
        "{uri}"
    );
    assert_eq!(cabecalhos[header::VARY], "Cookie", "{uri}");
    serde_json::from_slice(&corpo).unwrap()
}

async fn contagens(pool: &PgPool) -> (i64, i64, i64) {
    sqlx::query_as(
        "SELECT (SELECT count(*) FROM app.empresa WHERE arquivada_em IS NOT NULL),
                (SELECT count(*) FROM app.fazenda WHERE arquivada_em IS NOT NULL),
                (SELECT count(*) FROM app.sub_area WHERE arquivada_em IS NOT NULL)",
    )
    .fetch_one(pool)
    .await
    .unwrap()
}

#[tokio::test]
#[allow(clippy::too_many_lines)] // fluxo HTTP completo e negativos no mesmo cenário
async fn confirmar_arquivar_fazenda_conflito_409_arquiva_cascata_e_lista_arquivadas() {
    let (pool, base, nome) = banco().await;
    let app = app_rls(&pool, &base, &nome).await;
    let (cookie, _) = sessao_e_token(&app, &pool, ADMIN).await;

    let confirmacao = json_quando_ok(&app, &cookie, "/fazenda/20/arquivar/dados").await;
    assert_eq!(
        confirmacao,
        serde_json::json!({
            "id": 20,
            "nome": "Fazenda Sintetica A",
            "tipo": "Fazenda",
            "arquivada": false,
            "efeitos": {"fazendas": 0, "sub_areas": 4, "convites": 0}
        })
    );
    assert_eq!(contagens(&pool).await, (0, 0, 0), "GET não arquiva");

    // Efeitos mudados: o POST com a contagem antiga recusa com 409 e nada muda.
    let (status, corpo) = mutar_como(
        &app,
        &pool,
        ADMIN,
        "/fazenda/20/arquivar",
        r#"{"efeitos":[0,0,0]}"#,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CONFLICT,
        "{}",
        String::from_utf8_lossy(&corpo)
    );
    let erro: Value = serde_json::from_slice(&corpo).unwrap();
    assert_eq!(erro["erro"], "efeitos_mudaram");
    assert_eq!(contagens(&pool).await, (0, 0, 0));

    // Entrada malformada ou negativa é 400 e não arquiva.
    for corpo in [
        r#"{}"#,
        r#"{"efeitos":[0,4]}"#,
        r#"{"efeitos":[-1,4,0]}"#,
        r#"{"extra":1,"efeitos":[0,4,0]}"#,
    ] {
        let (status, _) = mutar_como(&app, &pool, ADMIN, "/fazenda/20/arquivar", corpo).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{corpo}");
    }
    assert_eq!(contagens(&pool).await, (0, 0, 0));

    let (status, corpo) = mutar_como(
        &app,
        &pool,
        ADMIN,
        "/fazenda/20/arquivar",
        r#"{"efeitos":[0,4,0]}"#,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "{}",
        String::from_utf8_lossy(&corpo)
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&corpo).unwrap()["arquivada"],
        true
    );
    assert_eq!(contagens(&pool).await, (0, 1, 4));

    // Seção Arquivadas: só a fazenda arquivada, com Desarquivar porque o servidor confirma a ação.
    let lista = json_quando_ok(&app, &cookie, "/arquivadas/dados?pagina=1").await;
    assert_eq!(lista["total"], 1);
    assert_eq!(lista["itens_por_pagina"], 25);
    assert_eq!(
        lista["itens"][0],
        serde_json::json!({
            "id": 20,
            "tipo": "Fazenda",
            "nome": "Fazenda Sintetica A",
            "empresa_id": 10,
            "fazenda_id": 20,
            "pode_desarquivar": true
        })
    );

    // Leitura do arquivado por URL direta segue permitida; a escrita em escopo arquivado é negada só por pode().
    let (status, corpo, _) = requisitar(&app, Some(&cookie), "/empresa/10/fazenda/20/arvore").await;
    assert_eq!(
        status,
        StatusCode::OK,
        "{}",
        String::from_utf8_lossy(&corpo)
    );
    let arvore: Value = serde_json::from_slice(&corpo).unwrap();
    let texto = serde_json::to_string(&arvore).unwrap();
    for nome in [
        "Subarea Sintetica Raiz",
        "Subarea Sintetica Filha",
        "Subarea Sintetica Neta",
        "Subarea Sintetica Sobrinha",
    ] {
        assert!(
            texto.contains(nome),
            "árvore mostra tudo na fazenda arquivada: {texto}"
        );
    }
    let (status, corpo) = mutar_como(
        &app,
        &pool,
        ADMIN,
        "/fazenda/20/renomear",
        r#"{"nome":"Nova","municipio":""}"#,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CONFLICT,
        "{}",
        String::from_utf8_lossy(&corpo)
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&corpo).unwrap()["erro"],
        "arquivado"
    );

    // Confirmação de desarquivar e o POST restauram.
    let confirmacao = json_quando_ok(&app, &cookie, "/fazenda/20/desarquivar/dados").await;
    assert_eq!(confirmacao["arquivada"], true);
    assert_eq!(confirmacao["nome"], "Fazenda Sintetica A");
    let (status, _) = mutar_como(&app, &pool, ADMIN, "/fazenda/20/desarquivar", "{}").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(contagens(&pool).await, (0, 0, 0));
    let lista = json_quando_ok(&app, &cookie, "/arquivadas/dados?pagina=1").await;
    assert_eq!(lista["total"], 0);
    assert_eq!(lista["itens"], serde_json::json!([]));

    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn arquivar_subarea_cascateia_e_painel_da_divisao_mostra_arquivadas_com_desarquivar() {
    let (pool, base, nome) = banco().await;
    let app = app_rls(&pool, &base, &nome).await;
    let (cookie, _) = sessao_e_token(&app, &pool, ADMIN).await;

    let confirmacao = json_quando_ok(&app, &cookie, "/sub-area/101/arquivar/dados").await;
    assert_eq!(
        confirmacao["efeitos"],
        serde_json::json!({"fazendas": 0, "sub_areas": 2, "convites": 0})
    );
    let (status, corpo) = mutar_como(
        &app,
        &pool,
        ADMIN,
        "/sub-area/101/arquivar",
        r#"{"efeitos":[0,2,0]}"#,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "{}",
        String::from_utf8_lossy(&corpo)
    );
    assert_eq!(contagens(&pool).await, (0, 0, 3));

    // Dados da sub-área arquivada: leitura segue; menu só oferece Desarquivar.
    let dados = json_quando_ok(&app, &cookie, "/empresa/10/fazenda/20/sub-area/101/dados").await;
    assert_eq!(dados["arquivada"], true);
    assert_eq!(
        dados["menu"],
        serde_json::json!({"cadastrar_dentro": false, "renomear": false, "arquivar": false, "desarquivar": true})
    );

    // Árvore da fazenda ativa: arquivadas 101, 102 e 103; só a raiz arquivada oferece Desarquivar.
    let arvore = json_quando_ok(&app, &cookie, "/empresa/10/fazenda/20/arvore").await;
    let arquivadas = arvore["arquivadas"].as_array().unwrap();
    assert_eq!(arquivadas.len(), 3, "{arvore}");
    let por_id: std::collections::HashMap<i64, bool> = arquivadas
        .iter()
        .map(|item| {
            (
                item["id"].as_i64().unwrap(),
                item["pode_desarquivar"].as_bool().unwrap(),
            )
        })
        .collect();
    assert_eq!(por_id.get(&101), Some(&true));
    assert_eq!(por_id.get(&102), Some(&false));
    assert_eq!(por_id.get(&103), Some(&false));

    let (status, _) = mutar_como(&app, &pool, ADMIN, "/sub-area/101/desarquivar", "{}").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(contagens(&pool).await, (0, 0, 0));
    let arvore = json_quando_ok(&app, &cookie, "/empresa/10/fazenda/20/arvore").await;
    assert_eq!(arvore["arquivadas"], serde_json::json!([]));

    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
#[allow(clippy::too_many_lines)] // fluxo HTTP completo e negativos no mesmo cenário
async fn arquivar_empresa_cascateia_e_arquivadas_mostra_empresa_e_fazendas_sem_desarquivar_filha() {
    let (pool, base, nome) = banco().await;
    let app = app_rls(&pool, &base, &nome).await;
    let (cookie, _) = sessao_e_token(&app, &pool, ADMIN).await;

    let (status, corpo) = mutar_como(
        &app,
        &pool,
        ADMIN,
        "/empresa/10/arquivar",
        r#"{"efeitos":[2,5,0]}"#,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "{}",
        String::from_utf8_lossy(&corpo)
    );
    assert_eq!(contagens(&pool).await, (1, 2, 5));

    // A empresa arquivada sai do escopo e entra em Arquivadas; as fazendas dela aparecem sem Desarquivar (ancestral).
    let (_, corpo, _) = requisitar(&app, Some(&cookie), "/escopo").await;
    let escopo: Value = serde_json::from_slice(&corpo).unwrap();
    assert_eq!(escopo["empresas"], serde_json::json!([]));
    let lista = json_quando_ok(&app, &cookie, "/arquivadas/dados?pagina=1").await;
    assert_eq!(lista["total"], 3);
    let itens = lista["itens"].as_array().unwrap();
    assert_eq!(itens.iter().filter(|i| i["tipo"] == "Empresa").count(), 1);
    assert_eq!(itens.iter().filter(|i| i["tipo"] == "Fazenda").count(), 2);
    let empresa = itens.iter().find(|i| i["tipo"] == "Empresa").unwrap();
    assert_eq!(empresa["pode_desarquivar"], true);
    for fazenda in itens.iter().filter(|i| i["tipo"] == "Fazenda") {
        assert_eq!(
            fazenda["pode_desarquivar"], false,
            "ancestral arquivado barra"
        );
    }

    // Desarquivar filha com ancestral arquivado é 400 ancestral_arquivado e não restaura.
    let (status, corpo) = mutar_como(&app, &pool, ADMIN, "/fazenda/20/desarquivar", "{}").await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "{}",
        String::from_utf8_lossy(&corpo)
    );
    let erro: Value = serde_json::from_slice(&corpo).unwrap();
    assert_eq!(erro["erro"], "ancestral_arquivado");
    assert_eq!(erro["mensagem"], "Desarquive o item de cima antes.");
    assert_eq!(contagens(&pool).await, (1, 2, 5));

    // Desarquivar o que não está arquivado é 400 nao_arquivado.
    let (status, corpo) = mutar_como(&app, &pool, ADMIN, "/empresa/10/desarquivar", "{}").await;
    assert_eq!(
        status,
        StatusCode::OK,
        "{}",
        String::from_utf8_lossy(&corpo)
    );
    assert_eq!(contagens(&pool).await, (0, 0, 0));
    let (status, corpo) = mutar_como(&app, &pool, ADMIN, "/empresa/10/desarquivar", "{}").await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "{}",
        String::from_utf8_lossy(&corpo)
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&corpo).unwrap()["erro"],
        "nao_arquivado"
    );

    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn arquivadas_pagina_em_25_e_normaliza_pagina_invalida() {
    let (pool, base, nome) = banco().await;
    for n in 0..30 {
        sqlx::query(
            "INSERT INTO app.fazenda (empresa_id, nome, municipio, arquivada_em, arquivada_por_id, arquivamento)
             VALUES (10, $1, '', now(), 30, gen_random_uuid())",
        )
        .bind(format!("Velha {n:02}"))
        .execute(&pool)
        .await
        .unwrap();
    }
    let app = app_rls(&pool, &base, &nome).await;
    let (cookie, _) = sessao_e_token(&app, &pool, ADMIN).await;

    let p1 = json_quando_ok(&app, &cookie, "/arquivadas/dados?pagina=1").await;
    assert_eq!(p1["total"], 30);
    assert_eq!(p1["itens"].as_array().unwrap().len(), 25);
    let p2 = json_quando_ok(&app, &cookie, "/arquivadas/dados?pagina=2").await;
    assert_eq!(p2["pagina"], 2);
    assert_eq!(p2["itens"].as_array().unwrap().len(), 5);
    assert_eq!(p2["itens"][0]["nome"], "Velha 25");
    // Página fora do intervalo cai na última; parâmetro não numérico cai na primeira.
    let alta = json_quando_ok(&app, &cookie, "/arquivadas/dados?pagina=999").await;
    assert_eq!(alta["pagina"], 2);
    let invalida = json_quando_ok(&app, &cookie, "/arquivadas/dados?pagina=abc").await;
    assert_eq!(invalida["pagina"], 1);

    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
#[allow(clippy::too_many_lines)] // fluxo HTTP completo e negativos no mesmo cenário
async fn negativos_de_acesso_csrf_outra_empresa_e_id_hostil() {
    let (pool, base, nome) = banco().await;
    let app = app_rls(&pool, &base, &nome).await;

    // Sem sessão: GET e POST vão ao login; nada executa.
    for uri in [
        "/fazenda/20/arquivar/dados",
        "/arquivadas/dados?pagina=1",
        "/empresa/10/fazenda/20/arvore",
    ] {
        let (status, _, cabecalhos) = requisitar(&app, None, uri).await;
        assert_eq!(status, StatusCode::FOUND, "{uri}");
        assert!(
            cabecalhos[header::LOCATION]
                .to_str()
                .unwrap()
                .contains("/entrar"),
            "{uri}"
        );
    }
    // POST sem sessão e sem token CSRF é barrado antes pela camada de CSRF (403); sem arquivar.
    let (status, _) = mutar(
        &app,
        "/fazenda/20/arquivar",
        None,
        None,
        r#"{"efeitos":[0,4,0]}"#,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // Sem CSRF: 403 e nada arquivado.
    let (cookie, _) = sessao_e_token(&app, &pool, ADMIN).await;
    let (status, _) = mutar(
        &app,
        "/fazenda/20/arquivar",
        Some(&cookie),
        None,
        r#"{"efeitos":[0,4,0]}"#,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(contagens(&pool).await, (0, 0, 0));

    // Outra empresa e id inexistente dão o mesmo 404 byte a byte; sem ver também.
    let (cookie_outra, token_outra) = sessao_e_token(&app, &pool, OUTRA_EMPRESA).await;
    let (status, corpo_inexistente, _) =
        requisitar(&app, Some(&cookie), "/fazenda/999999/arquivar/dados").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    for (quem_cookie, uri) in [
        (cookie_outra.as_str(), "/fazenda/20/arquivar/dados"),
        (cookie.as_str(), "/fazenda/999999/arquivar/dados"),
    ] {
        let (status, corpo, _) = requisitar(&app, Some(quem_cookie), uri).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{uri}");
        assert_eq!(corpo, corpo_inexistente, "{uri}");
    }
    for id in ["abc", "0", "-1", "%00"] {
        let uri = format!("/fazenda/{id}/arquivar/dados");
        let (status, corpo, _) = requisitar(&app, Some(&cookie), &uri).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{uri}");
        assert_eq!(corpo, corpo_inexistente, "{uri}");
    }

    // Sem a ação de arquivar (Curador/Usuário só têm ver no fixture) e sem ver: 404 igual.
    for pessoa in [CURADOR, SEM_VER] {
        let (cookie_pessoa, token) = sessao_e_token(&app, &pool, pessoa).await;
        let (status, corpo, _) =
            requisitar(&app, Some(&cookie_pessoa), "/fazenda/20/arquivar/dados").await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{pessoa}");
        assert_eq!(corpo, corpo_inexistente, "{pessoa}");
        let (status, corpo) = mutar(
            &app,
            "/fazenda/20/arquivar",
            Some(&cookie_pessoa),
            Some(&token),
            r#"{"efeitos":[0,4,0]}"#,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{pessoa}");
        assert_eq!(corpo, corpo_inexistente, "{pessoa}");
    }
    // Pessoa de outra empresa com arquivar no próprio cargo (cargo 45) não alcança a fazenda 20.
    let (status, corpo) = mutar(
        &app,
        "/fazenda/20/arquivar",
        Some(&cookie_outra),
        Some(&token_outra),
        r#"{"efeitos":[0,4,0]}"#,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(corpo, corpo_inexistente);
    assert_eq!(contagens(&pool).await, (0, 0, 0));

    // Arquivadas de outra empresa não mostram a arquivada da empresa 10.
    let (cookie_admin, _) = sessao_e_token(&app, &pool, ADMIN).await;
    let (status, corpo) = mutar_como(
        &app,
        &pool,
        ADMIN,
        "/fazenda/20/arquivar",
        r#"{"efeitos":[0,4,0]}"#,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "{}",
        String::from_utf8_lossy(&corpo)
    );
    let (_, corpo_outra, _) =
        requisitar(&app, Some(&cookie_outra), "/arquivadas/dados?pagina=1").await;
    let lista_outra: Value = serde_json::from_slice(&corpo_outra).unwrap();
    assert_eq!(lista_outra["total"], 0, "{lista_outra}");
    assert!(!String::from_utf8_lossy(&corpo_outra).contains("Fazenda Sintetica A"));
    let lista_admin = json_quando_ok(&app, &cookie_admin, "/arquivadas/dados?pagina=1").await;
    assert_eq!(lista_admin["total"], 1);

    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn confirmacao_de_desarquivar_nao_usa_perigo_e_retorna_erro_de_dominio() {
    let (pool, base, nome) = banco().await;
    let app = app_rls(&pool, &base, &nome).await;
    let (cookie, _) = sessao_e_token(&app, &pool, ADMIN).await;

    // GET de desarquivar de item ativo ainda devolve a confirmação (quem recusa é o POST, como no Django).
    let confirmacao = json_quando_ok(&app, &cookie, "/empresa/10/desarquivar/dados").await;
    assert_eq!(confirmacao["arquivada"], false);
    let (status, corpo) = mutar_como(&app, &pool, ADMIN, "/empresa/10/desarquivar", "{}").await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "{}",
        String::from_utf8_lossy(&corpo)
    );
    let erro: Value = serde_json::from_slice(&corpo).unwrap();
    assert_eq!(erro["erro"], "nao_arquivado");
    assert_eq!(erro["mensagem"], "O item não está arquivado.");

    common::limpar(&base, &nome).await;
    pool.close().await;
}
