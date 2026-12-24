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
    let (status_atributos, atributos) =
        busca(&app, &cookie, "/empresa/10/fazenda/20/busca?alvo=atributo").await;
    assert_eq!(status_atributos, StatusCode::OK, "busca de atributo");
    assert_eq!(atributos["total"], 2);
    assert_eq!(ids(&atributos), vec![203, 205]);
    for item in atributos["itens"].as_array().unwrap() {
        assert_eq!(item["feicao_id"], 91);
        assert_eq!(item["escopo"]["sub_area_id"], 101);
    }

    // Imóvel: a fazenda que contém a sub-área concedida aparece (Django `_consulta_fazendas`, com
    // `fazendas_das_sub_areas`; servidor/territorio/testes/test_listagem.py::test_concessao_de_sub_area_acha_so_ela_e_a_descendente_e_nao_a_irma).
    // A fazenda 21 (outra, sem sub-área concedida) continua de fora.
    let (status_imoveis, imoveis) = busca(&app, &cookie, "/empresa/10/busca?texto=Fazenda").await;
    assert_eq!(status_imoveis, StatusCode::OK, "busca de imóvel");
    assert_eq!(imoveis["total"], 1, "só a fazenda 20: {imoveis}");
    let texto_imoveis = imoveis.to_string();
    assert!(
        texto_imoveis.contains("Fazenda Sintetica A"),
        "fazenda 20 aparece: {imoveis}"
    );
    assert!(
        !texto_imoveis.contains("Fazenda Sintetica B"),
        "fazenda 21 fica de fora: {imoveis}"
    );

    drop(app);
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn coordenada_de_raster_de_sub_area_irma_nao_vaza() {
    let (pool, base, nome, raiz) = banco_raster_isolado().await;
    let app = app_raster(&pool, Some(raiz.path())).await;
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
}

/// Feições 95 (sub-área 102, descendente de 101) e 96 (sub-área 105, irmã de 101, sob 100) com atributo restrito,
/// e as pessoas 39 (curador de empresa inteira, fazenda nula) e 40 (curador só na sub-área 101).
async fn inserir_descendente_e_irma(pool: &sqlx::PgPool) {
    sqlx::query(
        "INSERT INTO app.pessoa (id, cpf, senha_hash) VALUES
            (39, 'removido:39', 'hash'), (40, 'removido:40', 'hash')",
    )
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id) VALUES
            (70, 39, 10, NULL, NULL, 41), (71, 40, 10, 20, 101, 41)",
    )
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app.sub_area (id, empresa_id, fazenda_id, pai_id, nome, nivel)
         VALUES (105, 10, 20, 100, 'Subarea Sintetica Irma', 2)",
    )
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app.feicao (id, empresa_id, fazenda_id, sub_area_id, versao_id, geometria, chave) VALUES
            (95, 10, 20, 102, 81, ST_GeomFromText('POINT(-47.01 -15.01)',4326), 'feicao-neta'),
            (96, 10, 20, 105, 81, ST_GeomFromText('POINT(-47.02 -15.02)',4326), 'feicao-irma')",
    )
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app.valor_atributo
             (id, empresa_id, fazenda_id, sub_area_id, feicao_id, chave, valor, origem, unidade, fonte,
              data_referencia, metodo, situacao, ressalva, restrito, oculto, categoria) VALUES
            (209, 10, 20, 102, 95, 'restrito_neta', 'segredo-neta', 'medicao', '%', 'Fonte sintetica',
             DATE '2026-01-15', 'campo', 'vigente', 'Dado sintetico.', true, false, 'pesquisa'),
            (210, 10, 20, 105, 96, 'restrito_irma', 'segredo-irma', 'medicao', '%', 'Fonte sintetica',
             DATE '2026-01-15', 'campo', 'vigente', 'Dado sintetico.', true, false, 'pesquisa')",
    )
    .execute(pool)
    .await
    .unwrap();
}

/// Cabeçalhos das respostas de busca e de coordenada: dado por pessoa, então `private, no-cache` e `Vary: Cookie`
/// (mesmo padrão de catálogo, fazenda e tile), para que cache compartilhado não sirva a resposta a outra pessoa.
#[tokio::test]
async fn busca_e_coordenada_respondem_privadas_e_variam_por_cookie() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;

    for uri in [
        "/empresa/10/busca?texto=Fazenda",
        "/empresa/10/fazenda/20/busca?alvo=feicao&texto=feicao",
        "/empresa/10/fazenda/20/coordenada?crs=EPSG%3A4326&lon=-47&lat=-15",
    ] {
        let resposta = pedido(&app, uri, Some(&cookie), false).await;
        assert_eq!(resposta.status(), StatusCode::OK, "{uri}");
        assert_eq!(
            resposta.headers()[header::CACHE_CONTROL],
            "private, no-cache",
            "{uri}"
        );
        assert_eq!(resposta.headers()[header::VARY], "Cookie", "{uri}");
    }

    drop(app);
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn atributo_restrito_de_sub_area_descendente_e_de_empresa_inteira_entra() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    inserir_descendente_e_irma(&pool).await;
    let app = common::app_catalogo(&pool).await;
    let busca_segredo = "/empresa/10/fazenda/20/busca?alvo=atributo&texto=segredo";

    // 40 é curadora só da sub-área 101: a descendente 102 (209) entra; a irmã 105 (210) e a ancestral 100
    // (201 e 202) ficam de fora. Curador lê restrito sem categoria (`atributo_visivel`).
    let cookie_40 = common::sessao_para(&pool, 40).await;
    let (status, corpo) = busca(&app, &cookie_40, busca_segredo).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(corpo["total"], 1);
    assert_eq!(ids(&corpo), vec![209]);

    // 39 tem concessão de empresa inteira (fazenda nula): alcança a fazenda 20 em todas as sub-áreas.
    let cookie_39 = common::sessao_para(&pool, 39).await;
    let (status, corpo) = busca(&app, &cookie_39, busca_segredo).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(corpo["total"], 4);
    assert_eq!(ids(&corpo), vec![201, 202, 209, 210]);

    // Outra empresa: a pessoa 36 tem concessão só na empresa 11; a fazenda 20 da empresa 10 responde 404 igual ao inexistente.
    let cookie_36 = common::sessao_para(&pool, 36).await;
    let alheia = texto(pedido(&app, busca_segredo, Some(&cookie_36), false).await).await;
    let inexistente = texto(
        pedido(
            &app,
            "/empresa/10/fazenda/999/busca?alvo=atributo&texto=segredo",
            Some(&cookie_36),
            false,
        )
        .await,
    )
    .await;
    assert_eq!(alheia.0, StatusCode::NOT_FOUND);
    assert_eq!(alheia, inexistente);

    drop(app);
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn atributo_restrito_e_oculto_so_para_quem_pode_ler() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    // 201 (restrito) e 202 (oculto) têm categoria 'pesquisa' e estão na fazenda 20, sub-área 100.
    let busca_segredo = "/empresa/10/fazenda/20/busca?alvo=atributo&texto=segredo";

    // Usuário sem categoria (33) não vê: nem pelo texto, nem pela chave. Status 200 e lista vazia, não só contagem.
    let cookie_33 = common::sessao_para(&pool, 33).await;
    let (status, sem_categoria) = busca(&app, &cookie_33, busca_segredo).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(sem_categoria["total"], 0);
    assert_eq!(sem_categoria["itens"], serde_json::json!([]));
    let (status, por_chave) = busca(
        &app,
        &cookie_33,
        "/empresa/10/fazenda/20/busca?alvo=atributo&chave=restrito",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(por_chave["total"], 0);
    assert_eq!(por_chave["itens"], serde_json::json!([]));

    // Quem tem a categoria pesquisa (34, usuário; 32, técnico) vê os dois: 201 e 202.
    for pessoa in [32, 34] {
        let cookie = common::sessao_para(&pool, pessoa).await;
        let (_, corpo) = busca(&app, &cookie, busca_segredo).await;
        assert_eq!(corpo["total"], 2, "pessoa {pessoa} tem a categoria");
        assert_eq!(ids(&corpo), vec![201, 202], "pessoa {pessoa}");
    }
    // Administrador (30) e curador (31) leem sempre (regra de `atributo_visivel`).
    for pessoa in [30, 31] {
        let cookie = common::sessao_para(&pool, pessoa).await;
        let (_, corpo) = busca(&app, &cookie, busca_segredo).await;
        assert_eq!(corpo["total"], 2, "pessoa {pessoa} lê sempre");
        assert_eq!(ids(&corpo), vec![201, 202], "pessoa {pessoa}");
    }

    drop(app);
    common::limpar(&base, &nome).await;
}

/// Pessoa 44: técnico comum (mantido, sem categoria) e curador temporário na fazenda 20, que expira 2 s depois de
/// inserido. Pessoa 45: curador com concessão sem fim. Ambas mantêm a concessão de técnico, que não lê o restrito.
async fn inserir_curadores_de_vigencia(pool: &sqlx::PgPool) {
    sqlx::query(
        "INSERT INTO app.pessoa (id, cpf, senha_hash) VALUES (44, 'removido:44', 'hash'), (45, 'removido:45', 'hash')",
    )
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id, inicio, fim) VALUES
            (74, 44, 10, 20, NULL, 42, now(), NULL),
            (75, 44, 10, 20, NULL, 41, now(), NULL),
            (76, 45, 10, 20, NULL, 41, now(), NULL),
            (77, 45, 10, 20, NULL, 42, now(), NULL)",
    )
    .execute(pool)
    .await
    .unwrap();
}

/// Busca de atributo como o handler faz (transação REPEATABLE READ com contexto e `SET LOCAL ROLE app`), com uma
/// pausa opcional depois do BEGIN: simula a concessão que expira entre o início da transação e a consulta.
/// Prazo de 2 s começa depois do BEGIN: no início da transação a concessão ainda vale (conferido em `atributos_com_pausa`).
/// Feito antes do SET ROLE app: o papel app só lê app.concessao, não altera (permission denied, medido no CI).
async fn encurtar_prazo_da_concessao(tx: &mut sqlx::Transaction<'_, sqlx::Postgres>) {
    sqlx::query(
        "UPDATE app.concessao SET fim = clock_timestamp() + interval '2 seconds' WHERE id = 75",
    )
    .execute(&mut **tx)
    .await
    .unwrap();
}

async fn atributos_com_pausa(
    pool: &sqlx::PgPool,
    pessoa: i64,
    pausa_s: Option<f64>,
) -> (i64, Vec<i64>) {
    let segredo: Vec<u8> =
        sqlx::query_scalar("SELECT segredo FROM app.rls_segredo ORDER BY id LIMIT 1")
            .fetch_one(pool)
            .await
            .unwrap();
    let escopo = banco::escopo_da_pessoa(pool, pessoa, &segredo)
        .await
        .unwrap();
    let mut tx = banco::transacao_com_contexto_repetivel(
        pool,
        pessoa,
        &escopo.plataforma,
        &escopo.empresas,
        &escopo.empresas_de_fazendas,
        &escopo.fazendas,
        &segredo,
    )
    .await
    .unwrap();
    if pausa_s.is_some() {
        encurtar_prazo_da_concessao(&mut tx).await;
    }
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    if let Some(segundos) = pausa_s {
        let vigentes: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM app.vinculos_com_base($1, statement_timestamp()) WHERE concessao_id = 75",
        )
        .bind(pessoa)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        assert!(vigentes > 0, "concessão deve valer no início da transação");
        sqlx::query("SELECT pg_sleep($1)")
            .bind(segundos)
            .execute(&mut *tx)
            .await
            .unwrap();
    }
    let pedido = banco::busca::Pedido {
        texto: "segredo".to_owned(),
        chave: None,
        pagina: 1,
        tamanho: 25,
    };
    let pagina = banco::busca::buscar_atributos(&mut tx, 10, 20, pessoa, &pedido)
        .await
        .unwrap();
    tx.rollback().await.unwrap();
    let mut ids: Vec<i64> = pagina.itens.iter().map(|item| item.identificador).collect();
    ids.sort_unstable();
    (pagina.total, ids)
}

/// Regressão (CodeRabbit, busca.rs): `vinculos_com_base` usa o instante da consulta. Com `now()`, a concessão
/// temporária de curador que expira depois do BEGIN ainda contava e o restrito 201/202 vazava. Caminho feliz: curador
/// com concessão válida lê 201 e 202; caminho infeliz: depois da expiração, a concessão comum não lê o restrito.
#[tokio::test]
async fn concessao_de_curador_que_expira_depois_do_begin_nao_libera_restrito() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    inserir_curadores_de_vigencia(&pool).await;

    let (total, ids_validos) = atributos_com_pausa(&pool, 45, None).await;
    assert_eq!(total, 2, "curador com concessão válida lê o restrito");
    assert_eq!(ids_validos, vec![201, 202]);

    let (total, ids_expiradas) = atributos_com_pausa(&pool, 44, Some(3.0)).await;
    assert_eq!(
        total, 0,
        "concessão de curador expirada não libera o restrito"
    );
    assert_eq!(ids_expiradas, Vec::<i64>::new());

    common::limpar(&base, &nome).await;
}
