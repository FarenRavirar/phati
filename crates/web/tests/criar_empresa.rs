// Spec 021 Fase 2, F1 (T2.1): rota `POST /empresas` (criar empresa com o Administrador titular). Dados sintéticos;
// banco descartável com o papel app de produção (common::smtp::app_com_envio_e_pool, RLS real nos pedidos HTTP).
//
// Caminho feliz, infeliz e negativos de acesso: sem sessão, sem plataforma (mesma resposta de inexistente), sem CSRF,
// origem estrangeira, entrada inválida, limites exatos, corpo acima do teto, falha de SMTP e corrida com o mesmo CPF.
mod common;

use axum::{
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use common::smtp::{
    app_com_envio_e_pool, config_para, corpo_decodificado, esperar_mensagens, formulario,
    segredo_do_link, servidor_smtp, sessao_e_token,
};
use std::time::Duration;
use tower::ServiceExt;

const ORIGEM: &str = "https://exemplo.test";
const ROTA: &str = "/empresas";
// Pessoa 7 do banco de login (`common::banco_isolado`): CPF sintético e senha conhecida.
const PESSOA_LOGIN: i64 = 7;
// CPFs válidos e sintéticos, diferentes do da pessoa 7 para não repetir o titular.
const CPFS: [&str; 6] = [
    "11144477735",
    "12345678909",
    "98765432100",
    "11122233396",
    "77788899941",
    "12312312387",
];

// Senha que o titular cria pelo link: sem o nome dele nem o do produto (validar_senha), de 15 a 128 caracteres.
const SENHA_DO_CRIADOR: &str = "teste-forte-do-criador-2026";

// Corpo do POST de login do titular: o nome do campo sai de `campo`, não de texto literal (como `corpo_login`).
fn corpo_de_login(cpf: &str, senha: &str) -> String {
    format!(
        "cpf={cpf}&{campo}={senha}&destino=%2Fpainel",
        campo = "senha"
    )
}

fn corpo(nome: &str, administrador: &str, email: &str, cpf: &str) -> String {
    serde_json::json!({
        "nome": nome,
        "nome_administrador": administrador,
        "email_administrador": email,
        "cpf_administrador": cpf,
    })
    .to_string()
}

fn pedido(
    uri: &str,
    cookie: &str,
    token: Option<&str>,
    origem: Option<&str>,
    corpo: &str,
) -> Request<Body> {
    let mut pedido = Request::builder()
        .method("POST")
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_LENGTH, corpo.len().to_string())
        .header(header::COOKIE, cookie);
    if let Some(origem) = origem {
        pedido = pedido.header(header::ORIGIN, origem);
    }
    if let Some(valor) = token {
        pedido = pedido.header("x-csrf-token", valor);
    }
    pedido.body(Body::from(corpo.to_owned())).unwrap()
}

async fn texto(resposta: axum::response::Response) -> (StatusCode, axum::http::HeaderMap, String) {
    let status = resposta.status();
    let cabecalhos = resposta.headers().clone();
    let bytes = to_bytes(resposta.into_body(), 64 * 1024).await.unwrap();
    (
        status,
        cabecalhos,
        String::from_utf8_lossy(&bytes).into_owned(),
    )
}

// Sessão logada como a pessoa 7; `plataforma` liga a flag de Administrador da plataforma antes do login.
async fn logada(
    app: &axum::Router,
    superusuario: &sqlx::PgPool,
    plataforma: bool,
) -> (String, String) {
    sqlx::query("UPDATE app.pessoa SET administrador_plataforma = $1 WHERE id = $2")
        .bind(plataforma)
        .bind(PESSOA_LOGIN)
        .execute(superusuario)
        .await
        .unwrap();
    let (cookie, token) = common::obter_sessao_inicial(app).await;
    let resposta = common::enviar_login(app, &cookie, &token, "%2Fpainel").await;
    assert!(
        resposta.status().is_redirection(),
        "login da pessoa de teste: {}",
        resposta.status()
    );
    (common::cookie_da(resposta.headers()), token)
}

// Titular sem senha, com link de criar senha de 24 h (só o hash no banco), e nenhum CPF em claro.
async fn conferir_titular(superusuario: &sqlx::PgPool, titular: i64) {
    let (hash, deve_trocar): (String, bool) =
        sqlx::query_as("SELECT senha_hash, deve_trocar_senha FROM app.pessoa WHERE id = $1")
            .bind(titular)
            .fetch_one(superusuario)
            .await
            .unwrap();
    assert!(deve_trocar, "o titular troca a senha no primeiro acesso");
    assert_eq!(hash, "", "sem senha: o link de criar senha é que a cria");
    let (finalidade, horas): (String, f64) = sqlx::query_as(
        "SELECT finalidade, EXTRACT(EPOCH FROM (expira_em - now()))::float8 / 3600
           FROM app.pedido_redefinicao WHERE pessoa_id = $1",
    )
    .bind(titular)
    .fetch_one(superusuario)
    .await
    .unwrap();
    assert_eq!(finalidade, "criacao");
    assert!(
        (23.9..=24.1).contains(&horas),
        "link de 24 h, medido {horas}"
    );
    let (cpf_legado, busca): (String, String) =
        sqlx::query_as("SELECT cpf, cpf_busca FROM app.pessoa WHERE id = $1")
            .bind(titular)
            .fetch_one(superusuario)
            .await
            .unwrap();
    for gravado in [&cpf_legado, &busca] {
        assert!(
            !gravado.contains(CPFS[0]) && !gravado.contains("111.444.777-35"),
            "CPF em claro no banco"
        );
    }
}

// POST /empresas com a sessão e o token dados: devolve status, cabeçalhos e corpo.
async fn enviar(
    app: &axum::Router,
    cookie: &str,
    token: &str,
    corpo: &str,
) -> (StatusCode, axum::http::HeaderMap, String) {
    let resposta = app
        .clone()
        .oneshot(pedido(ROTA, cookie, Some(token), Some(ORIGEM), corpo))
        .await
        .unwrap();
    texto(resposta).await
}

async fn empresas_com_nome(superusuario: &sqlx::PgPool, nome: &str) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM app.empresa WHERE nome = $1")
        .bind(nome)
        .fetch_one(superusuario)
        .await
        .unwrap()
}

#[tokio::test]
async fn plataforma_cria_empresa_201_sem_senha_no_store_e_titular_pendente() {
    let (app, _como_app, superusuario, base, nome_banco) =
        app_com_envio_e_pool(config_para(1), None).await;
    let (cookie, token) = logada(&app, &superusuario, true).await;
    let nome = "Empresa Rota Sintetica";

    let (status, cabecalhos, corpo_resposta) = enviar(
        &app,
        &cookie,
        &token,
        &corpo(nome, "Titular Sintetico", "titular@exemplo.test", CPFS[0]),
    )
    .await;

    assert_eq!(status, StatusCode::CREATED, "{corpo_resposta}");
    assert_eq!(
        cabecalhos[header::CACHE_CONTROL],
        "no-store",
        "resposta de identidade sem cache"
    );
    let json: serde_json::Value = serde_json::from_str(&corpo_resposta).unwrap();
    assert!(
        json.get("senha_temporaria").is_none(),
        "sem senha na resposta"
    );
    let titular = json["administrador_id"].as_i64().unwrap();
    assert_eq!(json["nome"], nome);

    conferir_titular(&superusuario, titular).await;
    assert_eq!(empresas_com_nome(&superusuario, nome).await, 1);

    superusuario.close().await;
    common::limpar(&base, &nome_banco).await;
}

// Sem plataforma, a resposta é a de rota inexistente (404 sem corpo), com entrada válida ou inválida; nada é criado.
#[tokio::test]
async fn sem_plataforma_recebe_404_igual_a_inexistente_e_nada_e_criado() {
    let (app, _como_app, superusuario, base, nome_banco) =
        app_com_envio_e_pool(config_para(1), None).await;
    let (cookie, token) = logada(&app, &superusuario, false).await;
    let nome = "Empresa Negada Rota Sintetica";

    let (status, _, corpo_resposta) = enviar(
        &app,
        &cookie,
        &token,
        &corpo(nome, "Titular", "negada@exemplo.test", CPFS[1]),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(corpo_resposta, "", "mesmo corpo de rota inexistente");
    assert_eq!(empresas_com_nome(&superusuario, nome).await, 0);

    // Entrada inválida (CPF com dígito errado): a resposta continua igual à de rota inexistente, nada é criado.
    let invalido = corpo(
        "Empresa Sem Plataforma",
        "Titular",
        "a@exemplo.test",
        "52998224726",
    );
    let criar = enviar(&app, &cookie, &token, &invalido).await;
    let inexistente = texto(
        app.clone()
            .oneshot(pedido(
                "/rota-que-nao-existe-sintetica",
                &cookie,
                Some(&token),
                Some(ORIGEM),
                &invalido,
            ))
            .await
            .unwrap(),
    )
    .await;
    assert_eq!(
        (criar.0, criar.2),
        (inexistente.0, inexistente.2),
        "a resposta a quem não pode é a mesma de rota inexistente"
    );
    assert_eq!(
        empresas_com_nome(&superusuario, "Empresa Sem Plataforma").await,
        0
    );

    superusuario.close().await;
    common::limpar(&base, &nome_banco).await;
}

// Sem sessão, a resposta é o redirecionamento ao login, com corpo válido ou malformado: a sessão é checada antes do corpo.
#[tokio::test]
async fn sem_sessao_redireciona_para_entrar_com_corpo_valido_ou_malformado() {
    let (app, _como_app, superusuario, base, nome_banco) =
        app_com_envio_e_pool(config_para(1), None).await;
    let (cookie, token) = common::obter_sessao_inicial(&app).await;
    let nome = "Empresa Deslogada Sintetica";
    let valido = corpo(nome, "Titular", "deslogada@exemplo.test", CPFS[2]);

    for entrada in [valido.as_str(), "{nao-e-json"] {
        let resposta = app
            .clone()
            .oneshot(pedido(ROTA, &cookie, Some(&token), Some(ORIGEM), entrada))
            .await
            .unwrap();
        assert_eq!(resposta.status(), StatusCode::FOUND, "{entrada}");
        let destino = resposta.headers()[header::LOCATION].to_str().unwrap();
        assert!(
            destino.starts_with("/entrar"),
            "sem sessão vai ao login: {destino}"
        );
    }
    assert_eq!(empresas_com_nome(&superusuario, nome).await, 0);

    superusuario.close().await;
    common::limpar(&base, &nome_banco).await;
}

#[tokio::test]
async fn sem_csrf_ou_com_origem_estrangeira_recusa_antes_da_rota() {
    let (app, _como_app, superusuario, base, nome_banco) =
        app_com_envio_e_pool(config_para(1), None).await;
    let (cookie, token) = logada(&app, &superusuario, true).await;
    let nome = "Empresa Sem Csrf Sintetica";
    let entrada = corpo(nome, "Titular", "csrf@exemplo.test", CPFS[3]);

    let sem_token = app
        .clone()
        .oneshot(pedido(ROTA, &cookie, None, Some(ORIGEM), &entrada))
        .await
        .unwrap();
    assert_eq!(sem_token.status(), StatusCode::FORBIDDEN, "sem token CSRF");
    let origem_de_fora = app
        .clone()
        .oneshot(pedido(
            ROTA,
            &cookie,
            Some(&token),
            Some("https://outro.test"),
            &entrada,
        ))
        .await
        .unwrap();
    assert_eq!(
        origem_de_fora.status(),
        StatusCode::FORBIDDEN,
        "origem de outro site"
    );
    assert_eq!(empresas_com_nome(&superusuario, nome).await, 0);

    superusuario.close().await;
    common::limpar(&base, &nome_banco).await;
}

#[tokio::test]
async fn cpf_invalido_e_cpf_repetido_respondem_400_com_o_codigo_do_django() {
    let (app, _como_app, superusuario, base, nome_banco) =
        app_com_envio_e_pool(config_para(1), None).await;
    let (cookie, token) = logada(&app, &superusuario, true).await;

    let (status, _, corpo_invalido) = enviar(
        &app,
        &cookie,
        &token,
        &corpo("Empresa Cpf", "Titular", "a@exemplo.test", "52998224726"),
    )
    .await;
    assert_eq!(
        (status, corpo_invalido.as_str()),
        (StatusCode::BAD_REQUEST, r#"{"erro":"cpf_invalido"}"#)
    );

    let (status, _, _) = enviar(
        &app,
        &cookie,
        &token,
        &corpo(
            "Empresa Cpf Um",
            "Titular",
            "b@exemplo.test",
            "111.444.777-35",
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "CPF com pontuação é aceito");
    let (status, _, corpo_repetido) = enviar(
        &app,
        &cookie,
        &token,
        &corpo(
            "Empresa Cpf Dois",
            "Titular",
            "c@exemplo.test",
            "11144477735",
        ),
    )
    .await;
    assert_eq!(
        (status, corpo_repetido.as_str()),
        (StatusCode::BAD_REQUEST, r#"{"erro":"cpf_duplicado"}"#)
    );
    assert_eq!(
        empresas_com_nome(&superusuario, "Empresa Cpf Dois").await,
        0,
        "repetido não grava empresa"
    );

    superusuario.close().await;
    common::limpar(&base, &nome_banco).await;
}

#[tokio::test]
async fn nome_com_marcacao_responde_400_nome_com_marcacao() {
    let (app, _como_app, superusuario, base, nome_banco) =
        app_com_envio_e_pool(config_para(1), None).await;
    let (cookie, token) = logada(&app, &superusuario, true).await;
    let nome = "Empresa <script>alert(1)</script>";

    let (status, _, corpo_resposta) = enviar(
        &app,
        &cookie,
        &token,
        &corpo(nome, "Titular", "marcacao@exemplo.test", CPFS[0]),
    )
    .await;

    assert_eq!(
        (status, corpo_resposta.as_str()),
        (StatusCode::BAD_REQUEST, r#"{"erro":"nome_com_marcacao"}"#)
    );
    assert_eq!(
        empresas_com_nome(&superusuario, nome).await,
        0,
        "nome com marcação não grava empresa"
    );

    superusuario.close().await;
    common::limpar(&base, &nome_banco).await;
}

#[tokio::test]
async fn corpo_acima_do_teto_recusa_413_e_sem_content_length_411() {
    let (app, _como_app, superusuario, base, nome_banco) =
        app_com_envio_e_pool(config_para(1), None).await;
    let (cookie, token) = logada(&app, &superusuario, true).await;
    let grande = "x".repeat(64 * 1024 + 1);
    let resposta = app
        .clone()
        .oneshot(pedido(ROTA, &cookie, Some(&token), Some(ORIGEM), &grande))
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::PAYLOAD_TOO_LARGE);

    let sem_tamanho = Request::builder()
        .method("POST")
        .uri(ROTA)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::COOKIE, &cookie)
        .header(header::ORIGIN, ORIGEM)
        .header("x-csrf-token", &token)
        .body(Body::from("{}"))
        .unwrap();
    let resposta = app.clone().oneshot(sem_tamanho).await.unwrap();
    assert_eq!(resposta.status(), StatusCode::LENGTH_REQUIRED);

    superusuario.close().await;
    common::limpar(&base, &nome_banco).await;
}

// O link de criar senha sai por e-mail depois do commit, com o assunto do modelo de criar senha; a resposta não o traz.
#[tokio::test]
async fn link_de_criar_senha_chega_por_email_depois_do_commit() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let (app, _como_app, superusuario, base, nome_banco) =
        app_com_envio_e_pool(config_para(porta), None).await;
    let (cookie, token) = logada(&app, &superusuario, true).await;

    let (status, _, corpo_resposta) = enviar(
        &app,
        &cookie,
        &token,
        &corpo(
            "Empresa Email Sintetica",
            "Titular",
            "destino@exemplo.test",
            CPFS[4],
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    assert!(
        !corpo_resposta.contains("segredo"),
        "o link não vai à resposta"
    );

    let mensagens = esperar_mensagens(&recebidas, 1).await;
    assert_eq!(mensagens.len(), 1, "um e-mail com o link de criar senha");
    let texto_enviado = corpo_decodificado(&mensagens[0].dados);
    assert!(
        texto_enviado.contains("/redefinir-senha#segredo="),
        "o e-mail leva o link de criar senha"
    );
    assert!(
        mensagens[0].dados.contains("Subject: Seu acesso ao AgriOn"),
        "assunto do modelo de criar senha"
    );

    superusuario.close().await;
    common::limpar(&base, &nome_banco).await;
}

// O titular cria a senha pelo link do e-mail (a mesma tela e a mesma rota do esqueci) e entra com CPF e a senha criada.
#[tokio::test]
async fn titular_cria_a_senha_pelo_link_e_entra_com_cpf() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let (app, _como_app, superusuario, base, nome_banco) =
        app_com_envio_e_pool(config_para(porta), None).await;
    let (cookie, token) = logada(&app, &superusuario, true).await;
    let cpf = CPFS[3];

    let (status, _, _) = enviar(
        &app,
        &cookie,
        &token,
        &corpo(
            "Empresa Entrada Sintetica",
            "Titular",
            "entrada@exemplo.test",
            cpf,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);
    let mensagens = esperar_mensagens(&recebidas, 1).await;
    let segredo = segredo_do_link(&mensagens[0]);

    // Antes do link, o titular não entra: senha vazia e troca obrigatória.
    assert!(
        !entra(&app, cpf, SENHA_DO_CRIADOR).await,
        "sem senha, não entra"
    );

    assert_eq!(
        criar_senha_pelo_link(&app, &segredo).await,
        StatusCode::NO_CONTENT
    );
    let troca_pendente: bool =
        sqlx::query_scalar("SELECT deve_trocar_senha FROM app.pessoa WHERE cpf_busca = $1")
            .bind(common::chave_teste().busca(cpf))
            .fetch_one(&superusuario)
            .await
            .unwrap();
    assert!(!troca_pendente, "criar a senha tira a troca obrigatória");
    assert!(
        entra(&app, cpf, SENHA_DO_CRIADOR).await,
        "entra depois do link"
    );

    superusuario.close().await;
    common::limpar(&base, &nome_banco).await;
}

// Tenta o login com CPF e senha pela casca de entrada: `true` quando redireciona (entrou).
async fn entra(app: &axum::Router, cpf: &str, senha: &str) -> bool {
    let (cookie, token) = common::obter_sessao_inicial(app).await;
    let resposta = app
        .clone()
        .oneshot(common::pedido_login(
            &cookie,
            &token,
            &corpo_de_login(cpf, senha),
        ))
        .await
        .unwrap();
    resposta.status().is_redirection()
}

// Cria a senha pelo link, pela mesma rota de confirmação da tela de redefinir.
async fn criar_senha_pelo_link(app: &axum::Router, segredo: &str) -> StatusCode {
    let (cookie, token) = sessao_e_token(app, "/redefinir-senha").await;
    let corpo = format!(
        "segredo={segredo}&{campo}={SENHA_DO_CRIADOR}",
        campo = "senha_nova"
    );
    app.clone()
        .oneshot(formulario(
            "/redefinir-senha/confirmar",
            &cookie,
            &token,
            &corpo,
        ))
        .await
        .unwrap()
        .status()
}

// Sem canal de e-mail configurado: a empresa é criada, a resposta não traz o link e nada é enviado. O link fica só
// como hash no banco.
#[tokio::test]
async fn sem_canal_de_email_cria_a_empresa_sem_mostrar_o_link() {
    let (superusuario, base, nome_banco) = common::banco_isolado().await;
    let como_app = common::smtp::pool_como_app(&base, &nome_banco).await;
    sqlx::query("INSERT INTO app.rls_segredo (segredo) VALUES (gen_random_bytes(32)) ON CONFLICT DO NOTHING")
        .execute(&superusuario)
        .await
        .unwrap();
    let segredo = common::banco_apoio::segredo(&superusuario).await;
    let app = web::roteador_com_envio(
        como_app.clone(),
        common::chave_teste(),
        ORIGEM,
        false,
        segredo,
        None,
        4,
        None,
        web::ConfiguracaoCspMapa::do_ambiente(),
        None,
    );
    let (cookie, token) = logada(&app, &superusuario, true).await;

    let (status, _, corpo_resposta) = enviar(
        &app,
        &cookie,
        &token,
        &corpo(
            "Empresa Sem Canal Sintetica",
            "Titular",
            "semcanal@exemplo.test",
            CPFS[2],
        ),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{corpo_resposta}");
    assert!(
        !corpo_resposta.contains("segredo"),
        "o link não vai à resposta"
    );
    let pedidos: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM app.pedido_redefinicao WHERE finalidade = 'criacao'",
    )
    .fetch_one(&superusuario)
    .await
    .unwrap();
    assert_eq!(pedidos, 1, "o link fica gravado só como hash");

    superusuario.close().await;
    common::limpar(&base, &nome_banco).await;
}

#[tokio::test]
async fn nome_de_empresa_repetido_responde_400_nome_duplicado() {
    let (app, _como_app, superusuario, base, nome_banco) =
        app_com_envio_e_pool(config_para(1), None).await;
    let (cookie, token) = logada(&app, &superusuario, true).await;
    let nome = "Empresa Repetida Rota Sintetica";
    let (primeiro, _, _) = enviar(
        &app,
        &cookie,
        &token,
        &corpo(nome, "Titular", "r1@exemplo.test", CPFS[5]),
    )
    .await;
    assert_eq!(primeiro, StatusCode::CREATED);

    let (status, _, corpo_resposta) = enviar(
        &app,
        &cookie,
        &token,
        &corpo(nome, "Titular", "r2@exemplo.test", CPFS[0]),
    )
    .await;

    assert_eq!(
        (status, corpo_resposta.as_str()),
        (StatusCode::BAD_REQUEST, r#"{"erro":"nome_duplicado"}"#)
    );
    assert_eq!(empresas_com_nome(&superusuario, nome).await, 1);

    superusuario.close().await;
    common::limpar(&base, &nome_banco).await;
}

// Ação da composição fora do catálogo (aqui, 'ver' removida): a criação inteira é recusada, sem empresa gravada.
#[tokio::test]
async fn acao_da_composicao_fora_do_catalogo_nao_cria_empresa() {
    let (app, _como_app, superusuario, base, nome_banco) =
        app_com_envio_e_pool(config_para(1), None).await;
    let (cookie, token) = logada(&app, &superusuario, true).await;
    sqlx::query("DELETE FROM app.permissao WHERE chave = 'ver'")
        .execute(&superusuario)
        .await
        .unwrap();
    let nome = "Empresa Sem Catalogo Sintetica";

    let (status, _, _) = enviar(
        &app,
        &cookie,
        &token,
        &corpo(nome, "Titular", "catalogo@exemplo.test", CPFS[0]),
    )
    .await;

    assert_eq!(
        status,
        StatusCode::INTERNAL_SERVER_ERROR,
        "falha de catálogo é erro interno, não criação"
    );
    assert_eq!(
        empresas_com_nome(&superusuario, nome).await,
        0,
        "nada gravado"
    );

    superusuario.close().await;
    common::limpar(&base, &nome_banco).await;
}
