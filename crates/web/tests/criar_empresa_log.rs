// Spec 021 Fase 2, F1 (T2.1): log real da criação de empresa. Captura a camada global de `tracing` (DEBUG) durante um
// POST /empresas feliz e uma falha de SMTP; o log não leva CPF, senha temporária nem link. Dados sintéticos.
mod common;

use axum::{
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use common::Coletor;
use common::smtp::{app_com_envio_e_pool, config_para};
use tower::ServiceExt;
use web::log_global::instalar_log_com_saida;

const ORIGEM: &str = "https://exemplo.test";
const CPF: &str = "11144477735";
const CPF_COM_PONTUACAO: &str = "111.444.777-35";

#[tokio::test]
async fn log_da_criacao_de_empresa_nao_leva_cpf_senha_nem_link() {
    let coletor = Coletor::novo();
    instalar_log_com_saida("debug", coletor.clone()).unwrap();
    // Porta 1: o envio falha depois do commit, então o log também cobre o caminho de erro de SMTP.
    let (app, _como_app, superusuario, base, nome_banco) =
        app_com_envio_e_pool(config_para(1), None).await;
    sqlx::query("UPDATE app.pessoa SET administrador_plataforma = true WHERE id = 7")
        .execute(&superusuario)
        .await
        .unwrap();
    let (cookie, token) = common::obter_sessao_inicial(&app).await;
    let login = common::enviar_login(&app, &cookie, &token, "%2Fpainel").await;
    let cookie = common::cookie_da(login.headers());

    let corpo = format!(
        r#"{{"nome":"Empresa Log Sintetica","nome_administrador":"Titular Log","email_administrador":"log@exemplo.test","cpf_administrador":"{CPF_COM_PONTUACAO}"}}"#
    );
    let resposta = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/empresas")
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::CONTENT_LENGTH, corpo.len().to_string())
                .header(header::COOKIE, &cookie)
                .header(header::ORIGIN, ORIGEM)
                .header("x-csrf-token", &token)
                .body(Body::from(corpo))
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::CREATED);
    let bytes = to_bytes(resposta.into_body(), 64 * 1024).await.unwrap();
    let json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    let senha = json["senha_temporaria"].as_str().unwrap().to_owned();

    // Espera o envio em segundo plano terminar (a falha de SMTP sai como evento de log).
    for _ in 0..100 {
        if coletor.texto().contains("email_falhou") {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    let log = coletor.texto();
    assert!(
        log.contains("empresa_criada"),
        "o evento de criação aparece no log: {log}"
    );
    // Falha de SMTP não desfaz a empresa: a contagem fica aqui, junto do envio com porta fechada.
    let gravadas: i64 =
        sqlx::query_scalar("SELECT count(*) FROM app.empresa WHERE nome = 'Empresa Log Sintetica'")
            .fetch_one(&superusuario)
            .await
            .unwrap();
    assert_eq!(gravadas, 1, "empresa fica mesmo com SMTP fora");
    assert!(
        log.contains("email_falhou"),
        "a falha de SMTP aparece no log: {log}"
    );
    for proibido in [CPF, CPF_COM_PONTUACAO, senha.as_str(), "log@exemplo.test"] {
        assert!(!log.contains(proibido), "{proibido} vazou no log: {log}");
    }

    superusuario.close().await;
    common::limpar(&base, &nome_banco).await;
}
