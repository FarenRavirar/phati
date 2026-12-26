mod common;

// A20 (R10, R21–R24): a RLS de `app.raster_fonte` é a barreira real. Sem ela, o `pode()` da fazenda e a
// checagem de sub-área em `raster.rs` não são o único limite. Fixtures com IDs próprios (9301–9302) para não
// colidirem com os outros testes que compartilham o banco descartável.
const OUTRA_EMPRESA: i64 = 2101;
const OUTRA_FAZENDA: i64 = 2102;
const RASTER_ALHEIO: i64 = 9301;
const RASTER_PROPRIO: i64 = 9302;

async fn inserir_raster(pool: &sqlx::PgPool, id: i64, empresa: i64, fazenda: i64, nome: &str) {
    sqlx::query(
        "INSERT INTO app.raster_fonte (id, empresa_id, fazenda_id, nome, caminho_relativo, formato, srid,
            bandas, nodata, fonte, data_referencia, unidade, metodo, extensao)
         VALUES ($1, $2, $3, $4, $5, 'cog', 4326, 1, -9999, 'Fonte sintetica', '2026-01-01', 'm',
            'Metodo sintetico', ST_GeomFromText('POLYGON((0 0,1 0,1 1,0 1,0 0))', 4326))
         ON CONFLICT DO NOTHING",
    )
    .bind(id)
    .bind(empresa)
    .bind(fazenda)
    .bind(nome)
    .bind(format!("sintetico/{id}.tif"))
    .execute(pool)
    .await
    .unwrap();
}

async fn inserir_fixtures(pool: &sqlx::PgPool) {
    sqlx::query("INSERT INTO app.empresa (id,nome) VALUES ($1,'Outra Empresa Sintetica') ON CONFLICT DO NOTHING")
        .bind(OUTRA_EMPRESA)
        .execute(pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO app.fazenda (id,empresa_id,nome) VALUES ($1,$2,'Outra Fazenda Sintetica') ON CONFLICT DO NOTHING",
    )
    .bind(OUTRA_FAZENDA)
    .bind(OUTRA_EMPRESA)
    .execute(pool)
    .await
    .unwrap();
    inserir_raster(
        pool,
        RASTER_ALHEIO,
        OUTRA_EMPRESA,
        OUTRA_FAZENDA,
        "Raster da outra empresa",
    )
    .await;
    inserir_raster(
        pool,
        RASTER_PROPRIO,
        10,
        20,
        "Raster da fazenda da pessoa 30",
    )
    .await;
}

#[tokio::test]
async fn raster_de_outra_empresa_nao_aparece_para_pessoa_sem_concessao_la() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    inserir_fixtures(&pool).await;
    let segredo = common::segredo(&pool).await;

    // Controle do dono: as duas fontes existem no catálogo.
    let do_dono: i64 =
        sqlx::query_scalar("SELECT count(*) FROM app.raster_fonte WHERE id IN ($1, $2)")
            .bind(RASTER_ALHEIO)
            .bind(RASTER_PROPRIO)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(do_dono, 2, "controle positivo: o dono vê as duas fontes");

    // Pessoa 30 tem concessão só em 10/20. Ela não pode ver a fonte da outra empresa, nem por id direto.
    let mut tx = banco::transacao_com_contexto(&pool, 30, "", "10", "10", "20", &segredo)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let visiveis: Vec<i64> =
        sqlx::query_scalar("SELECT id FROM app.raster_fonte WHERE id IN ($1, $2) ORDER BY id")
            .bind(RASTER_ALHEIO)
            .bind(RASTER_PROPRIO)
            .fetch_all(&mut *tx)
            .await
            .unwrap();
    assert_eq!(
        visiveis,
        vec![RASTER_PROPRIO],
        "pessoa 30 vê só a fonte da própria concessão; a da outra empresa não aparece"
    );
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn contexto_de_outra_empresa_nao_le_raster_alheio_nem_sem_contexto() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    inserir_fixtures(&pool).await;
    let segredo = common::segredo(&pool).await;

    // Caminho infeliz: contexto apontando para a empresa/fazenda alheia, com a pessoa de outra empresa.
    let mut tx = banco::transacao_com_contexto(
        &pool,
        30,
        "",
        &OUTRA_EMPRESA.to_string(),
        &OUTRA_EMPRESA.to_string(),
        &OUTRA_FAZENDA.to_string(),
        &segredo,
    )
    .await
    .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let alheios: i64 =
        sqlx::query_scalar("SELECT count(*) FROM app.raster_fonte WHERE empresa_id = $1")
            .bind(OUTRA_EMPRESA)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    assert_eq!(alheios, 0, "pessoa 30 não vê raster da empresa alheia");
    tx.rollback().await.unwrap();

    // Caminho infeliz: sem contexto de sessão nenhuma linha de raster é visível para o papel app.
    let mut sem_contexto = pool.begin().await.unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *sem_contexto)
        .await
        .unwrap();
    let total: i64 =
        sqlx::query_scalar("SELECT count(*) FROM app.raster_fonte WHERE id IN ($1, $2)")
            .bind(RASTER_ALHEIO)
            .bind(RASTER_PROPRIO)
            .fetch_one(&mut *sem_contexto)
            .await
            .unwrap();
    assert_eq!(total, 0, "sem contexto, nenhuma fonte raster aparece");
    sem_contexto.rollback().await.unwrap();
}
