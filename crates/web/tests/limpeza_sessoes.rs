mod common;

use std::{
    io::Write,
    sync::{Arc, Mutex},
    time::Duration,
};
use web::agendar_limpeza_sessoes;

#[tokio::test]
async fn limpeza_remove_sessoes_vencidas_e_preserva_vigentes() {
    let (pool, base, nome) = common::banco_isolado().await;
    sqlx::query(
        "INSERT INTO tower_sessions.session (id, data, expiry_date) VALUES ('vencida', '\\x01', now() - interval '1 minute'), ('vigente', '\\x01', now() + interval '1 hour')",
    )
    .execute(&pool)
    .await
    .unwrap();
    let tarefa = agendar_limpeza_sessoes(pool.clone(), Duration::from_millis(50));
    let mut removeu = false;
    for _ in 0..40 {
        tokio::time::sleep(Duration::from_millis(50)).await;
        let vencidas: i64 =
            sqlx::query_scalar("SELECT count(*) FROM tower_sessions.session WHERE id = 'vencida'")
                .fetch_one(&pool)
                .await
                .unwrap();
        if vencidas == 0 {
            removeu = true;
            break;
        }
    }
    tarefa.abort();
    let _ = tarefa.await;
    let vigentes: i64 =
        sqlx::query_scalar("SELECT count(*) FROM tower_sessions.session WHERE id = 'vigente'")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(removeu, "sessão vencida permaneceu no store");
    assert_eq!(vigentes, 1, "sessão vigente foi removida");
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[derive(Clone)]
struct Coletor(Arc<Mutex<Vec<u8>>>);

impl Write for Coletor {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

// Falha do store no evento de lib: registra o erro redigido, espera o intervalo e tenta de novo.
#[tokio::test]
async fn limpeza_loga_erro_do_store_e_volta_a_tentar() {
    let (pool, base, nome) = common::banco_isolado().await;
    sqlx::query("ALTER TABLE tower_sessions.session RENAME TO session_indisponivel")
        .execute(&pool)
        .await
        .unwrap();
    let coletor = Coletor(Arc::new(Mutex::new(Vec::new())));
    web::log_global::instalar_log_com_saida("info", coletor.clone()).unwrap();
    let tarefa = agendar_limpeza_sessoes(pool.clone(), Duration::from_millis(10));
    let mut registrou = false;
    for _ in 0..100 {
        tokio::time::sleep(Duration::from_millis(20)).await;
        let log = String::from_utf8_lossy(&coletor.0.lock().unwrap()).into_owned();
        if log.matches("falha ao remover sessões vencidas").count() >= 2 {
            registrou = true;
            break;
        }
    }
    tarefa.abort();
    let _ = tarefa.await;
    common::limpar(&base, &nome).await;
    pool.close().await;
    assert!(
        registrou,
        "evento de falha não foi repetido após o intervalo"
    );
}
