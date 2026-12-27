// Spec 021 Fase 2, F1 (T2.1): log real da criação de empresa. Captura a camada global de `tracing` (DEBUG) durante um
// POST /empresas feliz e uma falha de SMTP; o log não leva CPF, senha nem o link de criar senha (que vai só ao e-mail).
// Dados sintéticos. O subscriber global é instalado uma vez por binário (OnceLock); os dois testes leem o mesmo log.
mod common;

use axum::{
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use common::Coletor;
use common::smtp::{
    app_com_envio_e_pool, config_para, esperar_mensagens, segredo_do_link, servidor_smtp,
    servidor_smtp_que_recusa,
};
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use tower::ServiceExt;
use web::log_global::instalar_log_com_saida;

const ORIGEM: &str = "https://exemplo.test";
const CPF: &str = "11144477735";
const CPF_COM_PONTUACAO: &str = "111.444.777-35";

static COLETOR: OnceLock<Coletor> = OnceLock::new();

fn coletor_global() -> Coletor {
    COLETOR
        .get_or_init(|| {
            let coletor = Coletor::novo();
            instalar_log_com_saida("debug", coletor.clone()).unwrap();
            coletor
        })
        .clone()
}

// Pessoa 7 vira Administrador da plataforma e entra; devolve o cookie e o token da sessão.
async fn logar_como_plataforma(
    app: &axum::Router,
    superusuario: &sqlx::PgPool,
) -> (String, String) {
    sqlx::query("UPDATE app.pessoa SET administrador_plataforma = true WHERE id = 7")
        .execute(superusuario)
        .await
        .unwrap();
    let (cookie, token) = common::obter_sessao_inicial(app).await;
    let login = common::enviar_login(app, &cookie, &token, "%2Fpainel").await;
    (common::cookie_da(login.headers()), token)
}

// POST /empresas com o nome dado e o titular sintético; devolve o status e o corpo.
async fn criar(app: &axum::Router, cookie: &str, token: &str, nome: &str) -> (StatusCode, String) {
    let corpo = format!(
        r#"{{"nome":"{nome}","nome_administrador":"Titular Log","email_administrador":"log@exemplo.test","cpf_administrador":"{CPF_COM_PONTUACAO}"}}"#
    );
    let resposta = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/empresas")
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::CONTENT_LENGTH, corpo.len().to_string())
                .header(header::COOKIE, cookie)
                .header(header::ORIGIN, ORIGEM)
                .header("x-csrf-token", token)
                .body(Body::from(corpo))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = resposta.status();
    let bytes = to_bytes(resposta.into_body(), 64 * 1024).await.unwrap();
    (status, String::from_utf8_lossy(&bytes).into_owned())
}

#[tokio::test]
async fn log_da_criacao_de_empresa_nao_leva_cpf_senha_nem_link() {
    let coletor = coletor_global();
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let (app, _como_app, superusuario, base, nome_banco) =
        app_com_envio_e_pool(config_para(porta), None).await;
    let (cookie, token) = logar_como_plataforma(&app, &superusuario).await;

    let (status, corpo) = criar(&app, &cookie, &token, "Empresa Log Sintetica").await;
    assert_eq!(status, StatusCode::CREATED);
    let json: serde_json::Value = serde_json::from_str(&corpo).unwrap();
    assert!(
        json.get("senha_temporaria").is_none(),
        "sem senha na resposta"
    );
    // O link de criar senha existe só no e-mail: é o segredo que o log não pode levar.
    let mensagens = esperar_mensagens(&recebidas, 1).await;
    let segredo = segredo_do_link(&mensagens[0]);

    let log = coletor.texto();
    assert!(
        log.contains("empresa_criada"),
        "o evento de criação aparece no log: {log}"
    );
    let gravadas: i64 =
        sqlx::query_scalar("SELECT count(*) FROM app.empresa WHERE nome = 'Empresa Log Sintetica'")
            .fetch_one(&superusuario)
            .await
            .unwrap();
    assert_eq!(gravadas, 1, "a empresa fica gravada");
    for proibido in [CPF, CPF_COM_PONTUACAO, segredo.as_str(), "log@exemplo.test"] {
        assert!(!log.contains(proibido), "{proibido} vazou no log: {log}");
    }

    superusuario.close().await;
    common::limpar(&base, &nome_banco).await;
}

// Falha de SMTP depois do commit: a empresa fica, o log leva `email_falhou` (o motivo, sem endereço nem link), e o
// segredo que o servidor recusado recebeu não aparece no log. Ele grava a mensagem antes de recusar, então o segredo é lido.
#[tokio::test]
async fn falha_de_smtp_na_criacao_loga_o_motivo_sem_cpf_nem_link() {
    let coletor = coletor_global();
    let (porta, recebidas) = servidor_smtp_que_recusa();
    let (app, _como_app, superusuario, base, nome_banco) =
        app_com_envio_e_pool(config_para(porta), None).await;
    let (cookie, token) = logar_como_plataforma(&app, &superusuario).await;

    let nome = "Empresa Falha Smtp Sintetica";
    let (status, _) = criar(&app, &cookie, &token, nome).await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "a falha de SMTP não desfaz a criação"
    );
    let mensagens = esperar_mensagens(&recebidas, 1).await;
    let segredo = segredo_do_link(&mensagens[0]);

    // O envio roda em segundo plano: espera o evento de falha aparecer no log (até 5 s).
    let inicio = Instant::now();
    while !coletor.texto().contains("email_falhou") && inicio.elapsed() < Duration::from_secs(5) {
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let log = coletor.texto();
    assert!(
        log.contains("email_falhou"),
        "a falha de SMTP aparece no log: {log}"
    );
    let gravadas: i64 = sqlx::query_scalar("SELECT count(*) FROM app.empresa WHERE nome = $1")
        .bind(nome)
        .fetch_one(&superusuario)
        .await
        .unwrap();
    assert_eq!(gravadas, 1, "a empresa fica mesmo com SMTP recusando");
    for proibido in [CPF, CPF_COM_PONTUACAO, segredo.as_str(), "log@exemplo.test"] {
        assert!(!log.contains(proibido), "{proibido} vazou no log: {log}");
    }

    superusuario.close().await;
    common::limpar(&base, &nome_banco).await;
}
