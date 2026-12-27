// Spec 021 Fase 2, F2 (T2.2 e T2.3): rota `POST /convites` (contrato, ordem, CSRF, no-store, SMTP e piso). As regras de
// autoridade e de gravação estão provadas no banco (`crates/banco/tests/convidar_por_cpf.rs`); aqui só o contrato HTTP.
mod common;

use axum::http::{StatusCode, header};
use common::banco_apoio::pessoas_do_cpf;
use common::convite::{Cenario, ORIGEM, cenario, convites_do_cpf, pedido, pessoa_existente};
use common::smtp::{corpo_decodificado, esperar_mensagens, servidor_smtp};
use serde_json::{Value, json};
use std::time::{Duration, Instant};
use tower::ServiceExt;

const CPF_NOVO: &str = "12345678909";
const CPF_EXISTENTE: &str = "98765432100";

#[tokio::test]
async fn cpf_novo_responde_201_com_a_senha_uma_vez_sem_cache_e_manda_o_mesmo_texto_por_email() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let c = cenario(porta).await;

    let (status, cabecalhos, corpo) = c
        .enviar(&c.corpo(CPF_NOVO, "Convidada Sintetica", "nova@exemplo.test"))
        .await;

    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(
        cabecalhos
            .get(header::CACHE_CONTROL)
            .map(|v| v.to_str().unwrap()),
        Some("no-store"),
        "a resposta com a senha não fica em cache"
    );
    let json: Value = serde_json::from_str(&corpo).unwrap();
    let senha = json["senha_temporaria"]
        .as_str()
        .expect("senha na resposta");
    assert_eq!(senha.len(), 16);
    assert_eq!(
        (
            json["pendente"].as_bool(),
            json["id"].is_i64(),
            json["concessao_id"].is_i64()
        ),
        (Some(false), true, true)
    );
    // A senha é a mesma do hash gravado (o login verifica esse hash) e a pessoa troca na primeira entrada.
    let (hash, deve_trocar): (String, bool) =
        sqlx::query_as("SELECT senha_hash, deve_trocar_senha FROM app.pessoa WHERE id = $1")
            .bind(json["id"].as_i64().unwrap())
            .fetch_one(&c.superusuario)
            .await
            .unwrap();
    let verificacao = argon2::PasswordHash::new(&hash).unwrap();
    assert!(
        argon2::PasswordVerifier::verify_password(
            &argon2::Argon2::default(),
            senha.as_bytes(),
            &verificacao
        )
        .is_ok()
    );
    assert!(deve_trocar);
    let mensagens = esperar_mensagens(&recebidas, 1).await;
    assert!(
        corpo_decodificado(&mensagens[0].dados)
            .contains(&format!("Sua senha temporária é: {senha}"))
    );
    c.fechar().await;
}

#[tokio::test]
async fn cpf_existente_responde_201_so_com_pendente_e_manda_convite() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let c = cenario(porta).await;
    pessoa_existente(&c.superusuario, CPF_EXISTENTE).await;

    let (status, _, corpo) = c
        .enviar(&c.corpo(
            CPF_EXISTENTE,
            "Convidada Existente",
            "existente@exemplo.test",
        ))
        .await;

    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(
        corpo, r#"{"pendente":true}"#,
        "sem id, nome, e-mail nem senha da pessoa existente"
    );
    assert_eq!(convites_do_cpf(&c.superusuario, CPF_EXISTENTE).await, 1);
    let mensagens = esperar_mensagens(&recebidas, 1).await;
    assert!(corpo_decodificado(&mensagens[0].dados).contains("convidou você para participar"));
    c.fechar().await;
}

// Piso de 500 ms para entrada inválida e para negado; o negado responde 404 sem corpo, igual à rota inexistente.
#[tokio::test]
async fn piso_de_500_ms_vale_para_resposta_negada_e_entrada_invalida() {
    let (porta, _) = servidor_smtp(Duration::ZERO);
    let c = cenario(porta).await;
    let inicio = Instant::now();
    let (status, _, _) = c.enviar("{nao-json").await;
    let entrada = inicio.elapsed();
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(
        entrada >= Duration::from_millis(490),
        "entrada inválida: {entrada:?}"
    );
    let inicio = Instant::now();
    let negado_corpo = json!({"nome": "x", "email": "x@exemplo.test", "cpf": CPF_NOVO, "cargo_id": 0, "empresa_id": 0});
    let (status, _, corpo) = c.enviar(&negado_corpo.to_string()).await;
    let negado = inicio.elapsed();
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(corpo.is_empty(), "404 sem corpo: {corpo:?}");
    assert!(negado >= Duration::from_millis(490), "negado: {negado:?}");
    c.fechar().await;
}

#[tokio::test]
async fn corpo_acima_do_teto_recusa_413_no_convite() {
    let (porta, _) = servidor_smtp(Duration::ZERO);
    let c = cenario(porta).await;
    let grande = "x".repeat(64 * 1024 + 1);
    let (status, _, _) = c.enviar(&grande).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    c.fechar().await;
}

#[tokio::test]
async fn sem_sessao_sem_csrf_e_origem_estrangeira_nao_convidam() {
    let (porta, _) = servidor_smtp(Duration::ZERO);
    let c = cenario(porta).await;
    let corpo = c.corpo(CPF_NOVO, "Sem Sessao", "sem@exemplo.test");
    let sem_sessao = c
        .app
        .clone()
        .oneshot(pedido(None, Some(&c.token), Some(ORIGEM), &corpo))
        .await
        .unwrap();
    assert_ne!(sem_sessao.status(), StatusCode::CREATED, "sem sessão");
    let sem_csrf = c
        .app
        .clone()
        .oneshot(pedido(Some(&c.cookie), None, Some(ORIGEM), &corpo))
        .await
        .unwrap();
    assert_eq!(sem_csrf.status(), StatusCode::FORBIDDEN, "sem token CSRF");
    let outra = c
        .app
        .clone()
        .oneshot(pedido(
            Some(&c.cookie),
            Some(&c.token),
            Some("https://outro.test"),
            &corpo,
        ))
        .await
        .unwrap();
    assert_eq!(
        outra.status(),
        StatusCode::FORBIDDEN,
        "origem de outro site"
    );
    assert_eq!(
        pessoas_do_cpf(&c.superusuario, CPF_NOVO).await,
        0,
        "nada gravado"
    );
    c.fechar().await;
}

// Corpo do pedido com o CPF dado e campos extras (período, categorias, campo fora do contrato).
fn corpo_com(c: &Cenario, cpf: &str, extra: Value) -> String {
    let mut corpo = json!({
        "nome": "Nome", "email": "x@exemplo.test", "cpf": cpf, "cargo_id": c.cargo_tecnico,
        "empresa_id": c.empresa, "fazenda_id": c.fazenda,
    });
    corpo
        .as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    corpo.to_string()
}

// Entradas inválidas do contrato, cada uma com o código do seu erro: nome, e-mail, CPF, período e corpo que não é JSON.
fn casos_de_campos(c: &Cenario) -> Vec<(String, &'static str)> {
    vec![
        (c.corpo(CPF_NOVO, "   ", "x@exemplo.test"), "nome_invalido"),
        (c.corpo(CPF_NOVO, "Nome", "nao-e-email"), "email_invalido"),
        (
            c.corpo("52998224726", "Nome", "x@exemplo.test"),
            "cpf_invalido",
        ),
        (
            corpo_com(
                c,
                CPF_NOVO,
                json!({"inicio": "2999-01-02T00:00:00Z", "fim": "2999-01-01T00:00:00Z"}),
            ),
            "periodo_invalido",
        ),
        (
            corpo_com(c, CPF_NOVO, json!({"fim": "2020-01-01T00:00:00Z"})),
            "periodo_invalido",
        ),
        (
            corpo_com(c, CPF_EXISTENTE, json!({"fim": "2020-01-01T00:00:00Z"})),
            "periodo_invalido",
        ),
        (
            corpo_com(
                c,
                CPF_NOVO,
                json!({"inicio": "2019-01-01T00:00:00Z", "fim": "2020-01-01T00:00:00Z"}),
            ),
            "periodo_invalido",
        ),
        (
            corpo_com(
                c,
                CPF_EXISTENTE,
                json!({"inicio": "2019-01-01T00:00:00Z", "fim": "2020-01-01T00:00:00Z"}),
            ),
            "periodo_invalido",
        ),
        (
            corpo_com(
                c,
                CPF_NOVO,
                json!({"inicio": "0000-01-01T00:00:00Z", "fim": "0000-02-01T00:00:00Z"}),
            ),
            "periodo_invalido",
        ),
        ("{nao-json".to_owned(), "entrada_invalida"),
    ]
}

// Categorias acima do teto e campo fora do contrato: entrada inválida, sem consultar nem gravar.
fn casos_de_corpo(c: &Cenario) -> Vec<(String, &'static str)> {
    vec![
        (
            corpo_com(c, CPF_NOVO, json!({"categorias": vec![1; 101]})),
            "entrada_invalida",
        ),
        (
            corpo_com(c, CPF_NOVO, json!({"campo_extra": true})),
            "entrada_invalida",
        ),
    ]
}

// Cada entrada inválida responde o código do seu erro e não grava: nome, e-mail, CPF, período (fim antes do início, fim
// já passado, período inteiro no passado, ano 0000), categorias acima do teto (101) e campo fora do contrato, e corpo
// que não é JSON. Pessoa existente e pessoa nova, para que nenhum caso grave convite ou pessoa.
#[tokio::test]
async fn entrada_invalida_responde_o_codigo_do_erro_sem_gravar() {
    let (porta, _) = servidor_smtp(Duration::ZERO);
    let c = cenario(porta).await;
    pessoa_existente(&c.superusuario, CPF_EXISTENTE).await;
    for (corpo, codigo) in casos_de_campos(&c).into_iter().chain(casos_de_corpo(&c)) {
        let (status, _, resposta) = c.enviar(&corpo).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{codigo}: {resposta}");
        assert!(resposta.contains(codigo), "{codigo}: {resposta}");
    }
    // Exatamente 100 categorias passa do teto (Django `api.py:42`): o pedido segue e a autoridade nega as ids inexistentes.
    let mut cem = json!({
        "nome": "Nome", "email": "x@exemplo.test", "cpf": CPF_NOVO, "cargo_id": c.cargo_tecnico,
        "empresa_id": c.empresa, "fazenda_id": c.fazenda,
    });
    cem["categorias"] = json!(vec![1; 100]);
    let (status, _, resposta) = c.enviar(&cem.to_string()).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "100 categorias: {resposta}");
    assert_eq!(pessoas_do_cpf(&c.superusuario, CPF_NOVO).await, 0);
    assert_eq!(convites_do_cpf(&c.superusuario, CPF_EXISTENTE).await, 0);
    c.fechar().await;
}

#[tokio::test]
async fn falha_de_smtp_nao_desfaz_o_convite() {
    // Porta 1: nada escuta. O envio falha depois do commit; o convite continua gravado.
    let c = cenario(1).await;
    pessoa_existente(&c.superusuario, CPF_EXISTENTE).await;
    let (status, _, _) = c
        .enviar(&c.corpo(CPF_EXISTENTE, "Com Falha", "falha@exemplo.test"))
        .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(convites_do_cpf(&c.superusuario, CPF_EXISTENTE).await, 1);
    c.fechar().await;
}

// Deslocamento +20:00 é recusado pelo banco se for gravado como veio; a camada web converte para UTC, então o mesmo
// instante (2998-12-31T04:00Z) entra e fica gravado.
#[tokio::test]
async fn deslocamento_fora_do_banco_grava_em_utc() {
    let (porta, _) = servidor_smtp(Duration::ZERO);
    let c = cenario(porta).await;
    let corpo = json!({
        "nome": "Nome", "email": "x@exemplo.test", "cpf": CPF_NOVO, "cargo_id": c.cargo_tecnico,
        "empresa_id": c.empresa, "fazenda_id": c.fazenda,
        "inicio": "2999-01-01T00:00:00+20:00", "fim": "2999-02-01T00:00:00+20:00",
    })
    .to_string();
    let (status, _, resposta) = c.enviar(&corpo).await;
    assert_eq!(status, StatusCode::CREATED, "{resposta}");
    let id = serde_json::from_str::<Value>(&resposta).unwrap()["id"]
        .as_i64()
        .expect("id da pessoa nova");
    let em_utc: bool = sqlx::query_scalar(
        "SELECT inicio = '2998-12-31T04:00:00Z'::timestamptz FROM app.concessao WHERE pessoa_id = $1",
    )
    .bind(id)
    .fetch_one(&c.superusuario)
    .await
    .unwrap();
    assert!(em_utc, "o início foi gravado em UTC, no mesmo instante");
    c.fechar().await;
}
