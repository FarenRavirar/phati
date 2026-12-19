mod common;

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
        "SELECT current_setting('lock_timeout')::interval = interval '5 seconds', current_setting('statement_timeout')::interval = interval '0'",
    )
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert!(lock_tx, "lock_timeout local deveria ser 5 s");
    assert!(statement_tx, "statement_timeout global deveria continuar 0");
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

// Limitação explícita: o job rust do CI provisiona só PostgreSQL, não PgBouncer; este teste
// exercita a conexão direta e prova o mesmo contrato de transação sem pooler. A configuração
// do PgBouncer (transaction + prepared statements) é conferida no teste estático abaixo.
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
