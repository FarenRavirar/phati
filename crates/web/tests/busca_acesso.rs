// Spec 020 T5.5.4 (R10, R23, R24, R27; D121): busca sem sessão, de outra empresa, de fazenda sem concessão,
// de sub-área irmã, de atributo restrito/oculto e por URL direta. Todo caso negado tem o mesmo 404 do inexistente.
mod common;

use axum::http::{StatusCode, header};
use common::busca::{busca, pedido, texto};
use common::raster::{RASTER_SUB_AREA, app_raster, banco_raster_isolado};
use serde_json::Value;

/// Pessoa com concessão só na sub-área 101 da fazenda 20 (cargo Técnico, com `ver`): sem concessão de fazenda.
const PESSOA_SUB_AREA: i64 = 38;

async fn inserir_pessoa_sub_area(pool: &sqlx::PgPool) {
    sqlx::query("INSERT INTO app.pessoa (id, cpf, senha_hash) VALUES (38, 'removido:38', 'hash')")
        .execute(pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id)
         VALUES (69, 38, 10, 20, 101, 42)",
    )
    .execute(pool)
    .await
    .unwrap();
}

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
async fn sem_sessao_vai_ao_login_e_json_recebe_401() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;

    let redireciona = pedido(&app, "/empresa/10/busca?texto=x", None, false).await;
    assert_eq!(redireciona.status(), StatusCode::FOUND);
    assert!(
        redireciona.headers()[header::LOCATION]
            .to_str()
            .unwrap()
            .starts_with("/entrar")
    );
    let sem_sessao_json = pedido(&app, "/empresa/10/busca?texto=x", None, true).await;
    assert_eq!(sem_sessao_json.status(), StatusCode::UNAUTHORIZED);

    let feicao = pedido(
        &app,
        "/empresa/10/fazenda/20/busca?alvo=feicao&texto=x",
        None,
        true,
    )
    .await;
    assert_eq!(feicao.status(), StatusCode::UNAUTHORIZED);

    drop(app);
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn empresa_de_outra_empresa_e_404_igual_ao_inexistente() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;

    let alheia = texto(
        pedido(
            &app,
            "/empresa/11/busca?texto=Fazenda",
            Some(&cookie),
            false,
        )
        .await,
    )
    .await;
    let inexistente = texto(
        pedido(
            &app,
            "/empresa/999/busca?texto=Fazenda",
            Some(&cookie),
            false,
        )
        .await,
    )
    .await;
    assert_eq!(alheia.0, StatusCode::NOT_FOUND);
    assert_eq!(
        alheia, inexistente,
        "fora do alcance responde igual ao inexistente"
    );

    drop(app);
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn fazenda_sem_concessao_ou_de_outra_empresa_e_404_igual_ao_inexistente() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    // Pessoa 33 tem concessão só na fazenda 20; pessoa 37 não tem a permissão `ver`.
    let cookie_33 = common::sessao_para(&pool, 33).await;
    let cookie_37 = common::sessao_para(&pool, 37).await;
    let cookie_30 = common::sessao_para(&pool, 30).await;

    let inexistente = texto(
        pedido(
            &app,
            "/empresa/10/fazenda/999/busca?alvo=feicao",
            Some(&cookie_33),
            false,
        )
        .await,
    )
    .await;
    for (cookie, uri) in [
        (&cookie_33, "/empresa/10/fazenda/21/busca?alvo=feicao"),
        (&cookie_37, "/empresa/10/fazenda/20/busca?alvo=feicao"),
        (&cookie_30, "/empresa/11/fazenda/22/busca?alvo=feicao"),
    ] {
        let negado = texto(pedido(&app, uri, Some(cookie), false).await).await;
        assert_eq!(negado.0, StatusCode::NOT_FOUND, "{uri}");
        assert_eq!(negado, inexistente, "{uri} responde igual ao inexistente");
    }

    drop(app);
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn sub_area_irma_nao_aparece_na_busca_da_sub_area_concedida() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    inserir_pessoa_sub_area(&pool).await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, PESSOA_SUB_AREA).await;

    // Sub-área 101 concedida: a feição 91 aparece; a 90 (sub-área 100, raiz) não.
    let (status, feicoes) = busca(
        &app,
        &cookie,
        "/empresa/10/fazenda/20/busca?alvo=feicao&texto=feicao",
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "a fazenda aparece pela sub-área concedida"
    );
    assert_eq!(ids(&feicoes), vec![91]);
    assert_eq!(feicoes["itens"][0]["escopo"]["sub_area_id"], 101);

    // Atributos: a RLS de `valor_atributo` usa a sub-área do próprio valor. Os valores da feição 91 estão na
    // sub-área 101 (fixture corrigida na origem); 203 e 205 têm valor e vigência, 204 está em análise: saem 203 e 205.
    let (_, atributos) = busca(&app, &cookie, "/empresa/10/fazenda/20/busca?alvo=atributo").await;
    assert_eq!(atributos["total"], 2);
    for item in atributos["itens"].as_array().unwrap() {
        assert_eq!(item["feicao_id"], 91);
        assert_eq!(item["escopo"]["sub_area_id"], 101);
    }

    // Imóvel: a fazenda não é concedida por inteiro, então não há linha de fazenda para listar.
    let (_, imoveis) = busca(&app, &cookie, "/empresa/10/busca?texto=Fazenda").await;
    assert_eq!(imoveis["total"], 0);

    drop(app);
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn coordenada_de_raster_de_sub_area_irma_nao_vaza() {
    let (pool, base, nome, raiz) = banco_raster_isolado().await;
    let app = app_raster(&pool, Some(&raiz)).await;
    let cookie = common::sessao_para(&pool, PESSOA_SUB_AREA).await;
    let uri = "/empresa/10/fazenda/20/coordenada?crs=EPSG%3A4326&lon=-44.1&lat=-21.1";

    // Com o raster da sub-área 101 (concedida), a coordenada devolve o valor desse raster.
    let (status, com_concedido) = busca(&app, &cookie, uri).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(com_concedido["estado"], "valor");
    assert_eq!(com_concedido["valor"]["raster_id"], RASTER_SUB_AREA);

    // Sem ele, só sobra o raster da sub-área 105 (irmã, mesma extensão): não é concedido, não pode aparecer.
    sqlx::query("DELETE FROM app.raster_fonte WHERE id = $1")
        .bind(RASTER_SUB_AREA)
        .execute(&pool)
        .await
        .unwrap();
    let (status, sem_concedido) = busca(&app, &cookie, uri).await;
    assert_eq!(status, StatusCode::OK);
    assert_ne!(
        sem_concedido["estado"], "valor",
        "a irmã não vaza: {sem_concedido}"
    );
    assert_eq!(sem_concedido["estado"], "fora_da_extensao");
    assert_eq!(sem_concedido["valor"], Value::Null);

    drop(app);
    common::limpar(&base, &nome).await;
    let _ = std::fs::remove_dir_all(&raiz);
}

#[tokio::test]
async fn atributo_restrito_e_oculto_so_para_quem_pode_ler() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    // 201 (restrito) e 202 (oculto) têm categoria 'pesquisa' e estão na fazenda 20, sub-área 100.
    let busca_segredo = "/empresa/10/fazenda/20/busca?alvo=atributo&texto=segredo";

    // Usuário sem categoria (33) não vê: nem pelo texto, nem pela chave.
    let cookie_33 = common::sessao_para(&pool, 33).await;
    let (_, sem_categoria) = busca(&app, &cookie_33, busca_segredo).await;
    assert_eq!(sem_categoria["total"], 0);
    let (_, por_chave) = busca(
        &app,
        &cookie_33,
        "/empresa/10/fazenda/20/busca?alvo=atributo&chave=restrito",
    )
    .await;
    assert_eq!(por_chave["total"], 0);

    // Quem tem a categoria pesquisa (34, usuário; 32, técnico) vê os dois.
    for pessoa in [32, 34] {
        let cookie = common::sessao_para(&pool, pessoa).await;
        let (_, corpo) = busca(&app, &cookie, busca_segredo).await;
        assert_eq!(corpo["total"], 2, "pessoa {pessoa} tem a categoria");
    }
    // Administrador (30) e curador (31) leem sempre (regra de `atributo_visivel`).
    for pessoa in [30, 31] {
        let cookie = common::sessao_para(&pool, pessoa).await;
        let (_, corpo) = busca(&app, &cookie, busca_segredo).await;
        assert_eq!(corpo["total"], 2, "pessoa {pessoa} lê sempre");
    }

    drop(app);
    common::limpar(&base, &nome).await;
}
