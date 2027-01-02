//! Esqueci a senha com envio e confirmação do link (spec 020 T6.1; Django `identidade/redefinicao.py`).
//!
//! Os pedidos HTTP usam um pool com `SET ROLE app` em cada conexão, como em produção (o pool padrão do teste é o
//! superusuário, que passaria por cima das grants e do RLS). O SMTP é um servidor falso local que grava o que recebe.

mod common;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use sqlx::PgPool;
use sqlx::postgres::PgPoolOptions;
use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tower::ServiceExt;
use web::envio::ConfigEmail;
use web::roteador_com_envio;

const ORIGEM: &str = "https://exemplo.test";
const EMAIL_PESSOA: &str = "maria@exemplo.test";
const SENHA_FORTE: &str = "senha-nova-muito-segura-2026";
use common::smtp::{
    Recebida, config_para, corpo_decodificado, esperar_mensagens, segredo_do_link, servidor_smtp,
};

/// Pool como o papel `app` de produção (`SET ROLE app` em cada conexão).
async fn pool_como_app(base: &str, nome: &str) -> PgPool {
    PgPoolOptions::new()
        .max_connections(5)
        .after_connect(|conexao, _| {
            Box::pin(async move {
                sqlx::query("SET ROLE app").execute(&mut *conexao).await?;
                Ok(())
            })
        })
        .connect(&common::url_com_banco(base, nome))
        .await
        .unwrap()
}

async fn app_com(envio: Option<ConfigEmail>) -> (Router, PgPool, PgPool, String, String) {
    let (superusuario, base, nome) = common::banco_isolado().await;
    sqlx::query("UPDATE app.pessoa SET nome = 'Maria Teste', email = $1 WHERE id = 7")
        .bind(EMAIL_PESSOA)
        .execute(&superusuario)
        .await
        .unwrap();
    let como_app = pool_como_app(&base, &nome).await;
    sqlx::query("INSERT INTO app.rls_segredo (segredo) VALUES (gen_random_bytes(32)) ON CONFLICT DO NOTHING")
        .execute(&superusuario)
        .await
        .unwrap();
    let segredo = common::banco_apoio::segredo(&superusuario).await;
    let roteador = roteador_com_envio(
        como_app.clone(),
        common::chave_teste(),
        ORIGEM,
        false,
        segredo,
        None,
        4,
        None,
        web::ConfiguracaoCspMapa::do_ambiente(),
        envio,
    );
    (roteador, superusuario, como_app, base, nome)
}

fn com_cabecalhos(
    mut pedido: axum::http::request::Builder,
    cookie: Option<&str>,
    token: Option<&str>,
) -> axum::http::request::Builder {
    if let Some(cookie) = cookie {
        pedido = pedido.header(header::COOKIE, cookie);
    }
    if let Some(token) = token {
        pedido = pedido.header("x-csrf-token", token);
    }
    pedido.header(header::ORIGIN, ORIGEM)
}

fn formulario(uri: &str, cookie: Option<&str>, token: Option<&str>, corpo: &str) -> Request<Body> {
    let pedido = Request::builder()
        .method("POST")
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
        .header(header::CONTENT_LENGTH, corpo.len().to_string());
    com_cabecalhos(pedido, cookie, token)
        .body(Body::from(corpo.to_owned()))
        .unwrap()
}

/// Sessão e token CSRF de uma visita JSON à página `caminho`.
async fn sessao_e_token(app: &Router, caminho: &str) -> (String, String) {
    let resposta = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(caminho)
                .header(header::ACCEPT, "application/json")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::OK);
    let cookie = common::cookie_da(resposta.headers());
    let corpo = to_bytes(resposta.into_body(), 4096).await.unwrap();
    let json: serde_json::Value = serde_json::from_slice(&corpo).unwrap();
    (cookie, json["csrf_token"].as_str().unwrap().to_owned())
}

async fn resposta_de(resposta: axum::response::Response) -> (StatusCode, String) {
    let status = resposta.status();
    let bytes = to_bytes(resposta.into_body(), 64 * 1024).await.unwrap();
    (status, String::from_utf8_lossy(&bytes).into_owned())
}

/// Pedido de esqueci a senha com CSRF válido; devolve status e corpo.
async fn pedir(app: &Router, cpf: &str, cabecalho_host: Option<&str>) -> (StatusCode, String) {
    let (cookie, token) = sessao_e_token(app, "/esqueci-senha").await;
    let mut pedido = Request::builder()
        .method("POST")
        .uri("/esqueci-senha")
        .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded");
    if let Some(host) = cabecalho_host {
        pedido = pedido.header(header::HOST, host);
    }
    let corpo = format!("cpf={cpf}");
    let pedido = com_cabecalhos(
        pedido.header(header::CONTENT_LENGTH, corpo.len().to_string()),
        Some(&cookie),
        Some(&token),
    )
    .body(Body::from(corpo))
    .unwrap();
    resposta_de(app.clone().oneshot(pedido).await.unwrap()).await
}

async fn contar_pedidos(superusuario: &PgPool) -> i64 {
    sqlx::query_scalar("SELECT COUNT(*) FROM app.pedido_redefinicao WHERE pessoa_id = 7")
        .fetch_one(superusuario)
        .await
        .unwrap()
}

/// Pedido feliz: devolve o segredo do link recebido por e-mail.
async fn pedido_feliz(
    app: &Router,
    superusuario: &PgPool,
    recebidas: &Arc<Mutex<Vec<Recebida>>>,
) -> String {
    let (status, _) = pedir(app, common::CPF_SINTETICO, None).await;
    assert_eq!(status, StatusCode::OK);
    let mensagens = esperar_mensagens(recebidas, 1).await;
    assert_eq!(mensagens.len(), 1, "um e-mail de redefinição");
    assert_eq!(contar_pedidos(superusuario).await, 1);
    segredo_do_link(&mensagens[0])
}

async fn confirmar(app: &Router, segredo: &str, senha: &str) -> (StatusCode, String) {
    let (cookie, token) = sessao_e_token(app, "/redefinir-senha").await;
    let corpo = format!("segredo={segredo}&senha_nova={}", senha.replace(' ', "+"));
    resposta_de(
        app.clone()
            .oneshot(formulario(
                "/redefinir-senha/confirmar",
                Some(&cookie),
                Some(&token),
                &corpo,
            ))
            .await
            .unwrap(),
    )
    .await
}

#[tokio::test]
async fn pedido_envia_link_com_segredo_e_grava_so_o_hash() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, _como_app, base, nome) = app_com(Some(config_para(porta))).await;
    let segredo = pedido_feliz(&app, &superusuario, &recebidas).await;
    let mensagem = recebidas.lock().unwrap()[0].clone();
    assert_eq!(mensagem.destinatario, EMAIL_PESSOA);
    assert!(corpo_decodificado(&mensagem.dados).contains("Para escolher uma senha nova"));
    assert_eq!(segredo.len(), 32, "16 bytes em hex");
    let no_banco: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM app.pedido_redefinicao WHERE hash_segredo = $1")
            .bind(banco::sha256_hex(segredo.as_bytes()))
            .fetch_one(&superusuario)
            .await
            .unwrap();
    assert_eq!(no_banco, 1, "só o SHA-256 do segredo fica no banco");
    let segredo_em_claro: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM app.pedido_redefinicao WHERE hash_segredo = $1")
            .bind(&segredo)
            .fetch_one(&superusuario)
            .await
            .unwrap();
    assert_eq!(segredo_em_claro, 0, "o segredo em claro não entra no banco");
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn confirmacao_grava_redefinicao_confirmada_com_a_empresa_de_origem() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, _como_app, base, nome) = app_com(Some(config_para(porta))).await;
    sqlx::query("INSERT INTO app.empresa (id, nome) VALUES (10, 'Empresa Sintetica') ON CONFLICT DO NOTHING")
        .execute(&superusuario)
        .await
        .unwrap();
    sqlx::query("UPDATE app.pessoa SET empresa_origem_id = 10 WHERE id = 7")
        .execute(&superusuario)
        .await
        .unwrap();
    let segredo = pedido_feliz(&app, &superusuario, &recebidas).await;
    let _ = confirmar(&app, &segredo, SENHA_FORTE).await;
    // Django `redefinicao_confirmada` (redefinicao.py:157) grava a empresa de origem da pessoa, não None.
    let empresa: Option<i64> = sqlx::query_scalar(
        "SELECT empresa_id FROM app.evento_auditoria WHERE acao = 'redefinicao_confirmada' AND alvo_id = 7",
    )
    .fetch_one(&superusuario)
    .await
    .unwrap();
    assert_eq!(empresa, Some(10));
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn validade_do_link_e_de_dez_minutos() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, _como_app, base, nome) = app_com(Some(config_para(porta))).await;
    pedido_feliz(&app, &superusuario, &recebidas).await;
    let restante: i64 = sqlx::query_scalar("SELECT EXTRACT(EPOCH FROM expira_em - now())::bigint FROM app.pedido_redefinicao WHERE pessoa_id = 7")
        .fetch_one(&superusuario)
        .await
        .unwrap();
    assert!(
        (590..=600).contains(&restante),
        "validade de 10 min, restante {restante} s"
    );
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn link_usa_a_origem_publica_e_nao_o_host_do_pedido() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let (app, _superusuario, _como_app, base, nome) = app_com(Some(config_para(porta))).await;
    let (status, _) = pedir(&app, common::CPF_SINTETICO, Some("atacante.test")).await;
    assert_eq!(status, StatusCode::OK);
    let mensagens = esperar_mensagens(&recebidas, 1).await;
    let corpo = corpo_decodificado(&mensagens[0].dados);
    assert!(
        corpo.contains(&format!("{ORIGEM}/redefinir-senha#segredo=")),
        "link na origem pública"
    );
    assert!(
        !corpo.contains("atacante.test"),
        "Host do pedido não vira link"
    );
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn cpf_inexistente_ou_malformado_responde_igual_e_nao_envia_nem_grava() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, _como_app, base, nome) = app_com(Some(config_para(porta))).await;
    let existente = pedir(&app, common::CPF_SINTETICO, None).await;
    esperar_mensagens(&recebidas, 1).await;
    // CPF sintético válido e inexistente (dígitos verificadores certos): `11111111111` é recusado antes da consulta.
    let inexistente = pedir(&app, "11144477735", None).await;
    let malformado = pedir(&app, "abc-nao-e-cpf", None).await;
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(
        existente,
        (StatusCode::OK, r#"{"recebido":true}"#.to_owned())
    );
    assert_eq!(inexistente, existente, "CPF inexistente responde igual");
    assert_eq!(malformado, existente, "CPF malformado responde igual");
    assert_eq!(
        recebidas.lock().unwrap().len(),
        1,
        "só o CPF existente recebe e-mail"
    );
    assert_eq!(
        contar_pedidos(&superusuario).await,
        1,
        "só o CPF existente grava pedido"
    );
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn segundo_pedido_dentro_do_minuto_nao_envia_nem_grava() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, _como_app, base, nome) = app_com(Some(config_para(porta))).await;
    pedido_feliz(&app, &superusuario, &recebidas).await;
    let (status, corpo) = pedir(&app, common::CPF_SINTETICO, None).await;
    assert_eq!(
        (status, corpo.as_str()),
        (StatusCode::OK, r#"{"recebido":true}"#)
    );
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(
        recebidas.lock().unwrap().len(),
        1,
        "intervalo de 1 min: sem segundo e-mail"
    );
    assert_eq!(
        contar_pedidos(&superusuario).await,
        1,
        "intervalo: sem segundo pedido"
    );
    common::limpar(&base, &nome).await;
}

// Convite pendente (finalidade 'criacao', 24 h) não pode bloquear o esqueci: o pedido de redefinição sai com e-mail.
#[tokio::test]
async fn convite_pendente_nao_bloqueia_o_esqueci_senha() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, _como_app, base, nome) = app_com(Some(config_para(porta))).await;
    sqlx::query(
        "INSERT INTO app.pedido_redefinicao (pessoa_id, hash_segredo, solicitado_por_id, expira_em, finalidade)
         VALUES (7, $1, NULL, now() + interval '24 hours', 'criacao')",
    )
    .bind(banco::sha256_hex(b"convite-pendente-sintetico"))
    .execute(&superusuario)
    .await
    .unwrap();
    let (status, _) = pedir(&app, common::CPF_SINTETICO, None).await;
    assert_eq!(status, StatusCode::OK);
    let mensagens = esperar_mensagens(&recebidas, 1).await;
    assert_eq!(
        mensagens.len(),
        1,
        "convite pendente não bloqueia o esqueci-senha"
    );
    common::limpar(&base, &nome).await;
}

/// Pedido de criação pendente (convite ou titular novo, 24 h) com segredo que o teste conhece.
async fn inserir_criacao_pendente(superusuario: &PgPool, segredo: &str) {
    sqlx::query(
        "INSERT INTO app.pedido_redefinicao (pessoa_id, hash_segredo, solicitado_por_id, expira_em, finalidade)
         VALUES (7, $1, NULL, now() + interval '24 hours', 'criacao')",
    )
    .bind(banco::sha256_hex(segredo.as_bytes()))
    .execute(superusuario)
    .await
    .unwrap();
}

async fn criacao_foi_gasta(superusuario: &PgPool, segredo: &str) -> bool {
    sqlx::query_scalar(
        "SELECT usado_em IS NOT NULL FROM app.pedido_redefinicao WHERE hash_segredo = $1",
    )
    .bind(banco::sha256_hex(segredo.as_bytes()))
    .fetch_one(superusuario)
    .await
    .unwrap()
}

// Esqueci com link de criação pendente: o pedido de redefinição não pode gastar o link de 24 h.
#[tokio::test]
async fn esqueci_nao_gasta_link_de_criacao_pendente() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, _como_app, base, nome) = app_com(Some(config_para(porta))).await;
    inserir_criacao_pendente(&superusuario, "criacao-pendente-sintetico-a").await;
    let (status, _) = pedir(&app, common::CPF_SINTETICO, None).await;
    assert_eq!(status, StatusCode::OK);
    esperar_mensagens(&recebidas, 1).await;
    assert!(
        !criacao_foi_gasta(&superusuario, "criacao-pendente-sintetico-a").await,
        "o esqueci não marca o link de criação como usado"
    );
    let (status, corpo) = confirmar(&app, "criacao-pendente-sintetico-a", SENHA_FORTE).await;
    assert_eq!(
        (status, corpo.as_str()),
        (StatusCode::NO_CONTENT, ""),
        "o link de criação segue válido"
    );
    common::limpar(&base, &nome).await;
}

// Senha gravada pelo link de criação gasta o pedido de redefinição pendente.
#[tokio::test]
async fn criacao_gravada_recusa_o_esqueci_pendente() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, _como_app, base, nome) = app_com(Some(config_para(porta))).await;
    inserir_criacao_pendente(&superusuario, "criacao-pendente-sintetico-b").await;
    let (status, _) = pedir(&app, common::CPF_SINTETICO, None).await;
    assert_eq!(status, StatusCode::OK);
    let segredo_esqueci = segredo_do_link(&esperar_mensagens(&recebidas, 1).await[0]);
    let (status, _) = confirmar(&app, "criacao-pendente-sintetico-b", SENHA_FORTE).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, corpo) = confirmar(&app, &segredo_esqueci, SENHA_FORTE).await;
    assert_eq!(
        (status, corpo.as_str()),
        (StatusCode::BAD_REQUEST, r#"{"erro":"link_invalido"}"#)
    );
    common::limpar(&base, &nome).await;
}

// Senha gravada pelo esqueci gasta o link de criação pendente.
#[tokio::test]
async fn esqueci_gravado_recusa_o_link_de_criacao_pendente() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, _como_app, base, nome) = app_com(Some(config_para(porta))).await;
    inserir_criacao_pendente(&superusuario, "criacao-pendente-sintetico-c").await;
    let (status, _) = pedir(&app, common::CPF_SINTETICO, None).await;
    assert_eq!(status, StatusCode::OK);
    let segredo_esqueci = segredo_do_link(&esperar_mensagens(&recebidas, 1).await[0]);
    let (status, _) = confirmar(&app, &segredo_esqueci, SENHA_FORTE).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, corpo) = confirmar(&app, "criacao-pendente-sintetico-c", SENHA_FORTE).await;
    assert_eq!(
        (status, corpo.as_str()),
        (StatusCode::BAD_REQUEST, r#"{"erro":"link_invalido"}"#)
    );
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn teto_de_cinco_pedidos_por_hora_recusa_o_sexto() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, _como_app, base, nome) = app_com(Some(config_para(porta))).await;
    // Cinco pedidos da própria pessoa na última hora, já fora do intervalo (expiram em 5 min, criados há 5 min).
    for i in 0..5 {
        sqlx::query(
            "INSERT INTO app.pedido_redefinicao (pessoa_id, hash_segredo, solicitado_por_id, expira_em) VALUES (7, $1, 7, now() + interval '5 minutes')",
        )
        .bind(banco::sha256_hex(format!("pedido-antigo-{i}").as_bytes()))
        .execute(&superusuario)
        .await
        .unwrap();
    }
    let (status, _) = pedir(&app, common::CPF_SINTETICO, None).await;
    assert_eq!(status, StatusCode::OK);
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(
        recebidas.lock().unwrap().len(),
        0,
        "teto por hora: sem e-mail no sexto pedido"
    );
    assert_eq!(
        contar_pedidos(&superusuario).await,
        5,
        "teto por hora: nenhum pedido novo"
    );
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn resposta_sai_antes_do_envio_mesmo_com_smtp_lento() {
    let (porta, recebidas) = servidor_smtp(Duration::from_millis(1500));
    let (app, superusuario, _como_app, base, nome) = app_com(Some(config_para(porta))).await;
    let (cookie, token) = sessao_e_token(&app, "/esqueci-senha").await;
    let corpo = format!("cpf={}", common::CPF_SINTETICO);
    let pedido = com_cabecalhos(
        Request::builder()
            .method("POST")
            .uri("/esqueci-senha")
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .header(header::CONTENT_LENGTH, corpo.len().to_string()),
        Some(&cookie),
        Some(&token),
    )
    .body(Body::from(corpo))
    .unwrap();
    let inicio = Instant::now();
    let (status, _) = resposta_de(app.clone().oneshot(pedido).await.unwrap()).await;
    let decorrido = inicio.elapsed();
    assert_eq!(status, StatusCode::OK);
    assert!(
        decorrido < Duration::from_millis(1000),
        "resposta antes do SMTP lento: {decorrido:?}"
    );
    let mensagens = esperar_mensagens(&recebidas, 1).await;
    assert_eq!(mensagens.len(), 1, "o e-mail sai depois da resposta");
    assert_eq!(contar_pedidos(&superusuario).await, 1);
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn smtp_fora_do_ar_mantem_a_resposta_e_o_pedido_gravado() {
    // Porta sem ninguém escutando: a conexão é recusada.
    let fechada = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let (app, superusuario, _como_app, base, nome) = app_com(Some(config_para(fechada))).await;
    let (status, corpo) = pedir(&app, common::CPF_SINTETICO, None).await;
    assert_eq!(
        (status, corpo.as_str()),
        (StatusCode::OK, r#"{"recebido":true}"#)
    );
    tokio::time::sleep(Duration::from_millis(600)).await;
    assert_eq!(
        contar_pedidos(&superusuario).await,
        1,
        "pedido gravado mesmo sem e-mail (como no Django)"
    );
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn canal_desligado_responde_503_e_nao_grava_pedido() {
    let (app, superusuario, _como_app, base, nome) = app_com(None).await;
    let (status, corpo) = pedir(&app, common::CPF_SINTETICO, None).await;
    assert_eq!(
        (status, corpo.as_str()),
        (
            StatusCode::SERVICE_UNAVAILABLE,
            r#"{"erro":"indisponivel"}"#
        )
    );
    assert_eq!(contar_pedidos(&superusuario).await, 0);
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn confirmar_feliz_grava_senha_gasta_o_link_e_envia_aviso_de_troca() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, _como_app, base, nome) = app_com(Some(config_para(porta))).await;
    let segredo = pedido_feliz(&app, &superusuario, &recebidas).await;
    let (status, corpo) = confirmar(&app, &segredo, SENHA_FORTE).await;
    assert_eq!((status, corpo.as_str()), (StatusCode::NO_CONTENT, ""));
    let hash: String = sqlx::query_scalar("SELECT senha_hash FROM app.pessoa WHERE id = 7")
        .fetch_one(&superusuario)
        .await
        .unwrap();
    let confere = argon2::PasswordVerifier::verify_password(
        &argon2::Argon2::default(),
        SENHA_FORTE.as_bytes(),
        &argon2::PasswordHash::new(&hash).unwrap(),
    );
    assert!(confere.is_ok(), "a senha nova entra com o hash gravado");
    let usado: bool = sqlx::query_scalar(
        "SELECT usado_em IS NOT NULL FROM app.pedido_redefinicao WHERE pessoa_id = 7",
    )
    .fetch_one(&superusuario)
    .await
    .unwrap();
    assert!(usado, "o link fica gasto");
    let mensagens = esperar_mensagens(&recebidas, 2).await;
    assert_eq!(mensagens.len(), 2, "aviso de troca enviado");
    assert!(corpo_decodificado(&mensagens[1].dados).contains("A senha da sua conta foi alterada"));
    let (status_de_novo, _) = confirmar(&app, &segredo, SENHA_FORTE).await;
    assert_eq!(status_de_novo, StatusCode::BAD_REQUEST, "link de uso único");
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn senha_curta_gasta_tentativa_e_responde_o_codigo_do_django() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, _como_app, base, nome) = app_com(Some(config_para(porta))).await;
    let segredo = pedido_feliz(&app, &superusuario, &recebidas).await;
    let (status, corpo) = confirmar(&app, &segredo, "curta-demais").await;
    assert_eq!(
        (status, corpo.as_str()),
        (StatusCode::BAD_REQUEST, r#"{"erro":"senha_curta"}"#)
    );
    let tentativas: i16 =
        sqlx::query_scalar("SELECT tentativas FROM app.pedido_redefinicao WHERE pessoa_id = 7")
            .fetch_one(&superusuario)
            .await
            .unwrap();
    assert_eq!(tentativas, 1, "a recusa gasta uma tentativa");
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn senha_comum_com_espacos_nas_pontas_recusa_com_codigo_do_django() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, _como_app, base, nome) = app_com(Some(config_para(porta))).await;
    let segredo = pedido_feliz(&app, &superusuario, &recebidas).await;
    // 16 caracteres; o strip do Django deixa "123456", que está na lista.
    let (status, corpo) = confirmar(&app, &segredo, "          123456").await;
    assert_eq!(
        (status, corpo.as_str()),
        (StatusCode::BAD_REQUEST, r#"{"erro":"senha_comum"}"#)
    );
    let tentativas: i16 =
        sqlx::query_scalar("SELECT tentativas FROM app.pedido_redefinicao WHERE pessoa_id = 7")
            .fetch_one(&superusuario)
            .await
            .unwrap();
    assert_eq!(
        tentativas, 1,
        "a recusa por senha comum gasta uma tentativa"
    );
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn senha_com_nome_do_produto_recusa_com_codigo_de_contexto() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, _como_app, base, nome) = app_com(Some(config_para(porta))).await;
    let segredo = pedido_feliz(&app, &superusuario, &recebidas).await;
    let (status, corpo) = confirmar(&app, &segredo, "minha-senha-AGRION-2026").await;
    assert_eq!(
        (status, corpo.as_str()),
        (StatusCode::BAD_REQUEST, r#"{"erro":"senha_contexto"}"#)
    );
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn troca_de_senha_derruba_a_sessao_anterior_e_nao_a_nova() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, _como_app, base, nome) = app_com(Some(config_para(porta))).await;
    let cookie_antigo = common::sessao_para(&superusuario, 7).await;
    assert_eq!(
        common::status_painel(&app, &cookie_antigo).await,
        StatusCode::OK
    );
    let segredo = pedido_feliz(&app, &superusuario, &recebidas).await;
    let (status, _) = confirmar(&app, &segredo, SENHA_FORTE).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_ne!(
        common::status_painel(&app, &cookie_antigo).await,
        StatusCode::OK,
        "o cookie de antes da troca deixa de valer"
    );
    let cookie_novo = common::sessao_para(&superusuario, 7).await;
    assert_eq!(
        common::status_painel(&app, &cookie_novo).await,
        StatusCode::OK,
        "sessão aberta depois da troca segue valendo"
    );
    common::limpar(&base, &nome).await;
}

// (a) Login que começou antes do corte: a trava da linha da pessoa segura o login no `FOR UPDATE`; a troca grava o
// `senha_alterada_em` com o hash antigo ainda valendo, e depois o login termina. A sessão que ele devolve já nasce morta.
#[tokio::test]
async fn login_que_comecou_antes_do_corte_nao_sobrevive() {
    let (app, superusuario, _como_app, base, nome) = app_com(None).await;
    let (cookie, token, _) = common::abrir_entrar(&app).await;
    let mut trava = superusuario.begin().await.unwrap();
    sqlx::query("SELECT id FROM app.pessoa WHERE id = 7 FOR UPDATE")
        .execute(&mut *trava)
        .await
        .unwrap();
    let login = {
        let app = app.clone();
        let corpo = common::corpo_login(common::SENHA_SINTETICA, "");
        tokio::spawn(async move {
            app.oneshot(common::pedido_login(&cookie, &token, &corpo))
                .await
                .unwrap()
        })
    };
    common::esperar_bloqueio_de_trava(&superusuario).await;
    // Corte com o hash antigo: só o instante muda, a senha segue a mesma.
    sqlx::query("UPDATE app.pessoa SET senha_alterada_em = clock_timestamp() WHERE id = 7")
        .execute(&mut *trava)
        .await
        .unwrap();
    trava.commit().await.unwrap();
    let resposta = login.await.unwrap();
    assert!(
        resposta.status().is_redirection(),
        "login com a senha antiga entra: {}",
        resposta.status()
    );
    let sessao = common::cookie_da(resposta.headers());
    assert_ne!(
        common::status_painel(&app, &sessao).await,
        StatusCode::OK,
        "a sessão de um login iniciado antes do corte não pode valer"
    );
    common::limpar(&base, &nome).await;
}

// (b) Instante do corte: a troca espera a trava da linha e só grava depois que o teste anota o relógio do banco. O
// `senha_alterada_em` tem de ser posterior a essa anotação (clock_timestamp no momento da gravação, não o início da transação).
#[tokio::test]
async fn senha_alterada_em_e_do_instante_da_gravacao_nao_do_inicio_da_transacao() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, _como_app, base, nome) = app_com(Some(config_para(porta))).await;
    let segredo = pedido_feliz(&app, &superusuario, &recebidas).await;
    let mut trava = superusuario.begin().await.unwrap();
    sqlx::query("SELECT id FROM app.pessoa WHERE id = 7 FOR UPDATE")
        .execute(&mut *trava)
        .await
        .unwrap();
    let troca = {
        let app = app.clone();
        tokio::spawn(async move { confirmar(&app, &segredo, SENHA_FORTE).await })
    };
    common::esperar_bloqueio_de_trava(&superusuario).await;
    tokio::time::sleep(Duration::from_millis(50)).await;
    let marca: f64 = sqlx::query_scalar("SELECT EXTRACT(EPOCH FROM clock_timestamp())::float8")
        .fetch_one(&mut *trava)
        .await
        .unwrap();
    trava.commit().await.unwrap();
    assert_eq!(troca.await.unwrap().0, StatusCode::NO_CONTENT);
    let gravado: f64 = sqlx::query_scalar(
        "SELECT EXTRACT(EPOCH FROM senha_alterada_em)::float8 FROM app.pessoa WHERE id = 7",
    )
    .fetch_one(&superusuario)
    .await
    .unwrap();
    assert!(
        gravado > marca,
        "gravado {gravado} deve ser posterior à marca {marca}"
    );
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn senha_de_128_caracteres_de_3_bytes_recusa_e_a_de_256_bytes_entra() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, _como_app, base, nome) = app_com(Some(config_para(porta))).await;
    let segredo = pedido_feliz(&app, &superusuario, &recebidas).await;
    // 128 caracteres de 3 bytes são 384 bytes: recusa como o login, sem gastar o link.
    let (status, corpo) = confirmar(&app, &segredo, &"€".repeat(128)).await;
    assert_eq!(
        (status, corpo.as_str()),
        (StatusCode::BAD_REQUEST, r#"{"erro":"senha_longa"}"#)
    );
    // 128 caracteres de 2 bytes são 256 bytes: passa na redefinição e no login.
    let (status, _) = confirmar(&app, &segredo, &"é".repeat(128)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (cookie, token) = sessao_e_token(&app, "/entrar").await;
    let corpo_login = common::corpo_login(&"%C3%A9".repeat(128), "");
    let resposta = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/entrar")
                .header(header::ACCEPT, "application/json")
                .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
                .header(header::CONTENT_LENGTH, corpo_login.len().to_string())
                .header("x-csrf-token", token)
                .header(header::COOKIE, cookie)
                .header(header::ORIGIN, ORIGEM)
                .body(Body::from(corpo_login))
                .unwrap(),
        )
        .await
        .unwrap();
    let (status, corpo) = resposta_de(resposta).await;
    assert_eq!(status, StatusCode::OK);
    assert!(
        corpo.contains(r#""autenticado":true"#),
        "login aceita a senha de 256 bytes: {corpo}"
    );
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn link_inexistente_recusa_com_link_invalido_sem_mexer_em_pedido() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, _como_app, base, nome) = app_com(Some(config_para(porta))).await;
    pedido_feliz(&app, &superusuario, &recebidas).await;
    let (status, corpo) = confirmar(&app, "00000000000000000000000000000000", SENHA_FORTE).await;
    assert_eq!(
        (status, corpo.as_str()),
        (StatusCode::BAD_REQUEST, r#"{"erro":"link_invalido"}"#)
    );
    let tentativas: i16 =
        sqlx::query_scalar("SELECT tentativas FROM app.pedido_redefinicao WHERE pessoa_id = 7")
            .fetch_one(&superusuario)
            .await
            .unwrap();
    assert_eq!(
        tentativas, 0,
        "segredo errado não gasta tentativa do pedido real"
    );
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn link_vencido_recusa_com_link_invalido() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, _como_app, base, nome) = app_com(Some(config_para(porta))).await;
    let segredo = pedido_feliz(&app, &superusuario, &recebidas).await;
    sqlx::query("UPDATE app.pedido_redefinicao SET expira_em = now() - interval '1 second' WHERE pessoa_id = 7")
        .execute(&superusuario)
        .await
        .unwrap();
    let (status, corpo) = confirmar(&app, &segredo, SENHA_FORTE).await;
    assert_eq!(
        (status, corpo.as_str()),
        (StatusCode::BAD_REQUEST, r#"{"erro":"link_invalido"}"#)
    );
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn cinco_tentativas_erradas_esgotam_o_link_mesmo_com_senha_certa() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, _como_app, base, nome) = app_com(Some(config_para(porta))).await;
    let segredo = pedido_feliz(&app, &superusuario, &recebidas).await;
    for _ in 0..5 {
        let (status, _) = confirmar(&app, &segredo, "curta-demais").await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }
    let (status, corpo) = confirmar(&app, &segredo, SENHA_FORTE).await;
    assert_eq!(
        (status, corpo.as_str()),
        (StatusCode::BAD_REQUEST, r#"{"erro":"link_invalido"}"#),
        "sexta tentativa recusada"
    );
    let tentativas: i16 =
        sqlx::query_scalar("SELECT tentativas FROM app.pedido_redefinicao WHERE pessoa_id = 7")
            .fetch_one(&superusuario)
            .await
            .unwrap();
    assert_eq!(tentativas, 5);
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn confirmar_sem_token_csrf_responde_403() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, _como_app, base, nome) = app_com(Some(config_para(porta))).await;
    let segredo = pedido_feliz(&app, &superusuario, &recebidas).await;
    let corpo = format!("segredo={segredo}&senha_nova={SENHA_FORTE}");
    let (status, _) = resposta_de(
        app.clone()
            .oneshot(formulario("/redefinir-senha/confirmar", None, None, &corpo))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn papel_app_nao_le_cpf_cifrado_nem_pedido_sem_contexto() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let (_app, superusuario, como_app, base, nome) = app_com(Some(config_para(porta))).await;
    let pedido_do_superusuario = sqlx::query("INSERT INTO app.pedido_redefinicao (pessoa_id, hash_segredo, solicitado_por_id, expira_em) VALUES (7, $1, 7, now() + interval '10 minutes')")
        .bind(banco::sha256_hex(b"fixo"))
        .execute(&superusuario)
        .await;
    assert!(pedido_do_superusuario.is_ok());
    let cifrado =
        sqlx::query_scalar::<_, Vec<u8>>("SELECT cpf_cifrado FROM app.pessoa WHERE id = 7")
            .fetch_one(&como_app)
            .await;
    assert!(cifrado.is_err(), "app não lê o CPF cifrado");
    let visiveis: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM app.pedido_redefinicao")
        .fetch_one(&como_app)
        .await
        .unwrap();
    assert_eq!(
        visiveis, 0,
        "sem contexto, o RLS não mostra pedido de ninguém"
    );
    let email: String = sqlx::query_scalar("SELECT email FROM app.pessoa WHERE id = 7")
        .fetch_one(&como_app)
        .await
        .unwrap();
    assert_eq!(email, EMAIL_PESSOA, "app lê e-mail para o envio");
    let _ = recebidas;
    common::limpar(&base, &nome).await;
}

// CPF da pessoa no contexto da senha (spec 021 F3): puro e formatado recusam como `senha_contexto`, pela função
// `app.cpf_cifrado_proprio()` (0018). O papel app segue sem SELECT em `cpf_cifrado`.
#[tokio::test]
async fn confirmar_recusa_cpf_puro_e_formatado_no_contexto_da_senha() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, _como_app, base, nome) = app_com(Some(config_para(porta))).await;
    let segredo = pedido_feliz(&app, &superusuario, &recebidas).await;
    let hash_antes: String = sqlx::query_scalar("SELECT senha_hash FROM app.pessoa WHERE id = 7")
        .fetch_one(&superusuario)
        .await
        .unwrap();
    let (status, corpo) = confirmar(&app, &segredo, "minha-52998224725-senha-forte-2026").await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "CPF puro: {corpo}");
    assert_eq!(corpo, r#"{"erro":"senha_contexto"}"#);
    let (status, corpo) = confirmar(&app, &segredo, "minha-529.982.247-25-senha-forte-2026").await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "CPF formatado: {corpo}");
    assert_eq!(corpo, r#"{"erro":"senha_contexto"}"#);
    let hash_depois: String = sqlx::query_scalar("SELECT senha_hash FROM app.pessoa WHERE id = 7")
        .fetch_one(&superusuario)
        .await
        .unwrap();
    assert_eq!(hash_antes, hash_depois, "nenhuma senha gravada");
    common::limpar(&base, &nome).await;
}

// Link de criar senha (convite por CPF novo ou titular, finalidade 'criacao'): a pessoa 7 nasce sem senha, como o banco
// deixa, e o segredo é conhecido aqui. `segundos` é o quanto falta para o link vencer (negativo: já venceu).
const SEGREDO_DE_CRIACAO: &str = "segredo-de-criacao-sintetico";

async fn pessoa_sem_senha_com_link(superusuario: &PgPool, finalidade: &str, segundos: f64) {
    sqlx::query("UPDATE app.pessoa SET senha_hash = '', deve_trocar_senha = true WHERE id = 7")
        .execute(superusuario)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO app.pedido_redefinicao (pessoa_id, hash_segredo, solicitado_por_id, expira_em, finalidade)
         VALUES (7, $1, NULL, now() + make_interval(secs => $2), $3)",
    )
    .bind(banco::sha256_hex(SEGREDO_DE_CRIACAO.as_bytes()))
    .bind(segundos)
    .bind(finalidade)
    .execute(superusuario)
    .await
    .unwrap();
}

async fn senha_gravada(superusuario: &PgPool) -> String {
    sqlx::query_scalar("SELECT senha_hash FROM app.pessoa WHERE id = 7")
        .fetch_one(superusuario)
        .await
        .unwrap()
}

// Dentro de 24 h (aqui, 23 h 59 min): a senha é gravada, a troca obrigatória sai e o link é gasto.
#[tokio::test]
async fn link_de_criar_senha_dentro_de_24_horas_grava_a_senha() {
    let (porta, _recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, _como_app, base, nome) = app_com(Some(config_para(porta))).await;
    pessoa_sem_senha_com_link(&superusuario, "criacao", 86340.0).await;
    let (status, corpo) = confirmar(&app, SEGREDO_DE_CRIACAO, SENHA_FORTE).await;
    assert_eq!((status, corpo.as_str()), (StatusCode::NO_CONTENT, ""));
    assert_ne!(senha_gravada(&superusuario).await, "", "a senha foi criada");
    let deve_trocar: bool =
        sqlx::query_scalar("SELECT deve_trocar_senha FROM app.pessoa WHERE id = 7")
            .fetch_one(&superusuario)
            .await
            .unwrap();
    assert!(!deve_trocar, "criar a senha tira a troca obrigatória");
    let (status_de_novo, _) = confirmar(&app, SEGREDO_DE_CRIACAO, SENHA_FORTE).await;
    assert_eq!(status_de_novo, StatusCode::BAD_REQUEST, "uso único");
    common::limpar(&base, &nome).await;
}

// Vencido (24 h mais 1 s, aqui: já venceu): recusa e não grava senha.
#[tokio::test]
async fn link_de_criar_senha_vencido_recusa_e_nao_grava() {
    let (porta, _recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, _como_app, base, nome) = app_com(Some(config_para(porta))).await;
    pessoa_sem_senha_com_link(&superusuario, "criacao", -1.0).await;
    let (status, corpo) = confirmar(&app, SEGREDO_DE_CRIACAO, SENHA_FORTE).await;
    assert_eq!(
        (status, corpo.as_str()),
        (StatusCode::BAD_REQUEST, r#"{"erro":"link_invalido"}"#)
    );
    assert_eq!(senha_gravada(&superusuario).await, "", "nada gravado");
    common::limpar(&base, &nome).await;
}

// Cinco senhas recusadas gastam as tentativas do link: a sexta, mesmo certa, responde link inválido.
#[tokio::test]
async fn link_de_criar_senha_recusa_a_sexta_tentativa() {
    let (porta, _recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, _como_app, base, nome) = app_com(Some(config_para(porta))).await;
    pessoa_sem_senha_com_link(&superusuario, "criacao", 86340.0).await;
    for _ in 0..5 {
        let (status, corpo) = confirmar(&app, SEGREDO_DE_CRIACAO, "curta-demais").await;
        assert_eq!(
            (status, corpo.as_str()),
            (StatusCode::BAD_REQUEST, r#"{"erro":"senha_curta"}"#)
        );
    }
    let (status, corpo) = confirmar(&app, SEGREDO_DE_CRIACAO, SENHA_FORTE).await;
    assert_eq!(
        (status, corpo.as_str()),
        (StatusCode::BAD_REQUEST, r#"{"erro":"link_invalido"}"#),
        "a sexta tentativa não vale"
    );
    assert_eq!(senha_gravada(&superusuario).await, "", "nada gravado");
    common::limpar(&base, &nome).await;
}

// Esqueci-senha continua com 10 min: um link de redefinição vencido não grava senha.
#[tokio::test]
async fn link_de_redefinicao_vencido_recusa() {
    let (porta, _recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, _como_app, base, nome) = app_com(Some(config_para(porta))).await;
    pessoa_sem_senha_com_link(&superusuario, "redefinicao", -1.0).await;
    let (status, corpo) = confirmar(&app, SEGREDO_DE_CRIACAO, SENHA_FORTE).await;
    assert_eq!(
        (status, corpo.as_str()),
        (StatusCode::BAD_REQUEST, r#"{"erro":"link_invalido"}"#)
    );
    assert_eq!(senha_gravada(&superusuario).await, "", "nada gravado");
    common::limpar(&base, &nome).await;
}

// O link confirmado troca a senha e não abre sessão: nem o cookie da visita nem o que a resposta devolve acessam /painel.
#[tokio::test]
async fn link_confirmado_nao_abre_sessao_nem_a_resposta_devolve_cookie_de_acesso() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let (app, superusuario, _como_app, base, nome) = app_com(Some(config_para(porta))).await;
    let segredo = pedido_feliz(&app, &superusuario, &recebidas).await;
    let (cookie, token) = sessao_e_token(&app, "/redefinir-senha").await;
    let corpo = format!("segredo={segredo}&senha_nova={SENHA_FORTE}");
    let resposta = app
        .clone()
        .oneshot(formulario(
            "/redefinir-senha/confirmar",
            Some(&cookie),
            Some(&token),
            &corpo,
        ))
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::NO_CONTENT);
    let mut cookies = vec![cookie.clone()];
    if let Some(valor) = resposta.headers().get(header::SET_COOKIE) {
        cookies.push(
            valor
                .to_str()
                .unwrap()
                .split(';')
                .next()
                .unwrap()
                .to_owned(),
        );
    }
    for c in &cookies {
        assert_ne!(
            common::status_painel(&app, c).await,
            StatusCode::OK,
            "cookie {c} não pode abrir o painel depois do link"
        );
    }
    common::limpar(&base, &nome).await;
}
