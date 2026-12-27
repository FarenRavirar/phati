//! SMTP falso local para os testes de envio (spec 020 T6.1 e 021 T0A.3): responde o diálogo, grava cada mensagem
//! recebida e entrega o texto decodificado para as asserções. Usado por `redefinicao_envio` e `log_envio`.

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{Request, StatusCode, header};
use base64::Engine;
use sqlx::PgPool;
use sqlx::postgres::PgPoolOptions;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tower::ServiceExt;
use web::envio::ConfigEmail;

/// Origem pública dos testes de envio (cabeçalho Origin das mutações).
pub const ORIGEM: &str = "https://exemplo.test";
/// Pessoa do banco isolado que recebe o e-mail de redefinição (id 7 do fixture).
pub const EMAIL_PESSOA: &str = "maria@exemplo.test";

/// Marca do fragmento do link no corpo do e-mail (constante para não virar atribuição de segredo no texto).
pub const MARCA_SEGREDO: &str = "#segredo=";

#[derive(Clone, Debug)]
pub struct Recebida {
    pub destinatario: String,
    pub dados: String,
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
fn atender_conexao(
    mut fluxo: TcpStream,
    guarda: &Mutex<Vec<Recebida>>,
    atraso: Duration,
    recusar: bool,
) {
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
            if recusar {
                b"554 recusada\r\n"
            } else {
                b"250 ok\r\n"
            }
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
pub fn servidor_smtp(atraso: Duration) -> (u16, Arc<Mutex<Vec<Recebida>>>) {
    servidor(atraso, false)
}

/// SMTP falso que grava a mensagem e depois recusa o DATA (554): o envio falha, e o log leva `email_falhou`.
pub fn servidor_smtp_que_recusa() -> (u16, Arc<Mutex<Vec<Recebida>>>) {
    servidor(Duration::ZERO, true)
}

fn servidor(atraso: Duration, recusar: bool) -> (u16, Arc<Mutex<Vec<Recebida>>>) {
    let escuta = TcpListener::bind("127.0.0.1:0").unwrap();
    let porta = escuta.local_addr().unwrap().port();
    let recebidas = Arc::new(Mutex::new(Vec::new()));
    let guarda = Arc::clone(&recebidas);
    std::thread::spawn(move || {
        for conexao in escuta.incoming() {
            let Ok(fluxo) = conexao else { continue };
            atender_conexao(fluxo, &guarda, atraso, recusar);
        }
    });
    (porta, recebidas)
}

pub fn config_para(porta: u16) -> ConfigEmail {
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

/// Decodifica o corpo da mensagem (quoted-printable ou base64, como o lettre escolhe).
pub fn corpo_decodificado(bruto: &str) -> String {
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
pub async fn esperar_mensagens(
    recebidas: &Arc<Mutex<Vec<Recebida>>>,
    quantas: usize,
) -> Vec<Recebida> {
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
pub fn segredo_do_link(mensagem: &Recebida) -> String {
    let corpo = corpo_decodificado(&mensagem.dados);
    let inicio = corpo.find(MARCA_SEGREDO).expect("link com segredo") + MARCA_SEGREDO.len();
    corpo[inicio..]
        .split(|c: char| c.is_whitespace())
        .next()
        .unwrap()
        .to_owned()
}

/// Pool como o papel `app` de produção (`SET ROLE app` em cada conexão): o RLS vale nos pedidos HTTP.
pub async fn pool_como_app(base: &str, nome: &str) -> PgPool {
    PgPoolOptions::new()
        .max_connections(5)
        .after_connect(|conexao, _| {
            Box::pin(async move {
                sqlx::query("SET ROLE app").execute(&mut *conexao).await?;
                Ok(())
            })
        })
        .connect(&super::url_com_banco(base, nome))
        .await
        .unwrap()
}

/// App com envio ligado (SMTP falso ou porta fechada) e, se `estatico`, o build de casca do SvelteKit.
/// Devolve o roteador, o pool superusuário (para conferir o banco) e base/nome do banco para `limpar`.
pub async fn app_com_envio(
    envio: ConfigEmail,
    estatico: Option<PathBuf>,
) -> (Router, PgPool, String, String) {
    let (app, _pool_app, superusuario, base, nome) = app_com_envio_e_pool(envio, estatico).await;
    (app, superusuario, base, nome)
}

/// Igual a `app_com_envio`, e devolve também o pool do app: fechá-lo faz o banco do app "indisponível" para o roteador.
pub async fn app_com_envio_e_pool(
    envio: ConfigEmail,
    estatico: Option<PathBuf>,
) -> (Router, PgPool, PgPool, String, String) {
    let (superusuario, base, nome) = super::banco_isolado().await;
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
    let segredo = super::banco_apoio::segredo(&superusuario).await;
    let app = web::roteador_com_envio(
        como_app.clone(),
        super::chave_teste(),
        ORIGEM,
        false,
        segredo,
        None,
        4,
        estatico,
        web::ConfiguracaoCspMapa::do_ambiente(),
        Some(envio),
    );
    (app, como_app, superusuario, base, nome)
}

/// Sessão e token CSRF de uma visita JSON à página `caminho`.
pub async fn sessao_e_token(app: &Router, caminho: &str) -> (String, String) {
    let resposta = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(caminho)
                .header(header::ACCEPT, "application/json")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::OK);
    let cookie = super::cookie_da(resposta.headers());
    let corpo = to_bytes(resposta.into_body(), 4096).await.unwrap();
    let json: serde_json::Value = serde_json::from_slice(&corpo).unwrap();
    (cookie, json["csrf_token"].as_str().unwrap().to_owned())
}

/// Formulário POST com cookie, token CSRF e Origin válidos.
pub fn formulario(uri: &str, cookie: &str, token: &str, corpo: &str) -> Request<Body> {
    Request::builder()
        .method("POST")
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
        .header(header::CONTENT_LENGTH, corpo.len().to_string())
        .header(header::COOKIE, cookie)
        .header("x-csrf-token", token)
        .header(header::ORIGIN, ORIGEM)
        .body(Body::from(corpo.to_owned()))
        .unwrap()
}

/// Pedido de esqueci a senha com CSRF válido para o CPF sintético; devolve só o status.
pub async fn pedir_redefinicao(app: &Router) -> StatusCode {
    let (cookie, token) = sessao_e_token(app, "/esqueci-senha").await;
    let corpo = format!("cpf={}", super::CPF_SINTETICO);
    app.clone()
        .oneshot(formulario("/esqueci-senha", &cookie, &token, &corpo))
        .await
        .unwrap()
        .status()
}
