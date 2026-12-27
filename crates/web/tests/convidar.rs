// Spec 021 Fase 2, F2 (T2.2 e T2.3): rota `POST /convites` (contrato, ordem, CSRF, no-store, SMTP e piso). As regras de
// autoridade e de gravação estão provadas no banco (`crates/banco/tests/convidar_por_cpf.rs`); aqui só o contrato HTTP.
mod common;

use axum::http::{StatusCode, header};
use common::banco_apoio::pessoas_do_cpf;
use common::convite::{Cenario, ORIGEM, cenario, convites_do_cpf, pedido, pessoa_existente};
use common::smtp::{corpo_decodificado, esperar_mensagens, segredo_do_link, servidor_smtp};
use serde_json::{Value, json};
use std::time::{Duration, Instant};
use tower::ServiceExt;

const CPF_NOVO: &str = "12345678909";
const CPF_EXISTENTE: &str = "98765432100";

// CPF novo: 201 sem senha nem segredo na resposta; a pessoa nasce sem senha e recebe por e-mail um link de criar senha
// (24 h, uso único), que só o hash guarda no banco. A resposta não fica em cache.
#[tokio::test]
async fn cpf_novo_responde_201_sem_senha_e_manda_o_link_de_criar_senha_por_email() {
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
    );
    let json: Value = serde_json::from_str(&corpo).unwrap();
    assert_eq!(
        (
            json["pendente"].as_bool(),
            json["id"].is_i64(),
            json["concessao_id"].is_i64(),
            json.get("senha_temporaria").is_none(),
        ),
        (Some(false), true, true, true),
        "sem senha na resposta"
    );
    let pessoa = json["id"].as_i64().unwrap();
    let (hash, deve_trocar): (String, bool) =
        sqlx::query_as("SELECT senha_hash, deve_trocar_senha FROM app.pessoa WHERE id = $1")
            .bind(pessoa)
            .fetch_one(&c.superusuario)
            .await
            .unwrap();
    assert_eq!(hash, "", "sem senha: o login recusa até o link");
    assert!(deve_trocar);
    let mensagens = esperar_mensagens(&recebidas, 1).await;
    let email = corpo_decodificado(&mensagens[0].dados);
    assert!(
        email.contains("/redefinir-senha#segredo="),
        "link no e-mail"
    );
    assert!(!corpo.contains("segredo"), "o link não vai à resposta");
    // O link do e-mail tem o hash gravado, de criação e de 24 h: só o hash fica no banco.
    let segredo = segredo_do_link(&mensagens[0]);
    let (finalidade, horas): (String, f64) = sqlx::query_as(
        "SELECT finalidade, EXTRACT(EPOCH FROM (expira_em - now()))::float8 / 3600
           FROM app.pedido_redefinicao WHERE hash_segredo = $1 AND pessoa_id = $2",
    )
    .bind(banco::sha256_hex(segredo.as_bytes()))
    .bind(pessoa)
    .fetch_one(&c.superusuario)
    .await
    .unwrap();
    assert_eq!(finalidade, "criacao");
    assert!((23.9..=24.1).contains(&horas), "24 h, medido {horas}");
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

// Cota estourada (50 na última hora de quem convida): 400 `convites_demais`, nada gravado. Abaixo do limite, convida.
#[tokio::test]
async fn cota_estourada_responde_convites_demais_sem_gravar_e_abaixo_convida() {
    let (porta, _) = servidor_smtp(Duration::ZERO);
    let c = cenario(porta).await;
    preencher_cota(&c, 49).await;
    let (status, _, corpo) = c
        .enviar(&c.corpo(CPF_NOVO, "Convidada Sintetica", "nova@exemplo.test"))
        .await;
    assert_eq!(status, StatusCode::CREATED, "49 na hora: o 50º cabe");
    assert!(!corpo.contains("senha_temporaria"), "sem senha na resposta");
    preencher_cota(&c, 1).await;
    let (status, _, corpo) = c
        .enviar(&c.corpo(
            "98765432100",
            "Convidada Excedente",
            "excedente@exemplo.test",
        ))
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        corpo, r#"{"erro":"convites_demais"}"#,
        "mesmo corpo de hoje"
    );
    assert_eq!(pessoas_do_cpf(&c.superusuario, "98765432100").await, 0);
    c.fechar().await;
}

// Recusa dentro da gravação (reenvio cedo: o mesmo CPF com outro período, em menos de 60 s): 400 e nenhum e-mail. O
// e-mail sai só depois do commit, então a recusa não manda nada.
#[tokio::test]
async fn recusa_dentro_da_gravacao_nao_manda_email() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let c = cenario(porta).await;
    pessoa_existente(&c.superusuario, CPF_EXISTENTE).await;
    let primeiro = c.corpo(
        CPF_EXISTENTE,
        "Convidada Existente",
        "existente@exemplo.test",
    );
    let (status, _, _) = c.enviar(&primeiro).await;
    assert_eq!(status, StatusCode::CREATED);
    esperar_mensagens(&recebidas, 1).await;

    let mut segundo: Value = serde_json::from_str(&primeiro).unwrap();
    segundo["inicio"] = json!("2999-01-01T00:00:00Z");
    let (status, _, corpo) = c.enviar(&segundo.to_string()).await;
    assert_eq!(
        (status, corpo.as_str()),
        (StatusCode::BAD_REQUEST, r#"{"erro":"reenvio_cedo"}"#)
    );
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(
        recebidas.lock().unwrap().len(),
        1,
        "a recusa não manda e-mail"
    );
    c.fechar().await;
}

// Ordem "cota antes do hash" com as duas vagas do login presas: as duas tentativas de login travam no `FOR UPDATE` da
// pessoa 7 (convidador), sob `FOR NO KEY UPDATE` aqui, que não briga com o INSERT de convite. Com a cota estourada, o
// convite responde `convites_demais` antes de pedir vaga. Sem a checagem, esperaria a vaga e só volta depois do
// `lock_timeout` do login (5 s, `banco::LOCK_TIMEOUT_MS`), e o prazo de 3 s falha.
#[tokio::test]
async fn cota_responde_antes_de_pedir_vaga_do_hash_com_as_vagas_do_login_presas() {
    let (porta, _) = servidor_smtp(Duration::ZERO);
    let c = cenario(porta).await;
    preencher_cota(&c, 49).await;
    let (trava, logins) = prender_vagas_do_login(&c).await;

    // Abaixo da cota (49): o convite pede vaga e não termina enquanto as vagas estão presas.
    let abaixo = tokio::time::timeout(
        Duration::from_secs(1),
        c.enviar(&c.corpo(CPF_NOVO, "Convidada Abaixo", "abaixo@exemplo.test")),
    )
    .await;
    assert!(
        abaixo.is_err(),
        "abaixo da cota não termina com as vagas presas"
    );

    // Cota estourada (50): responde `convites_demais` dentro do prazo, sem esperar a vaga.
    preencher_cota(&c, 1).await;
    let inicio = Instant::now();
    let (status, _, corpo) = tokio::time::timeout(
        Duration::from_secs(3),
        c.enviar(&c.corpo(
            "98765432100",
            "Convidada Excedente",
            "excedente@exemplo.test",
        )),
    )
    .await
    .expect("com a cota estourada, responde antes do prazo de 3 s (o lock_timeout do login é 5 s)");
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(corpo, r#"{"erro":"convites_demais"}"#);
    assert!(
        inicio.elapsed() >= Duration::from_millis(490),
        "piso de 500 ms"
    );
    assert_eq!(pessoas_do_cpf(&c.superusuario, "98765432100").await, 0);

    trava.commit().await.unwrap();
    for login in logins {
        let status = tokio::time::timeout(Duration::from_secs(15), login)
            .await
            .expect("login termina depois de soltar a trava")
            .unwrap();
        assert!(!status.is_server_error(), "login: {status}");
    }
    c.fechar().await;
}

// Trava a pessoa 7 e deixa duas tentativas de login presas no FOR UPDATE dela, cada uma com uma vaga do semáforo.
async fn prender_vagas_do_login(
    c: &Cenario,
) -> (
    sqlx::Transaction<'_, sqlx::Postgres>,
    Vec<tokio::task::JoinHandle<StatusCode>>,
) {
    let mut trava = c.superusuario.begin().await.unwrap();
    sqlx::query("SELECT id FROM app.pessoa WHERE id = 7 FOR NO KEY UPDATE")
        .execute(&mut *trava)
        .await
        .unwrap();
    let logins: Vec<_> = (0..2)
        .map(|_| {
            let app = c.app.clone();
            tokio::spawn(async move {
                let (cookie, token) = common::obter_sessao_inicial(&app).await;
                let corpo = common::corpo_login(common::SENHA_ERRADA_SINTETICA, "%2Fpainel");
                app.oneshot(common::pedido_login(&cookie, &token, &corpo))
                    .await
                    .unwrap()
                    .status()
            })
        })
        .collect();
    assert!(
        esperar_presas(&c.superusuario, 2).await,
        "as duas vagas do login têm de estar presas no FOR UPDATE antes do teste"
    );
    (trava, logins)
}

// Espera (até 3 s, sem sleep fixo) até `esperadas` conexões paradas numa trava de linha no FOR UPDATE do login.
async fn esperar_presas(su: &sqlx::PgPool, esperadas: i64) -> bool {
    let fim = Instant::now() + Duration::from_secs(3);
    loop {
        let presas: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FOR UPDATE%'",
        )
        .fetch_one(su)
        .await
        .unwrap();
        if presas >= esperadas {
            return true;
        }
        if Instant::now() >= fim {
            return false;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

// Convites e pessoas criadas de quem convida na última hora, inseridos direto: enchem a cota de 50.
async fn preencher_cota(c: &Cenario, quantidade: i64) {
    sqlx::query(
        "INSERT INTO app.convite (pessoa_id, convidado_por_id, cargo_id, empresa_id, empresa_nome, cargo_nome, expira_em)
         SELECT 7, 7, $1, $2, 'Empresa', 'Cargo', now() + interval '7 days' FROM generate_series(1, $3)",
    )
    .bind(c.cargo_tecnico)
    .bind(c.empresa)
    .bind(quantidade)
    .execute(&c.superusuario)
    .await
    .unwrap();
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
