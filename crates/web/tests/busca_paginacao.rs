// Spec 020 T5.5.4 (R18, R23, R27; A19): paginação com contrato fixo, ordenação estável, escape de texto,
// número fixo de consultas (sem N+1) e EXPLAIN que prova o uso do índice de busca.
mod common;

use axum::http::{StatusCode, header};
use common::busca::{busca, coletor_de_consultas, consultas, inserir_lote, pedido};
use serde_json::Value;

fn nomes(corpo: &Value) -> Vec<String> {
    corpo["itens"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["nome"].as_str().unwrap().to_owned())
        .collect()
}

#[tokio::test]
async fn pagina_padrao_1_e_tamanho_25_com_maximo_100() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    inserir_lote(&pool, 30).await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;

    // Sem pagina nem tamanho: página 1 com 25 itens, total 30.
    let (status, primeira) = busca(&app, &cookie, "/empresa/10/busca?texto=Lote").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(primeira["pagina"], 1);
    assert_eq!(primeira["tamanho"], 25);
    assert_eq!(primeira["total"], 30);
    assert_eq!(primeira["itens"].as_array().unwrap().len(), 25);

    // Página 2 traz o resto (5 itens), sem repetir a página 1.
    let (_, segunda) = busca(&app, &cookie, "/empresa/10/busca?texto=Lote&pagina=2").await;
    assert_eq!(segunda["pagina"], 2);
    assert_eq!(segunda["itens"].as_array().unwrap().len(), 5);
    let vistos: Vec<String> = [nomes(&primeira), nomes(&segunda)].concat();
    let mut unicos = vistos.clone();
    unicos.sort();
    unicos.dedup();
    assert_eq!(
        unicos.len(),
        30,
        "as duas páginas juntas cobrem os 30 sem repetir"
    );

    // Tamanho 100 é o máximo aceito: 30 cabem numa página.
    let (status, cheia) = busca(&app, &cookie, "/empresa/10/busca?texto=Lote&tamanho=100").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cheia["tamanho"], 100);
    assert_eq!(cheia["itens"].as_array().unwrap().len(), 30);

    drop(app);
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn tamanho_acima_de_100_ou_nao_numerico_e_400() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;

    for tamanho in ["101", "0", "-1", "abc", "1.5"] {
        let uri = format!("/empresa/10/busca?texto=x&tamanho={tamanho}");
        let resposta = pedido(&app, &uri, Some(&cookie), false).await;
        assert_eq!(
            resposta.status(),
            StatusCode::BAD_REQUEST,
            "tamanho {tamanho} deveria ser 400"
        );
    }

    drop(app);
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn pagina_invalida_ou_negativa_cai_em_1_e_pagina_grande_vem_vazia() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    inserir_lote(&pool, 30).await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;

    for pagina in ["abc", "0", "-3", ""] {
        let uri = format!("/empresa/10/busca?texto=Lote&pagina={pagina}");
        let (status, corpo) = busca(&app, &cookie, &uri).await;
        assert_eq!(status, StatusCode::OK, "página {pagina:?} não é erro");
        assert_eq!(corpo["pagina"], 1, "página {pagina:?} cai em 1");
        assert_eq!(corpo["itens"].as_array().unwrap().len(), 25);
    }

    // Página além do fim: 200, lista vazia, total mantido.
    let (status, grande) = busca(&app, &cookie, "/empresa/10/busca?texto=Lote&pagina=999").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(grande["pagina"], 999);
    assert_eq!(grande["total"], 30);
    assert!(grande["itens"].as_array().unwrap().is_empty());

    // Página maior que i64 também não estoura: cai em 1, sem 500.
    let (status, estouro) = busca(
        &app,
        &cookie,
        "/empresa/10/busca?texto=Lote&pagina=99999999999999999999999",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(estouro["pagina"], 1);

    drop(app);
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn texto_com_nul_ou_mais_de_100_caracteres_e_400_e_100_passa() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;

    let com_nul = pedido(&app, "/empresa/10/busca?texto=abc%00", Some(&cookie), false).await;
    assert_eq!(com_nul.status(), StatusCode::BAD_REQUEST);

    let longo = "a".repeat(101);
    let resposta = pedido(
        &app,
        &format!("/empresa/10/busca?texto={longo}"),
        Some(&cookie),
        false,
    )
    .await;
    assert_eq!(resposta.status(), StatusCode::BAD_REQUEST);

    let limite = "a".repeat(100);
    let (status, corpo) = busca(&app, &cookie, &format!("/empresa/10/busca?texto={limite}")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(corpo["total"], 0);

    drop(app);
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn exato_vem_antes_do_prefixo_e_empate_sai_por_identificador() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    // Nomes de teste: "Alfa" exato, "Álfa" exato sem o acento, com id maior (empate; o índice de nome ativo único recusa "ALFA"), "Alfa Norte" e "Alfa Sul" por prefixo.
    sqlx::query(
        "INSERT INTO app.fazenda (id, empresa_id, nome) VALUES
            (340, 10, 'Alfa Sul'), (341, 10, 'Alfa'), (342, 10, 'Álfa'), (343, 10, 'Alfa Norte')",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id)
         VALUES (90, 30, 10, NULL, NULL, 40)",
    )
    .execute(&pool)
    .await
    .unwrap();
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;

    let (status, corpo) = busca(&app, &cookie, "/empresa/10/busca?texto=alfa").await;
    assert_eq!(status, StatusCode::OK);
    // Exatos primeiro (341 e 342, empate pelo identificador), depois os de prefixo em ordem de nome.
    let ids: Vec<i64> = corpo["itens"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["identificador"].as_i64().unwrap())
        .collect();
    assert_eq!(ids, vec![341, 342, 343, 340]);

    drop(app);
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn acento_nao_muda_o_resultado_e_curinga_e_literal() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    sqlx::query(
        "INSERT INTO app.fazenda (id, empresa_id, nome) VALUES (350, 10, 'Águas Claras'), (351, 10, '%Caso 100')",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id)
         VALUES (90, 30, 10, NULL, NULL, 40)",
    )
    .execute(&pool)
    .await
    .unwrap();
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;

    // "aguas" sem acento acha "Águas Claras" (normalização dos índices, 0002).
    let (_, sem_acento) = busca(&app, &cookie, "/empresa/10/busca?texto=aguas").await;
    assert_eq!(nomes(&sem_acento), vec!["Águas Claras"]);

    // "%" e "_" são literais: nenhum nome começa com "_", e "%" acha só o nome que começa com "%".
    let (_, por_percentual) = busca(&app, &cookie, "/empresa/10/busca?texto=%25").await;
    assert_eq!(nomes(&por_percentual), vec!["%Caso 100"]);
    let (_, por_sublinhado) = busca(&app, &cookie, "/empresa/10/busca?texto=_").await;
    assert_eq!(por_sublinhado["total"], 0);

    drop(app);
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn html_hostil_sai_como_texto_literal_em_json() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    sqlx::query(
        "INSERT INTO app.fazenda (id, empresa_id, nome) VALUES (352, 10, '<script>alert(1)</script>')",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id)
         VALUES (90, 30, 10, NULL, NULL, 40)",
    )
    .execute(&pool)
    .await
    .unwrap();
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;

    let resposta = pedido(
        &app,
        "/empresa/10/busca?texto=%3Cscript%3E",
        Some(&cookie),
        false,
    )
    .await;
    assert_eq!(resposta.status(), StatusCode::OK);
    assert_eq!(resposta.headers()[header::CONTENT_TYPE], "application/json");
    let (_, corpo) = common::busca::texto(resposta).await;
    let json: Value = serde_json::from_str(&corpo).unwrap();
    assert_eq!(json["itens"][0]["nome"], "<script>alert(1)</script>");

    drop(app);
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn numero_de_consultas_nao_cresce_com_os_itens() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    inserir_lote(&pool, 25).await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;

    // Mesma busca, com 2 itens e com 25 itens na página: o número de consultas SQL é o mesmo (sem N+1).
    let (coletor, _guarda) = coletor_de_consultas();
    let antes = consultas(&coletor);
    let (_, poucos) = busca(&app, &cookie, "/empresa/10/busca?texto=Lote&tamanho=2").await;
    let depois_de_poucos = consultas(&coletor);
    let (_, muitos) = busca(&app, &cookie, "/empresa/10/busca?texto=Lote&tamanho=25").await;
    let depois_de_muitos = consultas(&coletor);

    assert_eq!(poucos["itens"].as_array().unwrap().len(), 2);
    assert_eq!(muitos["itens"].as_array().unwrap().len(), 25);
    let custo_poucos = depois_de_poucos - antes;
    let custo_muitos = depois_de_muitos - depois_de_poucos;
    assert!(custo_poucos > 0, "o coletor enxergou as consultas");
    assert_eq!(
        custo_poucos, custo_muitos,
        "2 itens e 25 itens custam o mesmo número de consultas"
    );

    drop(app);
    common::limpar(&base, &nome).await;
}

/// Massa representativa (plan.md, A19: 10 mil linhas): com poucas linhas o planejador prefere o índice de escopo
/// e a medição não diz nada sobre o índice de busca. Feições e valores ficam na fazenda 20, vigentes (versão 80).
async fn inserir_massa(pool: &sqlx::PgPool) {
    sqlx::query(
        "INSERT INTO app.fazenda (id, empresa_id, nome)
         SELECT 10000 + n, 10, 'Fazenda Massa ' || n FROM generate_series(1, 10000) n",
    )
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app.feicao (id, empresa_id, fazenda_id, sub_area_id, versao_id, geometria, chave)
         SELECT 10000 + n, 10, 20, 100, 80, ST_SetSRID(ST_MakePoint(-47 + n * 0.00001, -15), 4326),
                'massa-' || n
         FROM generate_series(1, 10000) n",
    )
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app.valor_atributo (id, empresa_id, fazenda_id, sub_area_id, feicao_id, chave, valor, origem,
                unidade, fonte, data_referencia, metodo, situacao, ressalva, restrito, oculto, categoria)
         SELECT 10000 + n, 10, 20, 100, 10000 + n, 'argila', n::text, 'medicao', '%', 'Fonte sintetica',
                DATE '2026-01-15', 'campo', 'vigente', 'Dado sintetico.', false, false, NULL
         FROM generate_series(1, 10000) n",
    )
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("ANALYZE app.fazenda, app.feicao, app.valor_atributo")
        .execute(pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn explain_usa_o_indice_de_busca_de_cada_alvo() {
    use banco::busca::{SQL_ATRIBUTO_PAGINA, SQL_FAZENDA_PAGINA, SQL_FEICAO_PAGINA};

    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    inserir_massa(&pool).await;

    // Com seq scan desligado, o plano só usa índice se o índice existir e servir à consulta (A19).
    // `AssertSqlSafe`: o SQL é constante do crate `banco`, sem entrada de usuário.
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SET LOCAL enable_seqscan = off")
        .execute(&mut *tx)
        .await
        .unwrap();

    let fazenda: Vec<String> =
        sqlx::query_scalar(sqlx::AssertSqlSafe(format!("EXPLAIN {SQL_FAZENDA_PAGINA}")))
            .bind(10_i64)
            // Prefixo seletivo (1 linha de 10 mil): com prefixo que casa com tudo, o bitmap do escopo é mais barato.
            .bind("fazenda massa 9999")
            .bind(25_i64)
            .bind(0_i64)
            .fetch_all(&mut *tx)
            .await
            .unwrap();
    let feicao: Vec<String> =
        sqlx::query_scalar(sqlx::AssertSqlSafe(format!("EXPLAIN {SQL_FEICAO_PAGINA}")))
            .bind(10_i64)
            .bind(20_i64)
            .bind("massa-9999")
            .bind(25_i64)
            .bind(0_i64)
            .fetch_all(&mut *tx)
            .await
            .unwrap();
    let atributo: Vec<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "EXPLAIN {SQL_ATRIBUTO_PAGINA}"
    )))
    .bind(10_i64)
    .bind(20_i64)
    .bind("9999")
    .bind(Some("argila"))
    .bind(30_i64)
    .bind(25_i64)
    .bind(0_i64)
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();

    let fazenda = fazenda.join("\n");
    let feicao = feicao.join("\n");
    let atributo = atributo.join("\n");
    assert!(
        fazenda.contains("fazenda_nome_normalizado_idx"),
        "imóvel sem o índice de nome normalizado:\n{fazenda}"
    );
    assert!(
        feicao.contains("feicao_chave_normalizada_idx"),
        "feição sem o índice de chave normalizada:\n{feicao}"
    );
    assert!(
        atributo.contains("valor_atributo_busca_idx"),
        "atributo sem o índice de chave e valor normalizado:\n{atributo}"
    );

    common::limpar(&base, &nome).await;
}
