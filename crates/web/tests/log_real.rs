mod common;

use axum::{
    body::Body,
    http::{Request, StatusCode, header},
};
use std::{
    io::Write,
    sync::{Arc, Mutex},
};
use tower::ServiceExt;
use web::log_global::instalar_log_com_saida;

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

fn pedido_login(cookie: &str, token: &str, valor_x: &str, cpf: &str, senha: &str) -> Request<Body> {
    let corpo = format!("cpf={cpf}&senha={senha}&destino=%2Fpainel");
    Request::builder()
        .method("POST")
        .uri("/entrar")
        .header(header::ORIGIN, "https://exemplo.test")
        .header("x-csrf-token", token)
        .header(header::COOKIE, cookie)
        .header("x-api-key", valor_x)
        .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
        .header(header::CONTENT_LENGTH, corpo.len().to_string())
        .body(Body::from(corpo))
        .unwrap()
}

// A mensagem de falha cita só o índice: o segredo sintético não entra em texto de teste nem em log.
fn sem_segredos(log: &str, segredos: &[&str]) {
    for (indice, secreto) in segredos.iter().enumerate() {
        assert!(
            !log.contains(secreto),
            "segredo da posição {indice} vazou no log"
        );
    }
}

#[tokio::test]
async fn log_real_de_handler_e_erro_sai_redigido() {
    let (pool, base, nome) = common::banco_isolado().await;
    let coletor = Coletor(Arc::new(Mutex::new(Vec::new())));
    instalar_log_com_saida("info", coletor.clone()).unwrap();

    let app = web::roteador(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        false,
    );
    let (cookie, token) = common::obter_sessao_inicial(&app).await;
    let valor_x = "chave-api-sintetica";
    let resposta = app
        .clone()
        .oneshot(pedido_login(
            &cookie,
            &token,
            valor_x,
            common::CPF_SINTETICO,
            "senha-correta",
        ))
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::SEE_OTHER);

    let (cookie_erro, token_erro) = common::obter_sessao_inicial(&app).await;
    sqlx::query("ALTER TABLE app.pessoa RENAME TO pessoa_indisponivel")
        .execute(&pool)
        .await
        .unwrap();
    let resposta_erro = app
        .clone()
        .oneshot(pedido_login(
            &cookie_erro,
            &token_erro,
            valor_x,
            common::CPF_SINTETICO,
            "senha-correta",
        ))
        .await
        .unwrap();
    assert_eq!(resposta_erro.status(), StatusCode::SERVICE_UNAVAILABLE);

    let log = String::from_utf8(coletor.0.lock().unwrap().clone()).unwrap();
    assert!(log.contains("tentativa de login"), "log ausente: {log}");
    assert!(log.contains("falha ao autenticar"), "log ausente: {log}");
    assert!(log.contains("[REDACTED]"), "log sem marcador: {log}");
    sem_segredos(
        &log,
        &[
            common::CPF_SINTETICO,
            "senha-correta",
            token.as_str(),
            cookie.as_str(),
            valor_x,
            token_erro.as_str(),
            cookie_erro.as_str(),
        ],
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}
