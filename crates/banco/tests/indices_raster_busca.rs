// Spec 020 T5.5.1 (R18, R23, R26): índices do raster e da busca, RLS forçada e CHECKs do catálogo.
// Banco descartável com PostGIS (PHATI_TEST_DATABASE_URL), via common::banco().

mod common;

use sqlx::{PgPool, Row};

// Ids próprios (9xxx): o banco de teste é compartilhado pelos testes do crate.
const EMPRESA: i64 = 9601;
const FAZENDA: i64 = 9602;

async fn semear_fazenda(pool: &PgPool) {
    sqlx::query("INSERT INTO app.empresa (id, nome) VALUES ($1, 'Empresa Sintetica Raster') ON CONFLICT DO NOTHING")
        .bind(EMPRESA)
        .execute(pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO app.fazenda (id, empresa_id, nome) VALUES ($1, $2, 'Fazenda Sintetica Raster') ON CONFLICT DO NOTHING")
        .bind(FAZENDA)
        .bind(EMPRESA)
        .execute(pool)
        .await
        .unwrap();
}

// Insere uma linha de raster válida com `caminho` e `formato` informados; devolve o erro, se houver.
async fn inserir(
    pool: &PgPool,
    nome: &str,
    caminho: &str,
    formato: &str,
    nodata: Option<f64>,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO app.raster_fonte
           (empresa_id, fazenda_id, nome, caminho_relativo, formato, srid, bandas, nodata,
            fonte, data_referencia, unidade, metodo, extensao)
         VALUES ($1, $2, $3, $4, $5, 4326, 1, $6, 'Sintetico', '2026-01-15', 'm', 'Sintetico',
            ST_GeomFromText('POLYGON((-45 -20, -44 -20, -44 -19, -45 -19, -45 -20))', 4326))",
    )
    .bind(EMPRESA)
    .bind(FAZENDA)
    .bind(nome)
    .bind(caminho)
    .bind(formato)
    .bind(nodata)
    .execute(pool)
    .await
    .map(|_| ())
}

#[tokio::test]
async fn indices_do_raster_existem_com_metodo_e_colunas_certas() {
    let pool = common::banco().await;
    for (nome, metodo, colunas) in [
        (
            "raster_fonte_escopo_idx",
            "btree",
            "(empresa_id, fazenda_id)",
        ),
        ("raster_fonte_extensao_idx", "gist", "(extensao)"),
        (
            "raster_fonte_nome_normalizado_idx",
            "btree",
            "app.normalizar_texto(nome)",
        ),
    ] {
        let linha = sqlx::query(
            "SELECT am.amname::text AS metodo,
                    pg_get_indexdef(ic.oid) AS definicao
             FROM pg_class ic
             JOIN pg_index i ON i.indexrelid = ic.oid
             JOIN pg_am am ON am.oid = ic.relam
             WHERE ic.relname = $1",
        )
        .bind(nome)
        .fetch_optional(&pool)
        .await
        .unwrap()
        .unwrap_or_else(|| panic!("índice ausente: {nome}"));
        let metodo_atual: String = linha.get("metodo");
        let definicao: String = linha.get("definicao");
        assert_eq!(metodo_atual, metodo, "método errado em {nome}");
        assert!(
            definicao.contains(colunas),
            "colunas erradas em {nome}: {definicao}"
        );
    }
    // A busca textual usa text_pattern_ops (prefixo), não o padrão do idioma.
    let definicao: String = sqlx::query_scalar(
        "SELECT pg_get_indexdef(oid) FROM pg_class WHERE relname = 'raster_fonte_nome_normalizado_idx'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(
        definicao.contains("text_pattern_ops"),
        "sem text_pattern_ops: {definicao}"
    );
}

#[tokio::test]
async fn raster_fonte_tem_rls_forcada_e_politica_de_escopo() {
    let pool = common::banco().await;
    let forcada: bool = sqlx::query_scalar(
        "SELECT relforcerowsecurity FROM pg_class WHERE oid = 'app.raster_fonte'::regclass",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(forcada, "RLS não forçada em app.raster_fonte");
    let politicas: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM pg_policies WHERE schemaname = 'app' AND tablename = 'raster_fonte' AND policyname = 'raster_fonte_escopo'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(politicas, 1, "política raster_fonte_escopo ausente");
}

#[tokio::test]
async fn plano_usa_indice_de_busca_por_prefixo_e_espacial() {
    let pool = common::banco().await;
    semear_fazenda(&pool).await;
    inserir(
        &pool,
        "Mdt Sintetico Plano",
        "plano/mdt-plano.tif",
        "geotiff",
        Some(255.0),
    )
    .await
    .unwrap();

    // Força o índice (o banco de teste tem poucas linhas): o plano tem de citar o índice.
    let mut conexao = pool.acquire().await.unwrap();
    sqlx::query("SET enable_seqscan = off")
        .execute(&mut *conexao)
        .await
        .unwrap();
    let plano_prefixo: Vec<String> = sqlx::query_scalar(
        "EXPLAIN SELECT id FROM app.raster_fonte WHERE app.normalizar_texto(nome) LIKE 'mdt%'",
    )
    .fetch_all(&mut *conexao)
    .await
    .unwrap();
    let texto_prefixo = plano_prefixo.join("\n");
    assert!(
        texto_prefixo.contains("raster_fonte_nome_normalizado_idx"),
        "plano sem índice textual: {texto_prefixo}"
    );

    let plano_espacial: Vec<String> = sqlx::query_scalar(
        "EXPLAIN SELECT id FROM app.raster_fonte WHERE extensao && ST_MakeEnvelope(-46, -21, -43, -18, 4326)",
    )
    .fetch_all(&mut *conexao)
    .await
    .unwrap();
    let texto_espacial = plano_espacial.join("\n");
    assert!(
        texto_espacial.contains("raster_fonte_extensao_idx"),
        "plano sem índice espacial: {texto_espacial}"
    );
}

#[tokio::test]
async fn catalogo_recusa_caminho_formato_e_nodata_fora_da_regra() {
    let pool = common::banco().await;
    semear_fazenda(&pool).await;

    // Caminho feliz: relativo, .tif, formato conhecido, nodata explícito.
    inserir(&pool, "Feliz Caminho", "ok/feliz.tif", "cog", Some(-9999.0))
        .await
        .expect("linha válida deve entrar");

    // Caminho com `..`, absoluto ou fora da extensão: CHECK recusa.
    for caminho in ["../fora.tif", "/abs/x.tif", "x.png"] {
        let erro = inserir(&pool, "Caminho Hostil", caminho, "geotiff", Some(0.0))
            .await
            .expect_err("caminho hostil deve ser recusado");
        assert!(
            erro.to_string()
                .contains("raster_fonte_caminho_relativo_check"),
            "recusa sem o CHECK do caminho para {caminho}: {erro}"
        );
    }
    // Formato fora de cog/geotiff: CHECK recusa.
    let erro_formato = inserir(&pool, "Formato Hostil", "ok/x.tif", "png", Some(0.0))
        .await
        .expect_err("formato fora da lista deve ser recusado");
    assert!(
        erro_formato
            .to_string()
            .contains("raster_fonte_formato_check"),
        "{erro_formato}"
    );
    // Nodata ausente não vira zero: NOT NULL recusa.
    let erro_nodata = inserir(&pool, "Sem Nodata", "ok/y.tif", "geotiff", None)
        .await
        .expect_err("nodata ausente deve ser recusado");
    assert!(erro_nodata.to_string().contains("nodata"), "{erro_nodata}");
}

// Regressão (revisão da T5.5.1): o papel app lê o catálogo do raster, mas não escreve nele; a escrita fica com o dono
// da migração. Cada operação roda na sua transação, porque um erro aborta a transação inteira.
async fn como_app(pool: &PgPool, sql: &'static str, id: i64) -> Result<u64, sqlx::Error> {
    let segredo = common::segredo(pool).await;
    let mut tx = banco::transacao_com_contexto(pool, 30, "", "10", "10", "20", &segredo)
        .await
        .expect("contexto da pessoa 30 com 'ver' na fazenda 20");
    sqlx::query("SET LOCAL ROLE app").execute(&mut *tx).await?;
    let linhas = sqlx::query(sql)
        .bind(id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    Ok(linhas)
}

#[tokio::test]
async fn papel_app_le_raster_fonte_mas_nao_escreve() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    // Raster na fazenda 20 da empresa 10, a única em que a pessoa 30 tem 'ver' (concessão do inserir_catalogo).
    let id: i64 = sqlx::query_scalar(
        "INSERT INTO app.raster_fonte (empresa_id, fazenda_id, nome, caminho_relativo, formato, srid, bandas, nodata, fonte, data_referencia, unidade, metodo, extensao)
         VALUES (10, 20, 'Base Papel', 'ok/base.tif', 'geotiff', 4326, 1, -9999, 'Sintetico', '2026-01-15', 'm', 'Sintetico',
                 ST_GeomFromText('POLYGON((-45 -20, -44 -20, -44 -19, -45 -19, -45 -20))', 4326))
         RETURNING id",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    // Controle positivo: app lê a linha da fazenda que a pessoa enxerga.
    let lidas = como_app(&pool, "SELECT id FROM app.raster_fonte WHERE id = $1", id)
        .await
        .expect("app pode ler o catálogo da fazenda com 'ver'");
    assert_eq!(lidas, 1, "controle positivo: app lê a linha");
    // Negativos: app não escreve, mesmo com 'ver' (permission denied, antes da RLS).
    let erro_insert = como_app(
        &pool,
        "INSERT INTO app.raster_fonte (empresa_id, fazenda_id, nome, caminho_relativo, formato, srid, bandas, nodata, fonte, data_referencia, unidade, metodo, extensao)
         SELECT empresa_id, fazenda_id, 'Copia Hostil', 'ok/copia.tif', formato, srid, bandas, nodata, fonte, data_referencia, unidade, metodo, extensao
         FROM app.raster_fonte WHERE id = $1",
        id,
    )
    .await
    .expect_err("app não pode inserir em raster_fonte");
    assert!(
        erro_insert
            .to_string()
            .contains("permission denied for table raster_fonte"),
        "{erro_insert}"
    );
    let erro_update = como_app(
        &pool,
        "UPDATE app.raster_fonte SET nome = 'Hostil' WHERE id = $1",
        id,
    )
    .await
    .expect_err("app não pode alterar raster_fonte");
    assert!(
        erro_update
            .to_string()
            .contains("permission denied for table raster_fonte"),
        "{erro_update}"
    );
    let erro_delete = como_app(&pool, "DELETE FROM app.raster_fonte WHERE id = $1", id)
        .await
        .expect_err("app não pode apagar em raster_fonte");
    assert!(
        erro_delete
            .to_string()
            .contains("permission denied for table raster_fonte"),
        "{erro_delete}"
    );
    // Limpeza: o banco de teste é compartilhado pelo crate; a linha é do dono, como foi inserida.
    sqlx::query("DELETE FROM app.raster_fonte WHERE id = $1")
        .bind(id)
        .execute(&pool)
        .await
        .unwrap();
}
