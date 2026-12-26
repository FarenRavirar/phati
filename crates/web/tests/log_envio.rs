//! Captura real do log em nível `debug` (021 T0A.3): o login com senha, chave e token sintéticos, o link de redefinição,
//! a senha nova, o aviso de troca e a senha do SMTP não entram no log, no caminho feliz nem na falha de SMTP. A senha
//! temporária não tem rota nesta fatia, então não há o que capturar para ela.

mod common;

use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use common::Coletor;
use common::smtp::{
    ORIGEM, app_com_envio, config_para, esperar_mensagens, formulario, pedir_redefinicao,
    segredo_do_link, servidor_smtp, sessao_e_token,
};
use std::time::{Duration, Instant};
use tower::ServiceExt;
use web::log_global::instalar_log_com_saida;

const SENHA_NOVA: &str = "senha-nova-muito-segura-2026";
const CHAVE_API: &str = "chave-api-sintetica";
const SENHA_SMTP: &str = "smtp-1";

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

/// Nenhum valor sensível no log. As mensagens citam só a posição do valor, para não imprimir o segredo na falha.
fn sem_vazamento(log: &str, sensiveis: &[&str]) {
    assert!(!log.contains(common::CPF_SINTETICO), "CPF no log");
    for (posicao, valor) in sensiveis.iter().enumerate() {
        assert!(
            !log.contains(valor),
            "valor sensível da posição {posicao} no log"
        );
    }
    assert!(!log.contains("#segredo="), "marca do link no log");
    assert!(!tem_segredo_em_hex(log), "segredo em hex no log");
}

/// Login com senha, chave de API e token sintéticos. Devolve a sessão e o token CSRF usados.
async fn login_sintetico(app: &Router) -> (String, String) {
    let (cookie, token) = sessao_e_token(app, "/entrar").await;
    let corpo = common::corpo_login(common::SENHA_SINTETICA, "%2Fpainel");
    let login = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/entrar")
                .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
                .header(header::CONTENT_LENGTH, corpo.len().to_string())
                .header(header::COOKIE, cookie.as_str())
                .header("x-csrf-token", token.as_str())
                .header(header::ORIGIN, ORIGEM)
                .header("x-api-key", CHAVE_API)
                .body(Body::from(corpo))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(login.status(), StatusCode::SEE_OTHER);
    (cookie, token)
}

/// Caminho feliz: login, e-mail de redefinição, confirmação com a senha nova e aviso de troca. Devolve o segredo do link.
async fn caminho_feliz(coletor: &Coletor, sensiveis_login: &[&str]) -> String {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, base, nome) = app_com_envio(config_para(porta), None).await;
    let (cookie, token) = login_sintetico(&app).await;
    // Prova de captura real no caminho feliz: a linha de tentativa de login existe no log.
    assert!(
        coletor.texto().contains("tentativa de login"),
        "login não foi logado em debug"
    );

    assert_eq!(pedir_redefinicao(&app).await, StatusCode::OK);
    let mensagens = esperar_mensagens(&recebidas, 1).await;
    assert_eq!(mensagens.len(), 1, "um e-mail de redefinição");
    let segredo = segredo_do_link(&mensagens[0]);
    let (cookie_r, token_r) = sessao_e_token(&app, "/redefinir-senha").await;
    let corpo = format!("segredo={segredo}&senha_nova={SENHA_NOVA}");
    let confirmacao = app
        .clone()
        .oneshot(formulario(
            "/redefinir-senha/confirmar",
            &cookie_r,
            &token_r,
            &corpo,
        ))
        .await
        .unwrap();
    assert_eq!(confirmacao.status(), StatusCode::NO_CONTENT);
    // O aviso de troca de senha também sai por SMTP: espera o segundo e-mail antes de ler o log.
    let avisos = esperar_mensagens(&recebidas, 2).await;
    assert_eq!(avisos.len(), 2, "link e aviso de troca de senha");

    let mut sensiveis: Vec<&str> = sensiveis_login.to_vec();
    sensiveis.extend([
        SENHA_NOVA,
        segredo.as_str(),
        token.as_str(),
        cookie.as_str(),
    ]);
    sem_vazamento(&coletor.texto(), &sensiveis);
    common::limpar(&base, &nome).await;
    superusuario.close().await;
    segredo
}

/// Falha de SMTP: porta sem servidor (conexão recusada). O pedido responde igual e o log registra o evento.
async fn falha_de_smtp(coletor: &Coletor, sensiveis: &[&str]) {
    let fechada = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let (app, superusuario, base, nome) = app_com_envio(config_para(fechada), None).await;
    assert_eq!(pedir_redefinicao(&app).await, StatusCode::OK);
    let inicio = Instant::now();
    let log = loop {
        let log = coletor.texto();
        if log.contains("email_falhou") || inicio.elapsed() > Duration::from_secs(5) {
            break log;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    };
    assert!(
        log.contains("email_falhou"),
        "falha de SMTP sem evento no log"
    );
    sem_vazamento(&log, sensiveis);
    common::limpar(&base, &nome).await;
    superusuario.close().await;
}

#[tokio::test]
async fn log_de_debug_do_login_do_envio_e_da_falha_smtp_nao_leva_segredo() {
    let coletor = Coletor::novo();
    instalar_log_com_saida("debug", coletor.clone()).unwrap();
    let sensiveis_login = [common::SENHA_SINTETICA, CHAVE_API, SENHA_SMTP];
    let segredo = caminho_feliz(&coletor, &sensiveis_login).await;
    let mut sensiveis: Vec<&str> = sensiveis_login.to_vec();
    sensiveis.extend([SENHA_NOVA, segredo.as_str()]);
    falha_de_smtp(&coletor, &sensiveis).await;
}
