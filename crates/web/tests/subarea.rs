mod common;

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
    response::Response,
};
use serde_json::Value;
use std::fs;
use tower::ServiceExt;
use web::roteador_com_camadas;

// A meta CSP é obrigatória no build (estatico.rs lê a política dela); a fixture segue o formato do build.
const CASCA_FIXTURE: &str = "<!doctype html><title>GeoPortal mapa</title><meta http-equiv=\"content-security-policy\" content=\"default-src 'self'; img-src 'self' data: blob:; script-src 'self' 'sha256-fixture'\"><div id=\"casca-subarea\"></div>";

async fn requisitar(app: &Router, cookie: Option<&str>, uri: &str) -> Response {
    let mut pedido = Request::builder().method("GET").uri(uri);
    if let Some(cookie) = cookie {
        pedido = pedido.header(header::COOKIE, cookie);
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

async fn json_de(resposta: Response) -> (StatusCode, Value) {
    let (status, corpo) = corpo_de(resposta).await;
    (
        status,
        serde_json::from_slice(&corpo).unwrap_or(Value::Null),
    )
}

async fn app_com_casca(pool: &sqlx::PgPool, nome: &str) -> (Router, std::path::PathBuf) {
    let dir = std::env::temp_dir().join(format!("phati-subarea-{nome}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("spa.html"), CASCA_FIXTURE).unwrap();
    let segredo = common::banco_apoio::segredo(pool).await;
    let app = roteador_com_camadas(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        false,
        segredo,
        None,
        Some(dir.clone()),
    );
    (app, dir)
}

/// Profundidade de uma árvore JSON: 0 para lista vazia, 1 para nós sem filhos, e assim por diante.
fn profundidade(nos: &Value) -> usize {
    let Some(lista) = nos.as_array() else {
        return 0;
    };
    if lista.is_empty() {
        return 0;
    }
    1 + lista
        .iter()
        .map(|no| profundidade(&no["filhos"]))
        .max()
        .unwrap_or(0)
}

#[tokio::test]
async fn sub_area_sem_sessao_redireciona_ao_entrar() {
    let pool = sqlx::PgPool::connect_lazy("postgres://app@127.0.0.1:1/phati_teste").unwrap();
    let app = web::roteador_com_segredo(
        pool,
        common::chave_teste(),
        "http://127.0.0.1:30001",
        false,
        vec![0; 32],
    );
    for uri in [
        "/empresa/10/fazenda/20/sub-area/101",
        "/empresa/10/fazenda/20/sub-area/101/dados",
    ] {
        let resposta = requisitar(&app, None, uri).await;
        assert_eq!(resposta.status(), StatusCode::FOUND, "{uri}");
        assert!(
            resposta.headers()["location"]
                .to_str()
                .unwrap()
                .contains("/entrar")
        );
    }
}

#[tokio::test]
async fn dados_da_sub_area_trazem_nivel_e_a_arvore_dentro_dela() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;

    let (status, corpo) = json_de(
        requisitar(
            &app,
            Some(&cookie),
            "/empresa/10/fazenda/20/sub-area/101/dados",
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{corpo}");
    assert_eq!(corpo["id"], 101);
    assert_eq!(corpo["nome"], "Subarea Sintetica Filha");
    assert_eq!(corpo["nivel"], 2);
    assert_eq!(corpo["pai_id"], 100);
    assert_eq!(corpo["arquivada"], false);
    assert!(corpo.get("nome_nivel").is_some(), "{corpo}");
    // Dentro da 101 (nível 2): a 102 e a 103 são irmãs de nível 3, folhas (teto de 3 níveis, D069).
    assert_eq!(corpo["arvore"][0]["id"], 102, "{corpo}");
    assert_eq!(corpo["arvore"][0]["nivel"], 3, "{corpo}");
    assert_eq!(corpo["arvore"][1]["id"], 103, "{corpo}");
    assert_eq!(corpo["arvore"][1]["nivel"], 3, "{corpo}");
    assert_eq!(profundidade(&corpo["arvore"]), 1, "{corpo}");

    // A profundidade de 3 níveis aparece a partir da raiz 100: 100 → 101 → 102.
    let (status, raiz) = json_de(
        requisitar(
            &app,
            Some(&cookie),
            "/empresa/10/fazenda/20/sub-area/100/dados",
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{raiz}");
    assert_eq!(raiz["arvore"][0]["id"], 101, "{raiz}");
    assert_eq!(raiz["arvore"][0]["filhos"][0]["id"], 102, "{raiz}");
    assert_eq!(raiz["arvore"][0]["filhos"][0]["nivel"], 3, "{raiz}");
    assert_eq!(profundidade(&raiz["arvore"]), 2, "{raiz}");

    let (status, folha) = json_de(
        requisitar(
            &app,
            Some(&cookie),
            "/empresa/10/fazenda/20/sub-area/103/dados",
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{folha}");
    assert_eq!(folha["arvore"], serde_json::json!([]), "{folha}");
    common::limpar(&base, &nome).await;
    pool.close().await;
}

/// Quem tem concessão só na sub-área 101 (nível gravado 2): a raiz 100 não é vista, mas o nível continua 2.
#[tokio::test]
async fn nivel_da_sub_area_e_o_gravado_mesmo_sem_ver_o_ancestral() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    sqlx::query("INSERT INTO app.pessoa (id, cpf, senha_hash) VALUES (39, 'removido:39', 'hash')")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id)
         VALUES (68, 39, 10, 20, 101, 40)",
    )
    .execute(&pool)
    .await
    .unwrap();
    let cookie = common::sessao_para(&pool, 39).await;

    let (status, corpo) = json_de(
        requisitar(
            &app,
            Some(&cookie),
            "/empresa/10/fazenda/20/sub-area/101/dados",
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{corpo}");
    assert_eq!(
        corpo["nivel"], 2,
        "nível gravado, não a contagem de ancestrais visíveis: {corpo}"
    );

    let (status, arvore) =
        json_de(requisitar(&app, Some(&cookie), "/empresa/10/fazenda/20/arvore").await).await;
    assert_eq!(status, StatusCode::OK, "{arvore}");
    assert_eq!(arvore["arvore"][0]["id"], 101, "{arvore}");
    assert_eq!(arvore["arvore"][0]["nivel"], 2, "{arvore}");
    assert_eq!(arvore["arvore"][0]["filhos"][0]["nivel"], 3, "{arvore}");
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn sub_area_de_outra_fazenda_ou_empresa_ou_sem_concessao_e_404_igual_ao_inexistente() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;
    let (_, inexistente) = corpo_de(
        requisitar(
            &app,
            Some(&cookie),
            "/empresa/10/fazenda/20/sub-area/999999/dados",
        )
        .await,
    )
    .await;

    // 104 existe, mas é da fazenda 21: pela fazenda 20 não aparece, nem na casca nem no JSON.
    for uri in [
        "/empresa/10/fazenda/20/sub-area/104/dados",
        "/empresa/10/fazenda/20/sub-area/104",
    ] {
        let (status, corpo) = corpo_de(requisitar(&app, Some(&cookie), uri).await).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{uri}");
        assert_eq!(corpo, inexistente, "{uri}");
    }

    // Pessoa 36 é de outra empresa (11): a sub-área 101 da empresa 10 não existe para ela.
    let outra = common::sessao_para(&pool, 36).await;
    let (status, corpo) = corpo_de(
        requisitar(
            &app,
            Some(&outra),
            "/empresa/10/fazenda/20/sub-area/101/dados",
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(corpo, inexistente);

    // Pessoa 35 não tem concessão nenhuma.
    let sem = common::sessao_para(&pool, 35).await;
    let (status, corpo) = corpo_de(
        requisitar(
            &app,
            Some(&sem),
            "/empresa/10/fazenda/20/sub-area/101/dados",
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(corpo, inexistente);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn ids_fora_da_forma_viram_404() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;
    for uri in [
        "/empresa/10/fazenda/20/sub-area/abc/dados",
        "/empresa/10/fazenda/20/sub-area/-1/dados",
        "/empresa/10/fazenda/20/sub-area/0/dados",
        "/empresa/10/fazenda/20/sub-area/%00/dados",
    ] {
        let (status, _) = corpo_de(requisitar(&app, Some(&cookie), uri).await).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{uri}");
    }
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn pagina_da_sub_area_entrega_a_casca_e_404_com_a_mesma_casca() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let (app, dir) = app_com_casca(&pool, "casca").await;
    let cookie = common::sessao_para(&pool, 30).await;
    let (status, corpo) =
        corpo_de(requisitar(&app, Some(&cookie), "/empresa/10/fazenda/20/sub-area/101").await)
            .await;
    assert_eq!(status, StatusCode::OK);
    assert!(String::from_utf8_lossy(&corpo).contains("casca-subarea"));
    // Fora do alcance sai a mesma casca com 404: a página mostra o 404 do Django dela, e não a página fixa de erro.
    let (status, corpo) =
        corpo_de(requisitar(&app, Some(&cookie), "/empresa/10/fazenda/20/sub-area/104").await)
            .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(String::from_utf8_lossy(&corpo).contains("casca-subarea"));
    fs::remove_dir_all(dir).unwrap();
    common::limpar(&base, &nome).await;
    pool.close().await;
}

/// JSON da sub-área é dado por pessoa: `private, no-cache` e `Vary: Cookie`.
#[tokio::test]
async fn dados_da_sub_area_respondem_privados_e_variam_por_cookie() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;

    let resposta = requisitar(
        &app,
        Some(&cookie),
        "/empresa/10/fazenda/20/sub-area/101/dados",
    )
    .await;
    assert_eq!(resposta.status(), StatusCode::OK);
    assert_eq!(
        resposta.headers()[header::CACHE_CONTROL],
        "private, no-cache"
    );
    assert_eq!(resposta.headers()[header::VARY], "Cookie");

    common::limpar(&base, &nome).await;
    pool.close().await;
}

async fn dados_com_menu(app: &Router, cookie: &str, id: i64) -> Value {
    let (status, corpo) = json_de(
        requisitar(
            app,
            Some(cookie),
            &format!("/empresa/10/fazenda/20/sub-area/{id}/dados"),
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{corpo}");
    corpo
}

/// Pessoa com `criar_sub_area` só na sub-área 101 (nível 2): a página dela oferece "Cadastrar dentro desta"
/// (Django `test_quem_so_cria_sub_area_ve_cadastrar_dentro...`, territorio_paginas.py:70). Nível 3 não oferece.
#[tokio::test]
async fn menu_cadastrar_dentro_vem_da_permissao_efetiva_na_sub_area_e_do_nivel() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    sqlx::raw_sql(
        "INSERT INTO app.pessoa (id, cpf, senha_hash) VALUES (38, 'removido:38', 'hash');
         INSERT INTO app.cargo (id, empresa_id, nome, nivel, base)
             VALUES (46, 10, 'So cria sub-area sintetico', 2, 'tecnico');
         INSERT INTO app.cargo_permissao (cargo_id, permissao_id)
             SELECT 46, id FROM app.permissao WHERE chave IN ('ver', 'criar_sub_area');
         INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id)
             VALUES (70, 38, 10, 20, 101, 46);",
    )
    .execute(&pool)
    .await
    .unwrap();
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 38).await;

    let corpo = dados_com_menu(&app, &cookie, 101).await;
    assert_eq!(
        corpo["menu"]["cadastrar_dentro"], true,
        "só cria na 101: a página dela oferece Cadastrar dentro desta: {corpo}"
    );
    let folha = dados_com_menu(&app, &cookie, 102).await;
    assert_eq!(
        folha["menu"]["cadastrar_dentro"], false,
        "nível 3 não tem filha (NIVEL_MAXIMO): {folha}"
    );
    let so_ver = common::sessao_para(&pool, 30).await;
    let vista = dados_com_menu(&app, &so_ver, 101).await;
    assert_eq!(
        vista["menu"]["cadastrar_dentro"], false,
        "sem criar_sub_area não oferece: {vista}"
    );

    // Sub-área arquivada (ou ancestral): permissão efetiva nega a escrita, então não oferece.
    sqlx::query(
        "UPDATE app.sub_area SET arquivada_em = now(), arquivada_por_id = 30, arquivamento = gen_random_uuid()
         WHERE id = 101",
    )
    .execute(&pool)
    .await
    .unwrap();
    let arquivada = dados_com_menu(&app, &cookie, 101).await;
    assert_eq!(
        arquivada["menu"]["cadastrar_dentro"], false,
        "escopo arquivado não oferece escrita: {arquivada}"
    );

    common::limpar(&base, &nome).await;
    pool.close().await;
}
