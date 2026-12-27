// Spec 021 Fase 2 (log do reenvio): captura a camada global de `tracing` em DEBUG no `POST /convites-enviados/{id}/reenviar`.
// O 400 `reenvio_cedo` e o 204 não deixam CPF, e-mail do destinatário, marca de link nem o corpo do e-mail no log. A prova
// de captura é o evento `reenviar_convite`. Arquivo próprio: o subscriber global não divide com outros testes. Dados
// sintéticos.
mod common;

use axum::http::StatusCode;
use common::Coletor;
use common::convite::{Cenario, cenario, pedido_sem_corpo as pedido, resposta_de};
use common::nova_pessoa;
use common::smtp::{MARCA_SEGREDO, esperar_mensagens, servidor_smtp};
use std::time::Duration;
use web::log_global::instalar_log_com_saida;

// A pessoa logada no cenário é a 7, Administradora da empresa (mesmo molde de `convites_enviados.rs`).
const LOGADA: i64 = 7;
// CPF e e-mail sintéticos da convidada. O CPF da pessoa logada (CPF_SINTETICO) já existe no cenário. O e-mail entra por
// parâmetro, não no texto do SQL: o sqlx registra o texto da consulta em DEBUG, e o log do teste captura isso também.
const CPF_CONVIDADA: &str = "12345678909";
const EMAIL_DESTINO: &str = "convidada-log@exemplo.test";
const CORPO_DO_CONVITE: &str = "O convite vale até";

// Convite pendente de `quem` para uma pessoa com CPF sintético (entra com a busca e a cifra).
async fn convite_de(c: &Cenario, quem: i64) -> i64 {
    let pessoa = nova_pessoa(&c.superusuario, false, Some(CPF_CONVIDADA)).await;
    sqlx::query("UPDATE app.pessoa SET email = $1 WHERE id = $2")
        .bind(EMAIL_DESTINO)
        .bind(pessoa)
        .execute(&c.superusuario)
        .await
        .unwrap();
    let sql = "INSERT INTO app.convite (pessoa_id, convidado_por_id, cargo_id, empresa_id, fazenda_id, \
               empresa_nome, cargo_nome, expira_em, enviado_em, envios) VALUES ($1, $2, $3, $4, $5, 'Empresa', 'Cargo', \
               now() + interval '7 days', now() - interval '2 minutes', 1) RETURNING id";
    sqlx::query_scalar(sql)
        .bind(pessoa)
        .bind(quem)
        .bind(c.cargo_tecnico)
        .bind(c.empresa)
        .bind(c.fazenda)
        .fetch_one(&c.superusuario)
        .await
        .unwrap()
}

async fn ajustar(c: &Cenario, convite: i64, sql: &str) {
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "UPDATE app.convite SET {sql} WHERE id = {convite}"
    )))
    .execute(&c.superusuario)
    .await
    .unwrap();
}

#[tokio::test]
async fn log_do_reenvio_nao_leva_cpf_email_nem_link_nem_corpo_do_convite() {
    let coletor = Coletor::novo();
    instalar_log_com_saida("debug", coletor.clone()).unwrap();
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let c = cenario(porta).await;
    let meu = convite_de(&c, LOGADA).await;

    // Caminho infeliz: reenvio cedo demais, 400, sem e-mail.
    ajustar(&c, meu, "enviado_em = now()").await;
    let (cedo, _, _) = resposta_de(
        &c,
        pedido(
            &c,
            "POST",
            &format!("/convites-enviados/{meu}/reenviar"),
            Some(&c.token),
        ),
    )
    .await;
    assert_eq!(cedo, StatusCode::BAD_REQUEST);

    // Caminho feliz: prazo cumprido, 204 e um e-mail de convite.
    ajustar(&c, meu, "enviado_em = now() - interval '2 minutes'").await;
    let (status, _, _) = resposta_de(
        &c,
        pedido(
            &c,
            "POST",
            &format!("/convites-enviados/{meu}/reenviar"),
            Some(&c.token),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let mensagens = esperar_mensagens(&recebidas, 1).await;
    assert_eq!(mensagens.len(), 1, "um e-mail de convite no reenvio");

    let log = coletor.texto();
    assert!(
        log.contains("reenviar_convite"),
        "o reenvio não foi logado em debug: {log}"
    );
    for proibido in [
        CPF_CONVIDADA,
        EMAIL_DESTINO,
        MARCA_SEGREDO,
        CORPO_DO_CONVITE,
    ] {
        assert!(!log.contains(proibido), "{proibido} vazou no log: {log}");
    }
    c.fechar().await;
}
