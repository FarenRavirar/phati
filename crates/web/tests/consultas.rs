mod common;

use std::{
    collections::HashSet,
    sync::atomic::{AtomicUsize, Ordering},
};

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use tower::ServiceExt;
use tracing_subscriber::{
    layer::{Context, Layer, SubscriberExt},
    util::SubscriberInitExt,
};

static CONSULTAS: AtomicUsize = AtomicUsize::new(0);
// O contador é global do processo de teste: os testes deste arquivo não podem medir em paralelo.
static SERIALIZACAO: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

struct CamadaContador;

impl<S> Layer<S> for CamadaContador
where
    S: tracing::Subscriber + for<'a> tracing_subscriber::registry::LookupSpan<'a>,
{
    fn on_event(&self, evento: &tracing::Event<'_>, _ctx: Context<'_, S>) {
        if evento.metadata().target() == "sqlx::query" {
            CONSULTAS.fetch_add(1, Ordering::SeqCst);
        }
    }
}

fn instalar_contador() {
    let _ = tracing_subscriber::registry()
        .with(tracing_subscriber::filter::EnvFilter::new(
            "sqlx::query=debug",
        ))
        .with(CamadaContador)
        .try_init();
}

async fn obter(app: &Router, cookie: &str, uri: &str) -> (StatusCode, Vec<u8>) {
    let resposta = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(uri)
                .header(header::COOKIE, cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let status = resposta.status();
    let corpo = to_bytes(resposta.into_body(), 512 * 1024).await.unwrap();
    (status, corpo.to_vec())
}

async fn contar_consultas(app: &Router, cookie: &str, uri: &str) -> usize {
    CONSULTAS.store(0, Ordering::SeqCst);
    let (status, corpo) = obter(app, cookie, uri).await;
    assert_eq!(status, StatusCode::OK, "{uri}");
    assert!(!corpo.is_empty());
    CONSULTAS.load(Ordering::SeqCst)
}

async fn inserir_fazendas(pool: &sqlx::PgPool, inicio: i64, quantidade: i64) {
    let mut tx = pool.begin().await.unwrap();
    for deslocamento in 0..quantidade {
        let id = inicio + deslocamento;
        sqlx::query(
            "INSERT INTO app.fazenda (id, empresa_id, nome, area_ha, municipio)
             VALUES ($1, 10, $2, $3, 'Municipio Sintetico')",
        )
        .bind(id)
        .bind(format!("Fazenda Extra {deslocamento:02}"))
        .bind(Some(deslocamento as f64))
        .execute(&mut *tx)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, cargo_id)
             VALUES ($1, 30, 10, $2, 40)",
        )
        .bind(id + 10_000)
        .bind(id)
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    tx.commit().await.unwrap();
}

async fn inserir_subareas(pool: &sqlx::PgPool, inicio: i64, quantidade: i64) {
    let mut tx = pool.begin().await.unwrap();
    for deslocamento in 0..quantidade {
        let id = inicio + deslocamento;
        sqlx::query(
            "INSERT INTO app.sub_area (id, empresa_id, fazenda_id, pai_id, nome, nivel)
             VALUES ($1, 10, 20, 100, $2, 2)",
        )
        .bind(id)
        .bind(format!("Subarea Extra {deslocamento:02}"))
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    tx.commit().await.unwrap();
}

async fn plano(pool: &sqlx::PgPool, sql: &'static str) -> String {
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SET LOCAL enable_seqscan = off")
        .execute(&mut *tx)
        .await
        .unwrap();
    let linhas: Vec<(String,)> = sqlx::query_as(sql).fetch_all(&mut *tx).await.unwrap();
    tx.rollback().await.unwrap();
    linhas
        .into_iter()
        .map(|(linha,)| linha)
        .collect::<Vec<_>>()
        .join("\n")
}

#[tokio::test]
async fn consultas_em_lote_nao_crescem_com_n_sem_n_mais_um() {
    let _guarda = SERIALIZACAO.lock().await;
    instalar_contador();
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;

    let _ = obter(&app, &cookie, "/fazendas").await;
    let _ = obter(&app, &cookie, "/empresa/10/fazenda/20/arvore").await;
    let pequena = contar_consultas(&app, &cookie, "/fazendas").await;
    let arvore_pequena = contar_consultas(&app, &cookie, "/empresa/10/fazenda/20/arvore").await;
    assert!(pequena > 0 && arvore_pequena > 0);

    inserir_fazendas(&pool, 300, 26).await;
    inserir_subareas(&pool, 400, 12).await;
    assert_eq!(
        contar_consultas(&app, &cookie, "/fazendas").await,
        pequena,
        "inserir N fazendas não pode mudar o número de consultas"
    );
    assert_eq!(
        contar_consultas(&app, &cookie, "/empresa/10/fazenda/20/arvore").await,
        arvore_pequena,
        "inserir N sub-áreas não pode mudar o número de consultas (sem N+1)"
    );
    let (_, pagina) = obter(&app, &cookie, "/fazendas").await;
    let pagina: serde_json::Value = serde_json::from_slice(&pagina).unwrap();
    assert_eq!(
        pagina["itens"].as_array().unwrap().len(),
        25,
        "a listagem precisa manter o LIMIT de 25 itens"
    );
    let cookie_outra = common::sessao_para(&pool, 36).await;
    let (status, _) = obter(
        &app,
        &cookie_outra,
        "/empresa/10/fazenda/20/camadas.geojson",
    )
    .await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "o filtro de escopo/RLS precisa negar outra empresa"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

const INDICES_ESPERADOS: [&str; 22] = [
    "concessao_escopo_idx",
    "nivel_divisao_empresa_idx",
    "empresa_id_fazenda_idx",
    "sub_area_escopo_idx",
    "cargo_empresa_idx",
    "versao_escopo_idx",
    "valor_escopo_idx",
    "auditoria_pessoa_data_idx",
    "feicao_geometria_idx",
    "cargo_permissao_cargo_idx",
    "concessao_categoria_categoria_idx",
    "sub_area_pai_idx",
    "camada_escopo_idx",
    "versao_camada_escopo_idx",
    "feicao_escopo_idx",
    "valor_atributo_escopo_idx",
    "evento_auditoria_pessoa_idx",
    "alerta_estudo_escopo_idx",
    "fazenda_nome_normalizado_idx",
    "camada_nome_normalizado_idx",
    "feicao_chave_normalizada_idx",
    "valor_atributo_busca_idx",
];

async fn afirmar_explain(pool: &sqlx::PgPool, sql: &'static str, indice: &str) {
    let plano = plano(pool, sql).await;
    assert!(
        plano.contains(indice),
        "EXPLAIN deveria usar {indice}, veio: {plano}"
    );
}

#[tokio::test]
async fn indices_de_escopo_busca_e_gist_existem_e_aparecem_no_explain() {
    let _guarda = SERIALIZACAO.lock().await;
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let indices: HashSet<String> =
        sqlx::query_scalar("SELECT indexname::text FROM pg_indexes WHERE schemaname = 'app'")
            .fetch_all(&pool)
            .await
            .unwrap()
            .into_iter()
            .collect();
    for esperado in INDICES_ESPERADOS {
        assert!(indices.contains(esperado), "índice ausente: {esperado}");
    }
    let alerta_force: bool = sqlx::query_scalar(
        "SELECT c.relforcerowsecurity FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'app' AND c.relname = 'alerta_estudo'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(
        alerta_force,
        "alerta_estudo precisa de FORCE ROW LEVEL SECURITY"
    );

    for (sql, indice) in [
        (
            "EXPLAIN (FORMAT TEXT) SELECT id FROM app.fazenda
             WHERE app.normalizar_texto(nome) LIKE 'fazenda%'",
            "fazenda_nome_normalizado_idx",
        ),
        (
            "EXPLAIN (FORMAT TEXT) SELECT id FROM app.camada
             WHERE app.normalizar_texto(nome) LIKE 'camada%'",
            "camada_nome_normalizado_idx",
        ),
        (
            "EXPLAIN (FORMAT TEXT) SELECT id FROM app.feicao
             WHERE app.normalizar_texto(chave) LIKE 'feicao%'",
            "feicao_chave_normalizada_idx",
        ),
        (
            "EXPLAIN (FORMAT TEXT) SELECT id FROM app.valor_atributo
             WHERE chave = 'argila' AND app.normalizar_texto(valor) LIKE '3%'",
            "valor_atributo_busca_idx",
        ),
        (
            "EXPLAIN (FORMAT TEXT) SELECT id FROM app.feicao
             WHERE ST_Intersects(geometria, ST_MakeEnvelope(-48, -16, -46, -14, 4326))",
            "feicao_geometria_idx",
        ),
    ] {
        afirmar_explain(&pool, sql, indice).await;
    }
    common::limpar(&base, &nome).await;
    pool.close().await;
}

async fn token_csrf(app: &Router, cookie: &str) -> String {
    let resposta = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/entrar")
                .header(header::ACCEPT, "application/json")
                .header(header::COOKIE, cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let corpo = to_bytes(resposta.into_body(), 64 * 1024).await.unwrap();
    common::token_do_json(core::str::from_utf8(&corpo).unwrap())
}

async fn contar_consultas_post(
    app: &Router,
    cookie: &str,
    token: &str,
    uri: &str,
    corpo: &str,
) -> usize {
    CONSULTAS.store(0, Ordering::SeqCst);
    let resposta = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(uri)
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::CONTENT_LENGTH, corpo.len().to_string())
                .header(header::ORIGIN, "https://exemplo.test")
                .header(header::COOKIE, cookie)
                .header("x-csrf-token", token)
                .body(Body::from(corpo.to_owned()))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::OK, "{uri}");
    CONSULTAS.load(Ordering::SeqCst)
}

#[tokio::test]
#[allow(clippy::too_many_lines)] // mede as quatro contagens no mesmo cenário controlado
async fn arquivar_desarquivar_em_cascata_e_arquivadas_tem_contagem_de_consultas_fixa() {
    let _guarda = SERIALIZACAO.lock().await;
    instalar_contador();
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    sqlx::raw_sql(
        "INSERT INTO app.cargo_permissao (cargo_id, permissao_id)
             SELECT 40, id FROM app.permissao WHERE chave IN ('arquivar', 'desarquivar')
             ON CONFLICT DO NOTHING;
         INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id)
             VALUES (69, 30, 10, NULL, NULL, 40) ON CONFLICT DO NOTHING;",
    )
    .execute(&pool)
    .await
    .unwrap();
    let app = common::app_catalogo(&pool).await;
    let cookie = common::sessao_para(&pool, 30).await;
    let token = token_csrf(&app, &cookie).await;

    let _ = obter(&app, &cookie, "/fazenda/20/arquivar/dados").await;
    let _ = obter(&app, &cookie, "/arquivadas/dados?pagina=1").await;
    let confirmacao_pequena = contar_consultas(&app, &cookie, "/fazenda/20/arquivar/dados").await;
    let arquivadas_pequena = contar_consultas(&app, &cookie, "/arquivadas/dados?pagina=1").await;
    let arquivar_pequena = contar_consultas_post(
        &app,
        &cookie,
        &token,
        "/fazenda/20/arquivar",
        r#"{"efeitos":[0,4,0]}"#,
    )
    .await;
    let desarquivar_pequena =
        contar_consultas_post(&app, &cookie, &token, "/fazenda/20/desarquivar", "{}").await;

    inserir_subareas(&pool, 400, 20).await;
    for n in 0..30 {
        sqlx::query(
            "INSERT INTO app.fazenda (empresa_id, nome, municipio, arquivada_em, arquivada_por_id, arquivamento)
             VALUES (10, $1, '', now(), 30, gen_random_uuid())",
        )
        .bind(format!("Velha Consulta {n:02}"))
        .execute(&pool)
        .await
        .unwrap();
    }
    assert_eq!(
        contar_consultas(&app, &cookie, "/fazenda/20/arquivar/dados").await,
        confirmacao_pequena,
        "confirmação não pode crescer com o número de sub-áreas"
    );
    assert_eq!(
        contar_consultas(&app, &cookie, "/arquivadas/dados?pagina=1").await,
        arquivadas_pequena,
        "lista de arquivadas não pode crescer com o número de linhas"
    );
    assert_eq!(
        contar_consultas_post(
            &app,
            &cookie,
            &token,
            "/fazenda/20/arquivar",
            r#"{"efeitos":[0,24,0]}"#
        )
        .await,
        arquivar_pequena,
        "cascata de arquivar não pode virar laço por filho"
    );
    assert_eq!(
        contar_consultas_post(&app, &cookie, &token, "/fazenda/20/desarquivar", "{}").await,
        desarquivar_pequena,
        "cascata de desarquivar não pode virar laço por filho"
    );
    let (_, pagina) = obter(&app, &cookie, "/arquivadas/dados?pagina=1").await;
    let pagina: serde_json::Value = serde_json::from_slice(&pagina).unwrap();
    assert_eq!(pagina["itens"].as_array().unwrap().len(), 25);
    common::limpar(&base, &nome).await;
    pool.close().await;
}
