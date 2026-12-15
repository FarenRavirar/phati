mod common;
use std::time::{Duration, Instant};

#[test]
fn opcoes_de_pool_tem_timeout_de_cinco_segundos() {
    assert_eq!(banco::CONNECT_TIMEOUT_SECS, 5);
    let _ = banco::pool_options();
}

#[tokio::test]
async fn transacao_com_contexto_e_local() {
    let pool = common::banco().await;
    let segredo = common::segredo(&pool).await;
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
    let limpo: Option<String> = sqlx::query_scalar("SELECT current_setting('app.pessoa', true)")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(limpo, None);
}

#[tokio::test]
async fn conexao_que_aceita_tcp_mas_nao_fala_expira() {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let porta = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        let (_socket, _) = listener.accept().await.unwrap();
        tokio::time::sleep(Duration::from_secs(7)).await;
    });
    let inicio = Instant::now();
    let resultado = banco::conectar(&format!("postgres://postgres@127.0.0.1:{porta}/phati")).await;
    assert!(resultado.is_err());
    assert!(inicio.elapsed() >= Duration::from_secs(4));
    assert!(inicio.elapsed() < Duration::from_secs(7));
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
    assert_eq!(banco::REQUEST_TIMEOUT_SECS, 30);
}
