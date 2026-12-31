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

// Camadas pendentes: exige `publicar_camada` na fazenda inteira e `ver` na fazenda ou em sub-área (a mesma regra da
// lista, da tela e da RLS de envio_camada; quem vê o link vê os dados). Sem `publicar_camada` ou sem `ver`, flag falsa.
#[tokio::test]
async fn menu_de_fazenda_so_mostra_camadas_pendentes_com_publicar_camada_e_ver() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 37).await;

    cargo_da_pessoa_37(&pool, &[]).await;
    let empresa = primeira_empresa_do_escopo(&app, &cookie).await;
    assert_eq!(
        empresa["fazendas"][0]["menu"]["camadas_pendentes"], false,
        "{empresa}"
    );

    sqlx::query(
        "INSERT INTO app.cargo_permissao (cargo_id, permissao_id)
         SELECT 46, id FROM app.permissao WHERE chave = 'publicar_camada'
         ON CONFLICT DO NOTHING",
    )
    .execute(&pool)
    .await
    .unwrap();
    let empresa = primeira_empresa_do_escopo(&app, &cookie).await;
    assert_eq!(
        empresa["fazendas"][0]["menu"]["camadas_pendentes"], true,
        "{empresa}"
    );

    // Negativo isolado: `publicar_camada` sem `ver` esconde a fazenda do escopo (RLS de fazenda exige ver), então o
    // link não aparece; o endpoint também responde 404. Quem vê o link (ver na fazenda ou em sub-área) vê os dados.
    sqlx::query(
        "DELETE FROM app.cargo_permissao
          WHERE cargo_id = 46 AND permissao_id IN (SELECT id FROM app.permissao WHERE chave = 'ver')",
    )
    .execute(&pool)
    .await
    .unwrap();
    let (status, corpo) =
        corpo_de(requisitar(&app, Some(&cookie), Some("application/json"), "/escopo").await).await;
    assert_eq!(status, StatusCode::OK);
    let json: serde_json::Value = serde_json::from_slice(&corpo).unwrap();
    assert_eq!(
        json["empresas"],
        serde_json::json!([]),
        "publicar_camada sem ver não pode mostrar o link: {json}"
    );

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

// Cargo novo da empresa 10 com só as ações de `chaves`; a pessoa 37 passa a usá-lo na concessão 66 (fazenda 20).
async fn cargo_da_pessoa_37(pool: &sqlx::PgPool, chaves: &[&str]) {
    sqlx::query("INSERT INTO app.cargo (id, empresa_id, nome, nivel, base) VALUES (46, 10, 'Menu Sintetico', 2, 'tecnico')")
        .execute(pool)
        .await
        .unwrap();
    // `ver` sempre: sem ele a RLS de `empresa` esconde a empresa e o menu nem chega a ser decidido.
    let mut chaves: Vec<String> = chaves.iter().map(|c| c.to_string()).collect();
    chaves.push("ver".to_owned());
    sqlx::query("INSERT INTO app.cargo_permissao (cargo_id, permissao_id) SELECT 46, id FROM app.permissao WHERE chave = ANY($1)")
        .bind(&chaves)
        .execute(pool)
        .await
        .unwrap();
    sqlx::query("UPDATE app.concessao SET cargo_id = 46 WHERE id = 66")
        .execute(pool)
        .await
        .unwrap();
}

// Concessão da pessoa 37 na empresa inteira (sem fazenda), com o cargo 46.
async fn concessao_na_empresa_inteira(pool: &sqlx::PgPool) {
    sqlx::query("INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id) VALUES (68, 37, 10, NULL, NULL, 46)")
        .execute(pool)
        .await
        .unwrap();
}

// `menu` da empresa 10 na resposta de `/escopo`.
async fn menu_da_empresa_10(app: &Router, cookie: &str) -> serde_json::Value {
    let (status, corpo) =
        corpo_de(requisitar(app, Some(cookie), Some("application/json"), "/escopo").await).await;
    assert_eq!(status, StatusCode::OK);
    let json: serde_json::Value = serde_json::from_slice(&corpo).unwrap();
    json["empresas"][0]["menu"].clone()
}

// Pessoas (alcance, qualquer escopo): `convidar_pessoa` só numa fazenda já mostra o item; sem ação de pessoas, não.
#[tokio::test]
async fn menu_pessoas_vale_por_alcance_em_qualquer_escopo() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 37).await;

    cargo_da_pessoa_37(&pool, &["convidar_pessoa"]).await;
    let menu = menu_da_empresa_10(&app, &cookie).await;
    assert_eq!(menu["pessoas"], true, "{menu}");
    assert_eq!(menu["cargos"], false, "{menu}");
    assert_eq!(menu["categorias"], false, "{menu}");

    sqlx::query("DELETE FROM app.cargo_permissao WHERE cargo_id = 46")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO app.cargo_permissao (cargo_id, permissao_id) SELECT 46, id FROM app.permissao WHERE chave = 'ver'")
        .execute(&pool)
        .await
        .unwrap();
    let menu = menu_da_empresa_10(&app, &cookie).await;
    assert_eq!(menu["pessoas"], false, "{menu}");

    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Cargos: `gerenciar_cargo` só vale na empresa inteira. Na fazenda o item fica escondido; com a concessão da empresa, aparece.
#[tokio::test]
async fn menu_cargos_so_na_empresa_inteira() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 37).await;

    cargo_da_pessoa_37(&pool, &["gerenciar_cargo"]).await;
    let menu = menu_da_empresa_10(&app, &cookie).await;
    assert_eq!(menu["cargos"], false, "só fazenda não vê Cargos: {menu}");

    concessao_na_empresa_inteira(&pool).await;
    let menu = menu_da_empresa_10(&app, &cookie).await;
    assert_eq!(menu["cargos"], true, "empresa inteira vê Cargos: {menu}");

    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Quem gerencia cargo ou categoria na empresa inteira, sem `ver`, vê a empresa no seletor e o link da gestão; as
// fazendas continuam filtradas pela RLS de `ver` (lista vazia). A política `empresa_gestao` (0021) é o que faz a
// empresa passar pela RLS de `app.empresa`.
#[tokio::test]
async fn gestor_sem_ver_ve_a_empresa_no_escopo_com_o_menu_da_gestao() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 37).await;

    let cargo: i64 = sqlx::query_scalar(
        "INSERT INTO app.cargo (empresa_id, nome, nivel, base) VALUES (10, 'Gestor sem ver', 0, 'tecnico') RETURNING id",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app.cargo_permissao (cargo_id, permissao_id) SELECT $1, id FROM app.permissao WHERE chave = 'gerenciar_categoria_dado'",
    )
    .bind(cargo)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app.concessao (pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id) VALUES (37, 10, NULL, NULL, $1)",
    )
    .bind(cargo)
    .execute(&pool)
    .await
    .unwrap();

    let (status, corpo) =
        corpo_de(requisitar(&app, Some(&cookie), Some("application/json"), "/escopo").await).await;
    assert_eq!(status, StatusCode::OK);
    let json: serde_json::Value = serde_json::from_slice(&corpo).unwrap();
    let empresas = json["empresas"].as_array().unwrap();
    assert_eq!(empresas.len(), 1, "{json}");
    assert_eq!(empresas[0]["id"], 10, "{json}");
    assert_eq!(empresas[0]["menu"]["categorias"], true, "{json}");
    assert_eq!(empresas[0]["menu"]["cargos"], false, "{json}");
    assert_eq!(empresas[0]["menu"]["pessoas"], false, "{json}");
    assert_eq!(empresas[0]["fazendas"], serde_json::json!([]), "{json}");

    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Categorias (em "Mais ações"): mesma regra de Cargos, com `gerenciar_categoria_dado` na empresa inteira.
#[tokio::test]
async fn menu_categorias_so_na_empresa_inteira() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 37).await;

    cargo_da_pessoa_37(&pool, &["gerenciar_categoria_dado"]).await;
    let menu = menu_da_empresa_10(&app, &cookie).await;
    assert_eq!(
        menu["categorias"], false,
        "só fazenda não vê Categorias: {menu}"
    );

    concessao_na_empresa_inteira(&pool).await;
    let menu = menu_da_empresa_10(&app, &cookie).await;
    assert_eq!(
        menu["categorias"], true,
        "empresa inteira vê Categorias: {menu}"
    );
    assert_eq!(menu["cargos"], false, "{menu}");

    common::limpar(&base, &nome).await;
    pool.close().await;
}

async fn primeira_empresa_do_escopo(app: &Router, cookie: &str) -> serde_json::Value {
    let (status, corpo) =
        corpo_de(requisitar(app, Some(cookie), Some("application/json"), "/escopo").await).await;
    assert_eq!(status, StatusCode::OK);
    let json: serde_json::Value = serde_json::from_slice(&corpo).unwrap();
    json["empresas"][0].clone()
}

// Ações de cadastro no /escopo: a flag de cada ação sai da mesma permissão do alvo que a rota confere. Empresa exige
// concessão da empresa inteira; fazenda exige a ação na fazenda. Sem permissão, a flag é falsa (nunca ausente).
#[tokio::test]
async fn menu_de_territorio_so_mostra_acao_com_permissao_no_alvo() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 37).await;

    // Só `ver`: nenhuma ação de cadastro aparece, nem na empresa nem na fazenda.
    cargo_da_pessoa_37(&pool, &[]).await;
    let empresa = primeira_empresa_do_escopo(&app, &cookie).await;
    assert_eq!(empresa["menu"]["nova_fazenda"], false, "{empresa}");
    assert_eq!(empresa["menu"]["editar_empresa"], false, "{empresa}");
    assert_eq!(empresa["menu"]["novo_cartorio"], false, "{empresa}");
    assert_eq!(
        empresa["fazendas"][0]["menu"]["renomear_fazenda"], false,
        "{empresa}"
    );
    assert_eq!(
        empresa["fazendas"][0]["menu"]["nova_sub_area"], false,
        "{empresa}"
    );
    assert_eq!(
        empresa["fazendas"][0]["menu"]["lancar_matricula"], false,
        "{empresa}"
    );

    // Ações concedidas ao cargo, mas com concessão só na fazenda 20: valem na fazenda, não na empresa inteira.
    sqlx::query("INSERT INTO app.cargo_permissao (cargo_id, permissao_id) SELECT 46, id FROM app.permissao WHERE chave = ANY($1)")
        .bind(vec![
            "criar_fazenda",
            "renomear",
            "criar_sub_area",
            "lancar_matricula",
        ])
        .execute(&pool)
        .await
        .unwrap();
    let empresa = primeira_empresa_do_escopo(&app, &cookie).await;
    assert_eq!(empresa["menu"]["nova_fazenda"], false, "{empresa}");
    assert_eq!(empresa["menu"]["editar_empresa"], false, "{empresa}");
    assert_eq!(empresa["menu"]["novo_cartorio"], false, "{empresa}");
    assert_eq!(empresa["fazendas"][0]["id"], 20, "{empresa}");
    assert_eq!(
        empresa["fazendas"][0]["menu"]["renomear_fazenda"], true,
        "{empresa}"
    );
    assert_eq!(
        empresa["fazendas"][0]["menu"]["nova_sub_area"], true,
        "{empresa}"
    );
    assert_eq!(
        empresa["fazendas"][0]["menu"]["lancar_matricula"], true,
        "{empresa}"
    );

    // Concessão da empresa inteira: as três ações de empresa aparecem.
    concessao_na_empresa_inteira(&pool).await;
    let empresa = primeira_empresa_do_escopo(&app, &cookie).await;
    assert_eq!(empresa["menu"]["nova_fazenda"], true, "{empresa}");
    assert_eq!(empresa["menu"]["editar_empresa"], true, "{empresa}");
    assert_eq!(empresa["menu"]["novo_cartorio"], true, "{empresa}");

    common::limpar(&base, &nome).await;
    pool.close().await;
}

// A permissão de aprovação cartográfica (`tornar_revisao_vigente`) no alvo fazenda é a mesma que a tela usa para
// oferecer "Tornar vigente"; sem ela, a flag é falsa (nunca ausente).
#[tokio::test]
async fn menu_de_fazenda_so_mostra_tornar_vigente_com_permissao_de_aprovacao() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 37).await;

    cargo_da_pessoa_37(&pool, &[]).await;
    let empresa = primeira_empresa_do_escopo(&app, &cookie).await;
    assert_eq!(
        empresa["fazendas"][0]["menu"]["tornar_revisao_vigente"], false,
        "{empresa}"
    );

    sqlx::query(
        "INSERT INTO app.cargo_permissao (cargo_id, permissao_id)
         SELECT 46, id FROM app.permissao WHERE chave = 'tornar_revisao_vigente'
         ON CONFLICT DO NOTHING",
    )
    .execute(&pool)
    .await
    .unwrap();
    let empresa = primeira_empresa_do_escopo(&app, &cookie).await;
    assert_eq!(
        empresa["fazendas"][0]["menu"]["tornar_revisao_vigente"], true,
        "{empresa}"
    );

    common::limpar(&base, &nome).await;
    pool.close().await;
}
