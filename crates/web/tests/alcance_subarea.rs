//! Paridade com o Django para quem tem concessão SÓ de sub-área (AGENTS.md, regra de paridade).
//!
//! A pessoa 35 (fixture) recebe concessão de `usuario` na sub-área 101 (Subarea Sintetica Filha) da fazenda 20. No Django:
//! - a fazenda abre (`servidor/projeto/testes/test_fazenda.py::test_acesso_so_a_uma_sub_area_mostra_ela_e_as_descendentes`);
//! - a árvore mostra a sub-área concedida e as descendentes (101, 102, 103), não a raiz 100;
//! - a lista de camadas só tem as que têm feição no alcance (`servidor/catalogo/alcance.py::_camadas`, `camadas_visiveis`):
//!   a camada 71 (feição 91 na 101) entra; a camada 70 (feição 90 na raiz 100) não entra;
//! - a feição e a busca seguem o mesmo alcance (`servidor/territorio/listagem.py::_alcance_sub_areas`).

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

const PESSOA_SO_SUB_AREA: i64 = 35;
const PESSOA_SEM_CONCESSAO_NA_FAZENDA: i64 = 36;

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

async fn corpo_de(resposta: Response) -> (StatusCode, String) {
    let status = resposta.status();
    let corpo = to_bytes(resposta.into_body(), 1024 * 1024).await.unwrap();
    (status, String::from_utf8_lossy(&corpo).into_owned())
}

async fn app_com_casca(pool: &sqlx::PgPool, nome: &str) -> (Router, std::path::PathBuf) {
    let dir = std::env::temp_dir().join(format!("phati-alcance-{nome}-{}", std::process::id()));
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

/// Concessão de `usuario` só na sub-área 101 da fazenda 20 (a pessoa 35 não tem concessão nela).
async fn concessao_so_na_sub_area_101(pool: &sqlx::PgPool) {
    sqlx::query(
        "INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id)
         VALUES (69, 35, 10, 20, 101, 43)",
    )
    .execute(pool)
    .await
    .unwrap();
}

/// Ids das camadas no catálogo JSON, na ordem do servidor.
fn ids_das_camadas(corpo: &str) -> Vec<i64> {
    let json: Value = serde_json::from_str(corpo).unwrap();
    json["camadas"]
        .as_array()
        .unwrap()
        .iter()
        .map(|camada| camada["id"].as_i64().unwrap())
        .collect()
}

#[tokio::test]
async fn fazenda_abre_para_quem_so_alcanca_uma_sub_area() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    concessao_so_na_sub_area_101(&pool).await;
    let (app, dir) = app_com_casca(&pool, "abre").await;
    let cookie = common::sessao_para(&pool, PESSOA_SO_SUB_AREA).await;
    let (status, corpo) =
        corpo_de(requisitar(&app, Some(&cookie), "/empresa/10/fazenda/20").await).await;
    assert_eq!(
        status,
        StatusCode::OK,
        "Django abre a fazenda para quem tem sub-área: {corpo}"
    );
    fs::remove_dir_all(dir).unwrap();
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn catalogo_so_lista_camada_com_feicao_no_alcance() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    concessao_so_na_sub_area_101(&pool).await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, PESSOA_SO_SUB_AREA).await;
    let (status, corpo) =
        corpo_de(requisitar(&app, Some(&cookie), "/empresa/10/fazenda/20/catalogo").await).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        ids_das_camadas(&corpo),
        vec![71],
        "só a camada com feição na 101: {corpo}"
    );
    assert!(
        !corpo.contains("Camada Sintetica A"),
        "camada da raiz 100 não pode aparecer"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

/// Django `areas_das_fazendas`: a área (e a fonte e a data) só com `ver` na fazenda inteira. Quem tem só a sub-área vê
/// "Sem dados"; quem tem a fazenda inteira (controle positivo) vê a área.
#[tokio::test]
async fn catalogo_de_quem_so_tem_sub_area_nao_mostra_a_area_da_fazenda() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    concessao_so_na_sub_area_101(&pool).await;
    sqlx::query(
        "UPDATE app.fazenda SET area_ha = 12.5, area_fonte = 'Fonte sintetica', area_data = DATE '2026-01-15' WHERE id = 20",
    )
    .execute(&pool)
    .await
    .unwrap();
    let app = common::app_catalogo(&pool).await;

    let so_sub = common::sessao_para(&pool, PESSOA_SO_SUB_AREA).await;
    let (status, corpo) =
        corpo_de(requisitar(&app, Some(&so_sub), "/empresa/10/fazenda/20/catalogo").await).await;
    assert_eq!(status, StatusCode::OK, "{corpo}");
    let json: Value = serde_json::from_str(&corpo).unwrap();
    assert_eq!(json["fazenda"]["area"], "Sem dados", "{corpo}");
    assert!(json["fazenda"]["area_fonte"].is_null(), "{corpo}");
    assert!(json["fazenda"]["area_data"].is_null(), "{corpo}");
    // A data de atualização cruza versões de todas as sub-áreas: quem só tem a sub-área não a recebe.
    assert!(json["fazenda"]["atualizado"].is_null(), "{corpo}");

    let inteira = common::sessao_para(&pool, 30).await;
    let (status, corpo) =
        corpo_de(requisitar(&app, Some(&inteira), "/empresa/10/fazenda/20/catalogo").await).await;
    assert_eq!(status, StatusCode::OK, "{corpo}");
    let json: Value = serde_json::from_str(&corpo).unwrap();
    assert_eq!(json["fazenda"]["area"], "12.5 ha", "{corpo}");
    assert_eq!(json["fazenda"]["area_fonte"], "Fonte sintetica", "{corpo}");
    // Controle positivo: com a fazenda inteira a data de atualização sai preenchida.
    assert!(json["fazenda"]["atualizado"].is_string(), "{corpo}");
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn camadas_geojson_so_devolve_feicao_do_alcance() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    concessao_so_na_sub_area_101(&pool).await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, PESSOA_SO_SUB_AREA).await;
    let (status, corpo) = corpo_de(
        requisitar(
            &app,
            Some(&cookie),
            "/empresa/10/fazenda/20/camadas.geojson",
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        corpo.contains("\"feicao_id\":91"),
        "feição da 101 deve vir: {corpo}"
    );
    assert!(
        !corpo.contains("\"feicao_id\":90"),
        "feição da raiz 100 não pode vir: {corpo}"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn arvore_mostra_a_sub_area_concedida_e_as_descendentes_nao_a_raiz() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    concessao_so_na_sub_area_101(&pool).await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, PESSOA_SO_SUB_AREA).await;
    let (status, corpo) =
        corpo_de(requisitar(&app, Some(&cookie), "/empresa/10/fazenda/20/arvore").await).await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        corpo.contains("Subarea Sintetica Filha"),
        "sub-área concedida 101 entra: {corpo}"
    );
    assert!(
        corpo.contains("Subarea Sintetica Neta"),
        "descendente 102 entra: {corpo}"
    );
    assert!(
        !corpo.contains("Subarea Sintetica Raiz"),
        "raiz 100 não entra: {corpo}"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Nível 3 concedido com o pai de nível 2 fora do alcance: a árvore trata a sub-área como raiz (Django
// `sub_areas_da_fazenda`) e não traz o ancestral. O nível 4 não existe mais: a constraint 0025 o recusa no banco.
#[tokio::test]
async fn arvore_traz_nivel_3_sem_pai_visivel_como_raiz_e_nao_o_ancestral() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    sqlx::query(
        "INSERT INTO app.sub_area (id, empresa_id, fazenda_id, pai_id, nome, nivel)
         VALUES (9102, 10, 20, 100, 'Subarea Sintetica Pai Oculta', 2),
                (9103, 10, 20, 9102, 'Subarea Sintetica Neta Oculta', 3)",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id)
         VALUES (7001, 35, 10, 20, 9103, 43)",
    )
    .execute(&pool)
    .await
    .unwrap();
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, PESSOA_SO_SUB_AREA).await;
    let (status, corpo) =
        corpo_de(requisitar(&app, Some(&cookie), "/empresa/10/fazenda/20/arvore").await).await;
    assert_eq!(status, StatusCode::OK, "{corpo}");
    let json: Value = serde_json::from_str(&corpo).unwrap();
    assert_eq!(json["arvore"][0]["id"], 9103, "{corpo}");
    assert_eq!(json["arvore"][0]["nivel"], 3, "{corpo}");
    assert!(
        !corpo.contains("Subarea Sintetica Pai Oculta"),
        "ancestral fora do alcance não entra: {corpo}"
    );
    assert!(
        !corpo.contains("Subarea Sintetica Raiz"),
        "raiz 100 não entra: {corpo}"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Nome do nível sai para quem só alcança a sub-área de nível 2 (a sub-área 101), sem concessão na empresa.
#[tokio::test]
async fn nome_do_nivel_sai_para_quem_so_tem_sub_area() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    concessao_so_na_sub_area_101(&pool).await;
    sqlx::query(
        "INSERT INTO app.nivel_divisao (empresa_id, nivel, nome) VALUES (10, 2, 'Setor Sintetico')
         ON CONFLICT (empresa_id, nivel) DO UPDATE SET nome = EXCLUDED.nome",
    )
    .execute(&pool)
    .await
    .unwrap();
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, PESSOA_SO_SUB_AREA).await;
    let (status, corpo) = corpo_de(
        requisitar(
            &app,
            Some(&cookie),
            "/empresa/10/fazenda/20/sub-area/101/dados",
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{corpo}");
    let json: Value = serde_json::from_str(&corpo).unwrap();
    assert_eq!(json["nome_nivel"], "Setor Sintetico", "{corpo}");
    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Só alcança a sub-área de nível 2: a ficha mostra o nome do nível pai (Django `nome_do_nivel`, sem filtro de alcance)
// e o pai sai sem nome, porque não é alcançado.
#[tokio::test]
async fn ficha_da_area_mostra_o_nome_do_nivel_pai_sem_alcancar_o_pai() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    concessao_so_na_sub_area_101(&pool).await;
    sqlx::query(
        "INSERT INTO app.nivel_divisao (empresa_id, nivel, nome) VALUES (10, 1, 'Gleba Sintetica')
         ON CONFLICT (empresa_id, nivel) DO UPDATE SET nome = EXCLUDED.nome",
    )
    .execute(&pool)
    .await
    .unwrap();
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, PESSOA_SO_SUB_AREA).await;
    let (status, corpo) =
        corpo_de(requisitar(&app, Some(&cookie), "/empresa/10/fazenda/20/area/101").await).await;
    assert_eq!(status, StatusCode::OK, "{corpo}");
    let json: Value = serde_json::from_str(&corpo).unwrap();
    assert_eq!(json["rotulo_pai"], "Gleba Sintetica", "{corpo}");
    assert!(
        json["pai"].is_null(),
        "pai não alcançado não tem nome: {corpo}"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Nível sem nome cadastrado: o Django mostra "Nível N" (`niveis.nome_do_nivel`), não "Sem informação".
#[tokio::test]
async fn nivel_sem_nome_sai_como_nivel_n_como_no_django() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    concessao_so_na_sub_area_101(&pool).await;
    sqlx::query("DELETE FROM app.nivel_divisao WHERE empresa_id = 10")
        .execute(&pool)
        .await
        .unwrap();
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, PESSOA_SO_SUB_AREA).await;
    let (status, corpo) = corpo_de(
        requisitar(
            &app,
            Some(&cookie),
            "/empresa/10/fazenda/20/sub-area/101/dados",
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{corpo}");
    let json: Value = serde_json::from_str(&corpo).unwrap();
    assert_eq!(json["nome_nivel"], "Nível 2", "{corpo}");
    let (status, corpo) =
        corpo_de(requisitar(&app, Some(&cookie), "/empresa/10/fazenda/20/area/101").await).await;
    assert_eq!(status, StatusCode::OK, "{corpo}");
    let json: Value = serde_json::from_str(&corpo).unwrap();
    assert_eq!(json["rotulo_pai"], "Nível 1", "{corpo}");
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn busca_da_fazenda_so_devolve_feicao_do_alcance() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    concessao_so_na_sub_area_101(&pool).await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, PESSOA_SO_SUB_AREA).await;
    let (status, corpo) = corpo_de(
        requisitar(
            &app,
            Some(&cookie),
            "/empresa/10/fazenda/20/busca?alvo=feicao&texto=feicao",
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        corpo.contains("feicao-b"),
        "feição da 101 deve aparecer: {corpo}"
    );
    assert!(
        !corpo.contains("feicao-a"),
        "feição da raiz 100 não pode aparecer: {corpo}"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn fazenda_com_sub_area_de_outra_fazenda_recebe_404() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    concessao_so_na_sub_area_101(&pool).await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, PESSOA_SO_SUB_AREA).await;
    // A pessoa 35 só tem a sub-área 101 da fazenda 20; a fazenda 21 (sub-área 104) não é dela.
    for uri in [
        "/empresa/10/fazenda/21",
        "/empresa/10/fazenda/21/catalogo",
        "/empresa/10/fazenda/21/arvore",
    ] {
        let (status, corpo) = corpo_de(requisitar(&app, Some(&cookie), uri).await).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{uri}: {corpo}");
    }
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn raster_da_fazenda_inteira_nao_abre_para_quem_so_alcanca_sub_area() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    concessao_so_na_sub_area_101(&pool).await;
    // Ortofoto da fazenda inteira (sub_area_id NULL). Django: ortofoto não aparece para quem tem só sub-área
    // (servidor/territorio/testes/test_indicadores.py::test_concessao_so_de_sub_area_ve_o_talhao_dela_mas_nao_a_ortofoto).
    sqlx::query(
        "INSERT INTO app.raster_fonte (id, empresa_id, fazenda_id, nome, caminho_relativo, formato, srid, bandas, nodata,
             fonte, data_referencia, unidade, metodo, extensao)
         VALUES (300, 10, 20, 'Ortofoto sintetica', 'sintetico/ortofoto.tif', 'cog', 4326, 1, 0, 'Fonte sintetica',
             DATE '2026-01-15', 'cm', 'sintetico', ST_GeomFromText('POLYGON((-48 -16,-47 -16,-47 -15,-48 -16))', 4326))",
    )
    .execute(&pool)
    .await
    .unwrap();
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, PESSOA_SO_SUB_AREA).await;
    let (status, corpo) = corpo_de(
        requisitar(
            &app,
            Some(&cookie),
            "/empresa/10/fazenda/20/raster/300/tile/10/0/0",
        )
        .await,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "raster da fazenda inteira: {corpo}"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn fazenda_sem_concessao_nem_sub_area_nega_as_rotas_com_404() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    concessao_so_na_sub_area_101(&pool).await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, PESSOA_SEM_CONCESSAO_NA_FAZENDA).await;
    for uri in [
        "/empresa/10/fazenda/20/catalogo",
        "/empresa/10/fazenda/20/camadas.geojson",
        "/empresa/10/fazenda/20/arvore",
        "/empresa/10/fazenda/20/busca?alvo=feicao&texto=feicao",
    ] {
        let (status, corpo) = corpo_de(requisitar(&app, Some(&cookie), uri).await).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{uri}: {corpo}");
    }
    common::limpar(&base, &nome).await;
    pool.close().await;
}

/// Django `areas_das_fazendas` também na listagem `/fazendas`: a área sai só com `ver` na fazenda inteira. Quem tem só
/// a sub-área vê "Sem dados" e `area_ha` nulo; quem tem a fazenda inteira (controle positivo) vê o número.
#[tokio::test]
async fn listagem_de_quem_so_tem_sub_area_nao_mostra_a_area() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    concessao_so_na_sub_area_101(&pool).await;
    sqlx::query("UPDATE app.fazenda SET area_ha = 12.5 WHERE id = 20")
        .execute(&pool)
        .await
        .unwrap();
    let app = common::app_catalogo(&pool).await;

    let so_sub = common::sessao_para(&pool, PESSOA_SO_SUB_AREA).await;
    let (status, corpo) = corpo_de(requisitar(&app, Some(&so_sub), "/fazendas").await).await;
    assert_eq!(status, StatusCode::OK, "{corpo}");
    let json: Value = serde_json::from_str(&corpo).unwrap();
    let linha = json["itens"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["id"] == 20)
        .unwrap_or_else(|| panic!("fazenda 20 tem de aparecer para quem tem a sub-área: {corpo}"));
    assert!(linha["area_ha"].is_null(), "área numérica vazou: {corpo}");
    assert_eq!(linha["area"], "Sem dados", "{corpo}");

    let inteira = common::sessao_para(&pool, 30).await;
    let (status, corpo) = corpo_de(requisitar(&app, Some(&inteira), "/fazendas").await).await;
    assert_eq!(status, StatusCode::OK, "{corpo}");
    let json: Value = serde_json::from_str(&corpo).unwrap();
    let linha = json["itens"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["id"] == 20)
        .unwrap_or_else(|| panic!("fazenda 20 na listagem da pessoa 30: {corpo}"));
    assert_eq!(linha["area_ha"], 12.5, "controle positivo: {corpo}");
    common::limpar(&base, &nome).await;
    pool.close().await;
}

/// Django `seletor_da_pessoa` (`empresas_autorizadas` inclui a empresa que só contém sub-área concedida): o seletor
/// de escopo mostra a empresa e a fazenda de quem tem só a sub-área.
#[tokio::test]
async fn escopo_mostra_a_empresa_de_quem_so_tem_sub_area() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    concessao_so_na_sub_area_101(&pool).await;
    let (app, dir) = app_com_casca(&pool, "escopo").await;
    let cookie = common::sessao_para(&pool, PESSOA_SO_SUB_AREA).await;
    let (status, corpo) = corpo_de(requisitar(&app, Some(&cookie), "/escopo").await).await;
    assert_eq!(status, StatusCode::OK, "{corpo}");
    let json: Value = serde_json::from_str(&corpo).unwrap();
    let empresa = json["empresas"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["id"] == 10)
        .unwrap_or_else(|| panic!("empresa 10 tem de aparecer no seletor: {corpo}"));
    assert!(
        empresa["fazendas"]
            .as_array()
            .unwrap()
            .iter()
            .any(|f| f["id"] == 20),
        "fazenda 20 tem de aparecer no seletor: {corpo}"
    );
    fs::remove_dir_all(dir).unwrap();
    common::limpar(&base, &nome).await;
    pool.close().await;
}

/// Negativo: sem concessão na fazenda 20, o seletor não a mostra, nem como empresa aberta por outra fazenda.
#[tokio::test]
async fn escopo_sem_concessao_na_fazenda_nao_mostra_a_fazenda() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    concessao_so_na_sub_area_101(&pool).await;
    let (app, dir) = app_com_casca(&pool, "escopo-neg").await;
    let cookie = common::sessao_para(&pool, PESSOA_SEM_CONCESSAO_NA_FAZENDA).await;
    let (status, corpo) = corpo_de(requisitar(&app, Some(&cookie), "/escopo").await).await;
    assert_eq!(status, StatusCode::OK, "{corpo}");
    assert!(
        !corpo.contains("\"id\":20"),
        "fazenda 20 não pode aparecer: {corpo}"
    );
    fs::remove_dir_all(dir).unwrap();
    common::limpar(&base, &nome).await;
    pool.close().await;
}
