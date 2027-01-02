mod common;

use sqlx::{Connection, Row};
use std::{
    fs,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

#[test]
fn opcoes_do_pool_tem_timeouts_e_limites_definidos() {
    assert_eq!(banco::CONNECT_TIMEOUT_SECS, 5);
    assert_eq!(banco::ACQUIRE_TIMEOUT_SECS, 5);
    assert_eq!(banco::REQUEST_TIMEOUT_SECS, 30);
    assert_eq!(banco::LOCK_TIMEOUT_MS, 5_000);
    let opcoes = banco::pool_options();
    assert_eq!(opcoes.get_acquire_timeout(), Duration::from_secs(5));
    assert_eq!(opcoes.get_max_connections(), 10);
}

fn arquivos_rust(dir: &Path, saida: &mut Vec<PathBuf>) {
    for entrada in fs::read_dir(dir).unwrap() {
        let caminho = entrada.unwrap().path();
        if caminho.is_dir() {
            arquivos_rust(&caminho, saida);
        } else if caminho.extension().is_some_and(|ext| ext == "rs") {
            saida.push(caminho);
        }
    }
}

#[test]
fn nenhum_segundo_pool_no_codigo_de_producao() {
    let raiz = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let mut arquivos = Vec::new();
    for crate_dir in ["crates/banco/src", "crates/dominio/src", "crates/web/src"] {
        arquivos_rust(&raiz.join(crate_dir), &mut arquivos);
    }
    let marcadores = [
        "PgPoolOptions::new(",
        "PgPool::connect(",
        "PgPool::connect_lazy",
    ];
    let mut achados = Vec::new();
    for arquivo in arquivos {
        let texto = fs::read_to_string(&arquivo).unwrap();
        for marcador in marcadores {
            achados.extend(texto.matches(marcador).map(|_| (arquivo.clone(), marcador)));
        }
    }
    assert_eq!(
        achados.len(),
        1,
        "deve existir um único pool no código de produção: {achados:?}"
    );
    assert_eq!(achados[0].0, raiz.join("crates/banco/src/lib.rs"));
}

#[tokio::test]
async fn transacao_com_contexto_e_lock_timeout_local_sem_statement_timeout_global() {
    let preparo = common::banco().await;
    let segredo = common::segredo(&preparo).await;
    preparo.close().await;
    // Pool de uma conexão: a leitura depois do COMMIT usa a mesma conexão da transação.
    let url = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    let pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(1)
        .connect(&url)
        .await
        .unwrap();
    let (statement_global, lock_global): (String, String) = sqlx::query_as(
        "SELECT current_setting('statement_timeout'), current_setting('lock_timeout')",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(statement_global, "0", "statement_timeout global proibido");
    assert_eq!(lock_global, "0");
    let mut tx = banco::transacao_com_contexto(&pool, 30, "", "10", "10", "20", &segredo)
        .await
        .unwrap();
    let local: bool = sqlx::query_scalar("SELECT current_setting('app.pessoa', true) = '30'")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert!(local);
    let (lock_tx, statement_tx): (bool, bool) = sqlx::query_as(
        "SELECT current_setting('lock_timeout')::interval = interval '5 seconds', current_setting('statement_timeout')::interval = interval '30 seconds'",
    )
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert!(lock_tx, "lock_timeout local deveria ser 5 s");
    assert!(
        statement_tx,
        "statement_timeout local deveria ser 30 s (a global segue 0, medida acima)"
    );
    let argumento: i32 = sqlx::query_scalar("SELECT $1::integer")
        .bind(42)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(argumento, 42);
    tx.commit().await.unwrap();
    let limpo: bool =
        sqlx::query_scalar("SELECT NULLIF(current_setting('app.pessoa', true), '') IS NULL")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(limpo, "app.pessoa vazou para fora da transação");
    let lock_depois: String = sqlx::query_scalar("SELECT current_setting('lock_timeout')")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(lock_depois, "0", "lock_timeout local vazou após o COMMIT");
    pool.close().await;
}

#[tokio::test]
async fn conexao_que_aceita_tcp_mas_nao_fala_expira_em_cinco_segundos() {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let porta = listener.local_addr().unwrap().port();
    let tarefa = tokio::spawn(async move {
        let (_socket, _) = listener.accept().await.unwrap();
        tokio::time::sleep(Duration::from_secs(30)).await;
    });
    let inicio = Instant::now();
    let resultado = tokio::time::timeout(
        Duration::from_secs(8),
        banco::conectar(&format!("postgres://postgres@127.0.0.1:{porta}/phati")),
    )
    .await
    .expect("conectar deveria falhar em ~5 s, não esperar 8 s");
    assert!(
        matches!(
            resultado,
            Err(banco::ErroBanco::ConexaoTimeout)
                | Err(banco::ErroBanco::Sqlx(sqlx::Error::PoolTimedOut))
        ),
        "conexão lenta deveria falhar por timeout do pool: {resultado:?}"
    );
    let decorrido = inicio.elapsed();
    assert!(
        decorrido >= Duration::from_secs(4) && decorrido < Duration::from_secs(7),
        "tempo fora do connect_timeout de 5 s: {decorrido:?}"
    );
    tarefa.abort();
}

// Conexão direta, sem pooler: prova o mesmo contrato de transação de
// pgbouncer_transacao_prepared_statements_e_contexto_sem_vazamento (que exige PHATI_TEST_PGBOUNCER_URL).
// Desde a T1.8 o job rust do CI provisiona o PgBouncer; este caso continua como referência direta.
#[tokio::test]
async fn transacao_com_contexto_direta_nao_deixa_app_pessoa_vazar() {
    let preparo = common::banco().await;
    let segredo = common::segredo(&preparo).await;
    preparo.close().await;
    let url = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    let pool = banco::conectar(&url).await.unwrap();
    let mut tx = banco::transacao_com_contexto(&pool, 30, "", "10", "10", "20", &segredo)
        .await
        .unwrap();
    let local: bool = sqlx::query_scalar("SELECT current_setting('app.pessoa', true) = '30'")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert!(local);
    let argumento: i32 = sqlx::query_scalar("SELECT $1::integer")
        .bind(42)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(argumento, 42);
    tx.commit().await.unwrap();
    let limpo: bool =
        sqlx::query_scalar("SELECT NULLIF(current_setting('app.pessoa', true), '') IS NULL")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(
        limpo,
        "app.pessoa vazou para fora da transação na conexão direta"
    );
    pool.close().await;
}

#[test]
fn pool_e_pgbouncer_usam_um_unico_molde_de_configuracao() {
    let config = include_str!("../../../infra/rust/pgbouncer.ini");
    assert!(config.contains("auth_type = scram-sha-256"));
    assert!(config.contains("auth_file = /cfg/userlist.txt"));
    assert!(!config.contains("auth_type = trust"));
    assert!(config.contains("pool_mode = transaction"));
    assert!(config.contains("max_prepared_statements = 200"));
    assert!(config.contains("ignore_startup_parameters = extra_float_digits"));
    // pgbouncer não tem tcp_connect_timeout: o tempo de conexão ao servidor é server_connect_timeout.
    assert!(!config.contains("tcp_connect_timeout"));
    assert!(config.contains("server_connect_timeout = 5"));
}

// PgBouncer real em pool_mode=transaction (T1.8). A URL vem de PHATI_TEST_PGBOUNCER_URL, provisionada pelo CI
// (job rust do CI). Sem a variável, ou se a URL for a da conexão direta, o teste falha: não há pulo.
// Guarda puro: a URL do PgBouncer é a variável definida e não é a da conexão direta.
fn validar_url_pgbouncer(url: Option<String>, direta: &str) -> String {
    let url = url.expect("PHATI_TEST_PGBOUNCER_URL ausente: o teste exige o PgBouncer descartável");
    assert_ne!(
        url, direta,
        "PHATI_TEST_PGBOUNCER_URL aponta para a conexão direta"
    );
    url
}

fn url_do_pgbouncer() -> String {
    let direta = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    validar_url_pgbouncer(std::env::var("PHATI_TEST_PGBOUNCER_URL").ok(), &direta)
}

// Prova do pooler pelo próprio PgBouncer 1.26.1: a consola é o banco `pgbouncer`, que só existe no PgBouncer
// (usage.html, "Admin console": conectar como de costume ao banco pgbouncer). Usuário de admin_users (só no
// modelo de teste do CI). SHOW VERSION e SHOW CONFIG vêm do próprio pooler. Conexão direta ao PostgreSQL
// falha aqui com SQLSTATE 3D000 (banco pgbouncer inexistente). Simple query: a consola não aceita prepared statements.
async fn config_do_pgbouncer(url_pgb: &str) -> Result<Vec<(String, Option<String>)>, sqlx::Error> {
    let mut consola =
        sqlx::PgConnection::connect(&common::url_com_banco(url_pgb, "pgbouncer")).await?;
    let versao: String = sqlx::raw_sql("SHOW VERSION")
        .fetch_one(&mut consola)
        .await?
        .get(0);
    assert!(
        versao.starts_with("PgBouncer"),
        "consola não é PgBouncer: {versao}"
    );
    let linhas = sqlx::raw_sql("SHOW CONFIG").fetch_all(&mut consola).await?;
    consola.close().await?;
    Ok(linhas
        .iter()
        .map(|l| (l.get::<String, _>(0), l.get::<Option<String>, _>(1)))
        .collect())
}

fn valor_de(config: &[(String, Option<String>)], chave: &str) -> Option<String> {
    config
        .iter()
        .find(|(k, _)| k == chave)
        .and_then(|(_, v)| v.clone())
}

#[tokio::test]
async fn conexao_direta_reprova_a_prova_do_pgbouncer() {
    let direta = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    match config_do_pgbouncer(&direta).await {
        Err(sqlx::Error::Database(erro)) => assert_eq!(
            erro.code().as_deref(),
            Some("3D000"),
            "a direta deve falhar por banco pgbouncer inexistente (3D000): {erro}"
        ),
        outro => panic!("conexão direta não reprovou pela consola: {outro:?}"),
    }
}

async fn prova_pgbouncer_transaction(url_pgb: &str) {
    let config = config_do_pgbouncer(url_pgb).await.expect(
        "consola do PgBouncer indisponível: a URL não é um PgBouncer (ou é conexão direta)",
    );
    assert_eq!(
        valor_de(&config, "pool_mode").as_deref(),
        Some("transaction"),
        "pool_mode fora de transaction"
    );
    assert_eq!(
        valor_de(&config, "max_prepared_statements").as_deref(),
        Some("200")
    );
}

#[tokio::test]
async fn pgbouncer_transacao_prepared_statements_e_contexto_sem_vazamento() {
    let preparo = common::banco().await;
    let segredo = common::segredo(&preparo).await;
    preparo.close().await;
    // Um pool só: banco::conectar, o mesmo pool_options() do código de produção.
    let url_pgb = url_do_pgbouncer();
    prova_pgbouncer_transaction(&url_pgb).await;
    let pool = banco::conectar(&url_pgb)
        .await
        .expect("conecta pelo PgBouncer");

    // Prepared statements persistentes em transaction: cada consulta pode cair numa conexão de servidor diferente.
    for _ in 0..3 {
        let valor: i32 = sqlx::query_scalar("SELECT $1::integer")
            .bind(7)
            .fetch_one(&pool)
            .await
            .expect("prepared statement persistente pelo PgBouncer");
        assert_eq!(valor, 7);
    }
    // Caminho do persistent(false): usado nos comandos que não podem depender de prepared statement persistente.
    let sem_cache: i32 = sqlx::query_scalar("SELECT $1::integer")
        .bind(8)
        .persistent(false)
        .fetch_one(&pool)
        .await
        .expect("prepared statement não persistente pelo PgBouncer");
    assert_eq!(sem_cache, 8);

    // Contexto ausente: nada definido fora de transação.
    let ausente: bool =
        sqlx::query_scalar("SELECT NULLIF(current_setting('app.pessoa', true), '') IS NULL")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(ausente, "app.pessoa definido sem transação de contexto");

    // Primeira transação define 30; a segunda sobrescreve com 31; nenhuma vaza depois do COMMIT.
    for (pessoa, esperado) in [(30_i64, "30"), (31_i64, "31")] {
        let mut tx = banco::transacao_com_contexto(&pool, pessoa, "", "10", "10", "20", &segredo)
            .await
            .expect("transação com contexto pelo PgBouncer");
        let lido: String = sqlx::query_scalar("SELECT current_setting('app.pessoa', true)")
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        assert_eq!(lido, esperado, "contexto da transação não aplicado");
        tx.commit().await.unwrap();
        let depois: bool =
            sqlx::query_scalar("SELECT NULLIF(current_setting('app.pessoa', true), '') IS NULL")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert!(
            depois,
            "app.pessoa vazou para fora da transação pelo PgBouncer"
        );
    }
    pool.close().await;
}

#[test]
fn url_do_pgbouncer_recusa_ausente_e_conexao_direta() {
    let direta = "postgres://postgres@127.0.0.1:5432/phati";
    assert_eq!(
        validar_url_pgbouncer(
            Some("postgres://phati_pgb_teste@127.0.0.1:6432/phati".to_owned()),
            direta
        ),
        "postgres://phati_pgb_teste@127.0.0.1:6432/phati"
    );
    assert!(std::panic::catch_unwind(|| validar_url_pgbouncer(None, direta)).is_err());
    assert!(
        std::panic::catch_unwind(|| validar_url_pgbouncer(Some(direta.to_owned()), direta))
            .is_err(),
        "URL direta aceita como PgBouncer"
    );
}
