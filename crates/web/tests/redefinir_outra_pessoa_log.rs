//! Log em nível `debug` do pedido de quem administra (spec 021 T3.2 e T0A.3; molde de `log_envio.rs`): o link, o segredo,
//! o e-mail da pessoa e o CPF não entram no log, no caminho feliz nem na falha de SMTP. Fica num binário próprio porque
//! o assinante de log é global por binário.

mod common;

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use common::Coletor;
use common::banco_apoio::nova_pessoa;
use common::convite::cenario;
use common::smtp::{ORIGEM, esperar_mensagens, segredo_do_link, servidor_smtp};
use std::time::{Duration, Instant};
use tower::ServiceExt;
use web::log_global::instalar_log_com_saida;

const EMAIL_ALVO: &str = "alvo-log@exemplo.test";

/// Há 32 dígitos hex seguidos em algum ponto do texto (formato do segredo de redefinição, 16 bytes em hex)?
fn tem_segredo_em_hex(texto: &str) -> bool {
    let mut seguidos = 0;
    for c in texto.chars() {
        seguidos = if c.is_ascii_hexdigit() {
            seguidos + 1
        } else {
            0
        };
        if seguidos >= 32 {
            return true;
        }
    }
    false
}

fn sem_vazamento(log: &str, link: Option<&str>) {
    assert!(!log.contains(common::CPF_SINTETICO), "CPF no log");
    assert!(!log.contains(EMAIL_ALVO), "e-mail da pessoa no log");
    if let Some(link) = link {
        assert!(!log.contains(link), "segredo do link no log");
    }
    assert!(!log.contains("#segredo="), "marca do link no log");
    assert!(!log.contains("/redefinir-senha"), "caminho do link no log");
    assert!(!tem_segredo_em_hex(log), "segredo em hex no log");
}

/// Alvo sintético de origem na empresa `empresa_id`, com e-mail que não pode aparecer no log.
async fn alvo_com_email(su: &sqlx::PgPool, empresa_id: i64) -> i64 {
    let a = nova_pessoa(su, false, None).await;
    sqlx::query("UPDATE app.pessoa SET nome = 'Pessoa Log', email = $2, empresa_origem_id = $3 WHERE id = $1")
        .bind(a)
        .bind(EMAIL_ALVO)
        .bind(empresa_id)
        .execute(su)
        .await
        .unwrap();
    a
}

/// POST da rota de Administrador com a sessão e o token da `cenario`.
async fn pedir_como_administrador(c: &common::convite::Cenario, a: i64) -> StatusCode {
    c.app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!(
                    "/empresa/{}/pessoas/{a}/redefinir-senha",
                    c.empresa
                ))
                .header(header::ORIGIN, ORIGEM)
                .header(header::CONTENT_LENGTH, "0")
                .header(header::COOKIE, &c.cookie)
                .header("x-csrf-token", &c.token)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap()
        .status()
}

/// Espera o evento de falha de SMTP no log (até 5 s) e devolve o log capturado.
async fn esperar_evento_de_falha(coletor: &Coletor) -> String {
    let inicio = Instant::now();
    loop {
        let log = coletor.texto();
        if log.contains("email_falhou") || inicio.elapsed() > Duration::from_secs(5) {
            return log;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

#[tokio::test]
async fn pedido_do_administrador_nao_leva_link_nem_segredo_ao_log_de_debug() {
    let coletor = Coletor::novo();
    instalar_log_com_saida("debug", coletor.clone()).unwrap();

    // Caminho feliz: o login de `cenario` prova que o debug está capturado.
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let c = cenario(porta).await;
    assert!(
        coletor.texto().contains("tentativa de login"),
        "debug capturado"
    );
    let a = alvo_com_email(&c.superusuario, c.empresa).await;
    assert_eq!(
        pedir_como_administrador(&c, a).await,
        StatusCode::NO_CONTENT
    );
    let mensagens = esperar_mensagens(&recebidas, 1).await;
    assert_eq!(mensagens.len(), 1, "um e-mail de redefinição");
    let link = segredo_do_link(&mensagens[0]);
    sem_vazamento(&coletor.texto(), Some(&link));
    c.fechar().await;

    // Falha de SMTP (porta sem servidor): o evento vai ao log, sem link nem segredo.
    let fechada = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let c = cenario(fechada).await;
    let a = alvo_com_email(&c.superusuario, c.empresa).await;
    assert_eq!(
        pedir_como_administrador(&c, a).await,
        StatusCode::NO_CONTENT
    );
    let log = esperar_evento_de_falha(&coletor).await;
    assert!(
        log.contains("email_falhou"),
        "falha de SMTP sem evento no log"
    );
    sem_vazamento(&log, None);
    c.fechar().await;
}
