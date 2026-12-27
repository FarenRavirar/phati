// Spec 021 Fase 2, F2 (T2.2 e T2.3): log e auditoria do convite. Captura a camada global de `tracing` (DEBUG) durante um
// convite de CPF novo e um de CPF existente. A senha da resposta, o CPF e o e-mail não aparecem no log nem no detalhe da
// auditoria. Arquivo próprio: o subscriber global não divide com outros testes. Dados sintéticos.
mod common;

use axum::http::StatusCode;
use common::Coletor;
use common::convite::{cenario, pessoa_existente};
use common::smtp::{esperar_mensagens, servidor_smtp};
use std::time::Duration;
use web::log_global::instalar_log_com_saida;

const CPF_NOVO: &str = "12345678909";
const CPF_NOVO_COM_PONTUACAO: &str = "123.456.789-09";
const CPF_EXISTENTE: &str = "98765432100";

#[tokio::test]
async fn log_e_auditoria_do_convite_nao_levam_cpf_senha_nem_email() {
    let coletor = Coletor::novo();
    instalar_log_com_saida("debug", coletor.clone()).unwrap();
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let c = cenario(porta).await;
    pessoa_existente(&c.superusuario, CPF_EXISTENTE).await;

    let (status, _, corpo_novo) = c
        .enviar(&c.corpo(
            CPF_NOVO_COM_PONTUACAO,
            "Convidada Log",
            "log-novo@exemplo.test",
        ))
        .await;
    assert_eq!(status, StatusCode::CREATED);
    let senha = serde_json::from_str::<serde_json::Value>(&corpo_novo).unwrap()["senha_temporaria"]
        .as_str()
        .unwrap()
        .to_owned();
    let (status, _, _) = c
        .enviar(&c.corpo(
            CPF_EXISTENTE,
            "Convidada Existente",
            "log-existente@exemplo.test",
        ))
        .await;
    assert_eq!(status, StatusCode::CREATED);
    esperar_mensagens(&recebidas, 2).await;

    let log = coletor.texto();
    assert!(log.contains("situacao"), "a situação aparece no log: {log}");
    // `pessoa` é o destinatário do convite (o id da pessoa nova), nunca quem convida.
    let id_novo = serde_json::from_str::<serde_json::Value>(&corpo_novo).unwrap()["id"]
        .as_i64()
        .unwrap();
    assert!(
        log.contains(&format!("pessoa={id_novo}")),
        "o campo pessoa leva o destinatário: {log}"
    );
    for proibido in [
        CPF_NOVO,
        CPF_NOVO_COM_PONTUACAO,
        CPF_EXISTENTE,
        senha.as_str(),
        "log-novo@exemplo.test",
        "log-existente@exemplo.test",
    ] {
        assert!(!log.contains(proibido), "{proibido} vazou no log: {log}");
    }
    let detalhes: i64 = sqlx::query_scalar("SELECT count(*) FROM app.evento_auditoria WHERE detalhe::text LIKE '%' || $1 || '%' OR detalhe::text LIKE '%@%'")
        .bind(&senha)
        .fetch_one(&c.superusuario)
        .await
        .unwrap();
    assert_eq!(detalhes, 0, "a auditoria não leva senha nem e-mail");
    c.fechar().await;
}
