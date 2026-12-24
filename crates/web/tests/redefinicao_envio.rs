//! Esqueci a senha com envio e confirmação do link (spec 020 T6.1; Django `identidade/redefinicao.py`).
//!
//! Os pedidos HTTP usam um pool com `SET ROLE app` em cada conexão, como em produção (o pool padrão do teste é o
//! superusuário, que passaria por cima das grants e do RLS). O SMTP é um servidor falso local que grava o que recebe.

mod common;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use base64::Engine;
use sqlx::PgPool;
use sqlx::postgres::PgPoolOptions;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tower::ServiceExt;
use web::envio::ConfigEmail;
use web::roteador_com_envio;

const ORIGEM: &str = "https://exemplo.test";
const EMAIL_PESSOA: &str = "maria@exemplo.test";
const SENHA_FORTE: &str = "senha-nova-muito-segura-2026";
/// Marca do fragmento do link no corpo do e-mail (constante para não virar atribuição de segredo no texto).
const MARCA_SEGREDO: &str = "#segredo=";

#[derive(Clone, Debug)]
struct Recebida {
    destinatario: String,
    dados: String,
}

/// Lê o corpo do DATA até a linha `.` (fim da mensagem).
fn ler_dados<R: BufRead>(leitor: &mut R) -> String {
    let mut dados = String::new();
    loop {
        let mut parte = String::new();
        if leitor.read_line(&mut parte).unwrap_or(0) == 0 || parte == ".\r\n" {
            break;
        }
        dados.push_str(&parte);
    }
    dados
}

/// Uma conexão do SMTP falso: responde cada comando e grava as mensagens em `guarda`. `atraso` pausa no fim do DATA.
fn atender_conexao(mut fluxo: TcpStream, guarda: &Mutex<Vec<Recebida>>, atraso: Duration) {
    let mut leitor = BufReader::new(fluxo.try_clone().unwrap());
    let _ = fluxo.write_all(b"220 falso ESMTP\r\n");
    let mut destinatario = String::new();
    loop {
        let mut linha = String::new();
        if leitor.read_line(&mut linha).unwrap_or(0) == 0 {
            break;
        }
        let comando = linha.trim_end().to_ascii_uppercase();
        let resposta: &[u8] = if comando.starts_with("RCPT TO") {
            destinatario = linha
                .split_once(':')
                .map(|(_, v)| v.trim().trim_matches(|c| c == '<' || c == '>').to_owned())
                .unwrap_or_default();
            b"250 ok\r\n"
        } else if comando.starts_with("DATA") {
            let _ = fluxo.write_all(b"354 envie\r\n");
            let dados = ler_dados(&mut leitor);
            std::thread::sleep(atraso);
            guarda.lock().unwrap().push(Recebida {
                destinatario: destinatario.clone(),
                dados,
            });
            b"250 ok\r\n"
        } else if comando.starts_with("QUIT") {
            let _ = fluxo.write_all(b"221 tchau\r\n");
            break;
        } else if comando.starts_with("EHLO") || comando.starts_with("HELO") {
            b"250-localhost\r\n250 AUTH PLAIN LOGIN\r\n"
        } else if comando.starts_with("AUTH") {
            b"235 autenticado\r\n"
        } else {
            b"250 ok\r\n"
        };
        if fluxo.write_all(resposta).is_err() {
            break;
        }
    }
}

/// SMTP falso: aceita EHLO, AUTH, MAIL, RCPT, DATA e QUIT; grava cada mensagem. `atraso` simula servidor lento no DATA.
fn servidor_smtp(atraso: Duration) -> (u16, Arc<Mutex<Vec<Recebida>>>) {
    let escuta = TcpListener::bind("127.0.0.1:0").unwrap();
    let porta = escuta.local_addr().unwrap().port();
    let recebidas = Arc::new(Mutex::new(Vec::new()));
    let guarda = Arc::clone(&recebidas);
    std::thread::spawn(move || {
        for conexao in escuta.incoming() {
            let Ok(fluxo) = conexao else { continue };
            atender_conexao(fluxo, &guarda, atraso);
        }
    });
    (porta, recebidas)
}

fn config_para(porta: u16) -> ConfigEmail {
    ConfigEmail {
        host: "127.0.0.1".to_owned(),
        porta,
        usuario: "conta".to_owned(),
        senha: "smtp-1".to_owned(),
        prazo: Duration::from_secs(5),
        remetente: "AgriOn <nao-responder@exemplo.test>".to_owned(),
        tls_obrigatorio: false,
    }
}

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

/// Decodifica o corpo da mensagem (quoted-printable ou base64, como o lettre escolhe).
fn corpo_decodificado(bruto: &str) -> String {
    let (cabecalhos, corpo) = bruto
        .split_once("\r\n\r\n")
        .expect("mensagem com cabeçalhos");
    let codificacao = cabecalhos
        .lines()
        .find_map(|linha| linha.strip_prefix("Content-Transfer-Encoding:"))
        .map(|valor| valor.trim().to_ascii_lowercase())
        .unwrap_or_default();
    match codificacao.as_str() {
        "quoted-printable" => {
            let sem_quebra = corpo.replace("=\r\n", "");
            let bytes = sem_quebra.as_bytes();
            let mut saida = Vec::new();
            let mut i = 0;
            while i < bytes.len() {
                if bytes[i] == b'=' && i + 2 < bytes.len() {
                    let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap();
                    saida.push(u8::from_str_radix(hex, 16).unwrap());
                    i += 3;
                } else {
                    saida.push(bytes[i]);
                    i += 1;
                }
            }
            String::from_utf8_lossy(&saida).into_owned()
        }
        "base64" => {
            let limpo: String = corpo.chars().filter(|c| !c.is_whitespace()).collect();
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(limpo)
                .unwrap();
            String::from_utf8_lossy(&bytes).into_owned()
        }
        _ => corpo.to_owned(),
    }
}

/// Espera até `quantas` mensagens chegarem ao SMTP falso (ou 5 s).
async fn esperar_mensagens(recebidas: &Arc<Mutex<Vec<Recebida>>>, quantas: usize) -> Vec<Recebida> {
    let inicio = Instant::now();
    loop {
        let atual = recebidas.lock().unwrap().clone();
        if atual.len() >= quantas || inicio.elapsed() > Duration::from_secs(5) {
            return atual;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

/// Segredo do link do primeiro e-mail (pelo fragmento `#segredo=` do corpo decodificado).
fn segredo_do_link(mensagem: &Recebida) -> String {
    let corpo = corpo_decodificado(&mensagem.dados);
    let inicio = corpo.find(MARCA_SEGREDO).expect("link com segredo") + MARCA_SEGREDO.len();
    corpo[inicio..]
        .split(|c: char| c.is_whitespace())
        .next()
        .unwrap()
        .to_owned()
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
