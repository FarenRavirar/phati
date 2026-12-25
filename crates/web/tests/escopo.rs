mod common;

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
    response::Response,
};
use tower::ServiceExt;

async fn requisitar(
    app: &Router,
    cookie: Option<&str>,
    accept: Option<&str>,
    uri: &str,
) -> Response {
    let mut pedido = Request::builder().method("GET").uri(uri);
    if let Some(cookie) = cookie {
        pedido = pedido.header(header::COOKIE, cookie);
    }
    if let Some(accept) = accept {
        pedido = pedido.header(header::ACCEPT, accept);
    }
    app.clone()
        .oneshot(pedido.body(Body::empty()).unwrap())
        .await
        .unwrap()
}

async fn corpo_de(resposta: Response) -> (StatusCode, Vec<u8>) {
    let status = resposta.status();
    let corpo = to_bytes(resposta.into_body(), 256 * 1024).await.unwrap();
    (status, corpo.to_vec())
}

// Pessoa 30 tem concessão só na empresa 10 (fazendas 20 e 21); pessoa 36 só na empresa 11 (fazenda 22).
#[tokio::test]
async fn escopo_lista_so_a_empresa_e_as_fazendas_da_pessoa() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;

    let (status, corpo) =
        corpo_de(requisitar(&app, Some(&cookie), Some("application/json"), "/escopo").await).await;
    assert_eq!(status, StatusCode::OK);
    let json: serde_json::Value = serde_json::from_slice(&corpo).unwrap();
    let empresas = json["empresas"].as_array().unwrap();
    assert_eq!(empresas.len(), 1, "{json}");
    assert_eq!(empresas[0]["id"], 10);
    let fazendas: Vec<i64> = empresas[0]["fazendas"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f["id"].as_i64().unwrap())
        .collect();
    assert_eq!(fazendas, vec![20, 21]);
    assert!(!String::from_utf8_lossy(&corpo).contains("Outra Empresa Sintetica"));

    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Negativo: a empresa 11 e a fazenda 22 não aparecem para quem não tem concessão nelas.
#[tokio::test]
async fn escopo_de_outra_empresa_nao_mostra_empresa_sem_concessao() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 36).await;

    let (status, corpo) =
        corpo_de(requisitar(&app, Some(&cookie), Some("application/json"), "/escopo").await).await;
    assert_eq!(status, StatusCode::OK);
    let json: serde_json::Value = serde_json::from_slice(&corpo).unwrap();
    let ids: Vec<i64> = json["empresas"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["id"].as_i64().unwrap())
        .collect();
    assert_eq!(ids, vec![11], "{json}");

    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Regressão (Django `seletor_da_pessoa`, empresas_autorizadas sem `arquivadas`): empresa arquivada sai do seletor,
// com as fazendas dela; a empresa ativa da mesma pessoa continua. Arquivar usa o superusuário, como no catálogo.
#[tokio::test]
async fn empresa_arquivada_sai_do_escopo_e_a_ativa_continua() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    sqlx::raw_sql(
        "UPDATE app.empresa SET arquivada_em = now(), arquivada_por_id = 30, arquivamento = gen_random_uuid()
            WHERE id = 10",
    )
    .execute(&pool)
    .await
    .unwrap();
    // Pessoa 30 só tem a empresa 10 e as fazendas dela: com a empresa arquivada, o seletor fica vazio.
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;
    let (status, corpo) =
        corpo_de(requisitar(&app, Some(&cookie), Some("application/json"), "/escopo").await).await;
    assert_eq!(status, StatusCode::OK);
    let json: serde_json::Value = serde_json::from_slice(&corpo).unwrap();
    assert_eq!(json["empresas"], serde_json::json!([]), "{json}");

    // Controle: a pessoa 36 segue com a empresa 11 ativa, e ela aparece.
    let outra = common::sessao_para(&pool, 36).await;
    let (_, corpo) =
        corpo_de(requisitar(&app, Some(&outra), Some("application/json"), "/escopo").await).await;
    let json: serde_json::Value = serde_json::from_slice(&corpo).unwrap();
    assert_eq!(json["empresas"][0]["id"], 11, "{json}");

    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Negativo: sem sessão, o escopo não entrega dado; a resposta é o login, nunca a lista.
#[tokio::test]
async fn escopo_sem_sessao_nao_entrega_lista() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;

    let resposta = requisitar(&app, None, Some("application/json"), "/escopo").await;
    let (status, corpo) = corpo_de(resposta).await;
    assert_ne!(status, StatusCode::OK);
    assert!(!String::from_utf8_lossy(&corpo).contains("empresas"));

    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Decisão do mantenedor (2026-12-23): empresa com acesso e sem fazenda visível aparece no seletor, com a lista vazia.
// Aqui a fazenda 22 da empresa 11 (única da pessoa 36) é arquivada: a empresa continua visível pela concessão.
#[tokio::test]
async fn empresa_com_acesso_e_sem_fazenda_visivel_aparece_com_lista_vazia() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    sqlx::query("UPDATE app.fazenda SET arquivada_em = now(), arquivada_por_id = 30, arquivamento = gen_random_uuid() WHERE id = 22")
        .execute(&pool)
        .await
        .unwrap();
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 36).await;

    let (status, corpo) =
        corpo_de(requisitar(&app, Some(&cookie), Some("application/json"), "/escopo").await).await;
    assert_eq!(status, StatusCode::OK);
    let json: serde_json::Value = serde_json::from_slice(&corpo).unwrap();
    let empresas = json["empresas"].as_array().unwrap();
    assert_eq!(empresas.len(), 1, "{json}");
    assert_eq!(empresas[0]["id"], 11);
    assert_eq!(empresas[0]["fazendas"], serde_json::json!([]), "{json}");

    common::limpar(&base, &nome).await;
    pool.close().await;
}

/// Escopo é dado por pessoa: `private, no-cache` e `Vary: Cookie`, como busca e tile.
#[tokio::test]
async fn escopo_responde_privado_e_varia_por_cookie() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;

    let resposta = requisitar(&app, Some(&cookie), Some("application/json"), "/escopo").await;
    assert_eq!(resposta.status(), StatusCode::OK);
    assert_eq!(
        resposta.headers()[header::CACHE_CONTROL],
        "private, no-cache"
    );
    assert_eq!(resposta.headers()[header::VARY], "Cookie");

    common::limpar(&base, &nome).await;
    pool.close().await;
}
