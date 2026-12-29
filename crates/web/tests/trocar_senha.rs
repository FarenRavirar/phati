//! Troca de senha pela própria pessoa e troca obrigatória (spec 021 F3; Django `senha.py:trocar_senha`,
//! `paginas_acesso.trocar_senha` e `paginas_autenticadas.exige_entrada`). Os pedidos usam o papel `app` (`SET ROLE app`),
//! como em produção. O SMTP é o servidor falso de `common::smtp`.

mod common;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{HeaderMap, Request, StatusCode, header};
use common::smtp::{config_para, corpo_decodificado, esperar_mensagens, servidor_smtp};
use sqlx::PgPool;
use sqlx::postgres::PgPoolOptions;
use std::time::Duration;
use tower::ServiceExt;
use web::ConfiguracaoCspMapa;
use web::envio::ConfigEmail;
use web::roteador_com_envio;

const ORIGEM: &str = "https://exemplo.test";
const SENHA_FORTE: &str = "senha-nova-muito-segura-2026";
const SENHA_ATUAL_ERRADA: &str = "senha-que-nao-confere";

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

/// Banco isolado com a pessoa 7 (CPF sintético, senha `senha-correta`), e o roteador de produção sobre o papel app.
async fn app_com(envio: Option<ConfigEmail>) -> (Router, PgPool, String, String) {
    let (superusuario, base, nome) = common::banco_isolado().await;
    sqlx::query(
        "UPDATE app.pessoa SET nome = 'Maria Teste', email = 'maria@exemplo.test' WHERE id = 7",
    )
    .execute(&superusuario)
    .await
    .unwrap();
    sqlx::query("INSERT INTO app.rls_segredo (segredo) VALUES (gen_random_bytes(32)) ON CONFLICT DO NOTHING")
        .execute(&superusuario)
        .await
        .unwrap();
    let como_app = pool_como_app(&base, &nome).await;
    let segredo = common::banco_apoio::segredo(&superusuario).await;
    let roteador = roteador_com_envio(
        como_app,
        common::chave_teste(),
        ORIGEM,
        false,
        segredo,
        None,
        4,
        None,
        ConfiguracaoCspMapa::do_ambiente(),
        envio,
    );
    (roteador, superusuario, base, nome)
}

/// Resposta lida em partes: o teste confere status, cabeçalhos e corpo sem reler o corpo.
struct Lida {
    status: StatusCode,
    cabecalhos: HeaderMap,
    corpo: String,
}

impl Lida {
    fn location(&self) -> &str {
        self.cabecalhos
            .get(header::LOCATION)
            .and_then(|valor| valor.to_str().ok())
            .unwrap_or("")
    }

    fn cache(&self) -> &str {
        self.cabecalhos
            .get(header::CACHE_CONTROL)
            .and_then(|valor| valor.to_str().ok())
            .unwrap_or("")
    }
}

async fn ler(resposta: axum::response::Response) -> Lida {
    let status = resposta.status();
    let cabecalhos = resposta.headers().clone();
    let bytes = to_bytes(resposta.into_body(), 64 * 1024).await.unwrap();
    Lida {
        status,
        cabecalhos,
        corpo: String::from_utf8_lossy(&bytes).into_owned(),
    }
}

async fn pedir(app: &Router, metodo: &str, uri: &str, cookie: Option<&str>, json: bool) -> Lida {
    let mut pedido = Request::builder().method(metodo).uri(uri);
    if let Some(cookie) = cookie {
        pedido = pedido.header(header::COOKIE, cookie);
    }
    if json {
        pedido = pedido.header(header::ACCEPT, "application/json");
    }
    ler(app
        .clone()
        .oneshot(pedido.body(Body::empty()).unwrap())
        .await
        .unwrap())
    .await
}

/// POST de formulário com a origem certa e, quando dado, o token CSRF.
fn formulario(uri: &str, cookie: Option<&str>, token: Option<&str>, corpo: &str) -> Request<Body> {
    let mut pedido = Request::builder()
        .method("POST")
        .uri(uri)
        .header(header::ORIGIN, ORIGEM)
        .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
        .header(header::CONTENT_LENGTH, corpo.len().to_string());
    if let Some(cookie) = cookie {
        pedido = pedido.header(header::COOKIE, cookie);
    }
    if let Some(token) = token {
        pedido = pedido.header("x-csrf-token", token);
    }
    pedido.body(Body::from(corpo.to_owned())).unwrap()
}

/// Token CSRF da sessão (GET de `/trocar-senha` com JSON).
async fn token_da_troca(app: &Router, cookie: &str) -> String {
    let lida = pedir(app, "GET", "/trocar-senha", Some(cookie), true).await;
    assert_eq!(
        lida.status,
        StatusCode::OK,
        "token da troca: {}",
        lida.corpo
    );
    common::token_do_json(&lida.corpo)
}

/// POST de troca com a senha atual, a nova e a repetição; `proximo` já vem codificado.
async fn trocar(
    app: &Router,
    cookie: &str,
    token: &str,
    atual: &str,
    nova: &str,
    repeticao: &str,
    json: bool,
) -> Lida {
    let corpo = format!("senha_atual={atual}&senha_nova={nova}&repeticao={repeticao}&proximo=");
    let mut pedido = formulario("/trocar-senha", Some(cookie), Some(token), &corpo);
    if json {
        pedido
            .headers_mut()
            .insert(header::ACCEPT, "application/json".parse().unwrap());
    }
    ler(app.clone().oneshot(pedido).await.unwrap()).await
}

/// Login pela casca (token e sessão de `GET /entrar` com JSON) com a senha dada.
async fn entrar(app: &Router, senha: &str) -> Lida {
    let (cookie, token, _) = common::abrir_entrar(app).await;
    let corpo = common::corpo_login(senha, "");
    ler(app
        .clone()
        .oneshot(common::pedido_login(&cookie, &token, &corpo))
        .await
        .unwrap())
    .await
}

/// Pessoa 7 com senha temporária; `prazo` é quanto ela vale a partir de agora (negativo: já venceu; `None`: sem prazo).
async fn marcar_troca(superusuario: &PgPool, prazo: Option<time::Duration>) {
    let ate = prazo.map(|dif| time::OffsetDateTime::now_utc() + dif);
    sqlx::query(
        "UPDATE app.pessoa SET deve_trocar_senha = true, senha_temporaria_ate = $1 WHERE id = 7",
    )
    .bind(ate)
    .execute(superusuario)
    .await
    .unwrap();
}

async fn coluna<T>(superusuario: &PgPool, sql: &'static str) -> T
where
    T: for<'r> sqlx::Decode<'r, sqlx::Postgres> + sqlx::Type<sqlx::Postgres> + Send + Unpin,
{
    sqlx::query_scalar(sql)
        .fetch_one(superusuario)
        .await
        .unwrap()
}

#[tokio::test]
async fn temporaria_entra_so_para_a_troca_e_a_troca_derruba_as_sessoes() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let (app, su, base, nome) = app_com(Some(config_para(porta))).await;
    marcar_troca(&su, Some(time::Duration::days(1))).await;
    let outra = common::sessao_para(&su, 7).await;

    let login = entrar(&app, common::SENHA_SINTETICA).await;
    assert_eq!(
        login.status,
        StatusCode::SEE_OTHER,
        "login: {}",
        login.corpo
    );
    assert_eq!(login.location(), "/trocar-senha?proximo=/painel");
    let sessao = common::cookie_da(&login.cabecalhos);

    // Qualquer página fora da troca leva à troca; o JSON recebe 403 (ver o teste de bloqueio).
    let painel = pedir(&app, "GET", "/painel", Some(&sessao), false).await;
    assert_eq!(painel.status, StatusCode::SEE_OTHER);
    assert!(painel.location().starts_with("/trocar-senha?proximo="));

    let token = token_da_troca(&app, &sessao).await;
    let troca = trocar(
        &app,
        &sessao,
        &token,
        common::SENHA_SINTETICA,
        SENHA_FORTE,
        SENHA_FORTE,
        false,
    )
    .await;
    assert_eq!(
        troca.status,
        StatusCode::SEE_OTHER,
        "troca: {}",
        troca.corpo
    );
    assert_eq!(troca.location(), "/entrar?trocada=1");

    assert_ne!(
        common::status_painel(&app, &sessao).await,
        StatusCode::OK,
        "sessão atual cai"
    );
    assert_ne!(
        common::status_painel(&app, &outra).await,
        StatusCode::OK,
        "outra sessão aberta cai"
    );

    let nova = entrar(&app, SENHA_FORTE).await;
    assert_eq!(nova.status, StatusCode::SEE_OTHER);
    assert_eq!(nova.location(), "/painel", "com a senha nova, sem troca");

    let deve: bool = coluna(&su, "SELECT deve_trocar_senha FROM app.pessoa WHERE id = 7").await;
    assert!(!deve);
    let temporaria_nula: bool = coluna(
        &su,
        "SELECT senha_temporaria_ate IS NULL FROM app.pessoa WHERE id = 7",
    )
    .await;
    assert!(temporaria_nula);
    let aviso = esperar_mensagens(&recebidas, 1).await;
    assert_eq!(aviso.len(), 1, "um aviso de troca");
    assert!(corpo_decodificado(&aviso[0].dados).contains("A senha da sua conta foi alterada"));
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn temporaria_vencida_ou_sem_prazo_recusa_sem_contar_falha() {
    for prazo in [Some(time::Duration::minutes(-1)), None] {
        let (app, su, base, nome) = app_com(None).await;
        marcar_troca(&su, prazo).await;
        let login = entrar(&app, common::SENHA_SINTETICA).await;
        assert_eq!(login.status, StatusCode::UNAUTHORIZED, "prazo {prazo:?}");
        let falhas: i32 = coluna(&su, "SELECT falhas_login FROM app.pessoa WHERE id = 7").await;
        assert_eq!(falhas, 0, "prazo {prazo:?} não conta falha");
        common::limpar(&base, &nome).await;
    }
}

#[tokio::test]
async fn com_a_flag_as_telas_e_as_escritas_negam_e_a_troca_segue() {
    let (app, su, base, nome) = app_com(None).await;
    let cookie = common::sessao_para(&su, 7).await;
    sqlx::query("UPDATE app.pessoa SET deve_trocar_senha = true WHERE id = 7")
        .execute(&su)
        .await
        .unwrap();

    let painel = pedir(&app, "GET", "/painel", Some(&cookie), false).await;
    assert_eq!(painel.status, StatusCode::SEE_OTHER);
    assert_eq!(painel.location(), "/trocar-senha?proximo=/painel");
    assert!(
        painel.cabecalhos.contains_key("content-security-policy"),
        "o redirecionamento da troca sai com a política CSP"
    );

    for uri in ["/fazendas", "/convites"] {
        let lida = pedir(&app, "GET", uri, Some(&cookie), true).await;
        assert_eq!(lida.status, StatusCode::FORBIDDEN, "{uri} em JSON");
        assert_eq!(lida.corpo, r#"{"detalhe":"troca_de_senha_obrigatoria"}"#);
    }
    let escrita = formulario("/convites", Some(&cookie), None, "");
    let escrita = ler(app.clone().oneshot(escrita).await.unwrap()).await;
    assert_eq!(
        escrita.status,
        StatusCode::FORBIDDEN,
        "escrita fora da troca"
    );
    assert_eq!(escrita.corpo, r#"{"detalhe":"troca_de_senha_obrigatoria"}"#);
    assert!(
        escrita.cabecalhos.contains_key("content-security-policy"),
        "a recusa da escrita sai com a política CSP"
    );

    // O que a troca precisa segue aberto: a própria troca, o login e a saúde.
    assert_eq!(
        pedir(&app, "GET", "/trocar-senha", Some(&cookie), true)
            .await
            .status,
        StatusCode::OK
    );
    assert_eq!(
        pedir(&app, "GET", "/entrar", Some(&cookie), true)
            .await
            .status,
        StatusCode::OK
    );
    assert_eq!(
        pedir(&app, "GET", "/saude", None, false).await.status,
        StatusCode::OK
    );
    common::limpar(&base, &nome).await;
}

/// GET em JSON diz à tela se a troca é obrigatória: `temporaria` true com a flag, false sem ela, e sem sessão não entrega token.
#[tokio::test]
async fn get_json_informa_se_a_troca_e_temporaria() {
    let (app, su, base, nome) = app_com(None).await;
    let cookie = common::sessao_para(&su, 7).await;

    let voluntaria = pedir(&app, "GET", "/trocar-senha", Some(&cookie), true).await;
    assert_eq!(voluntaria.status, StatusCode::OK);
    let corpo: serde_json::Value = serde_json::from_str(&voluntaria.corpo).unwrap();
    assert_eq!(corpo["temporaria"], serde_json::Value::Bool(false));
    assert!(corpo["csrf_token"].as_str().is_some_and(|t| !t.is_empty()));

    sqlx::query("UPDATE app.pessoa SET deve_trocar_senha = true WHERE id = 7")
        .execute(&su)
        .await
        .unwrap();
    let obrigatoria = pedir(&app, "GET", "/trocar-senha", Some(&cookie), true).await;
    assert_eq!(obrigatoria.status, StatusCode::OK);
    let corpo: serde_json::Value = serde_json::from_str(&obrigatoria.corpo).unwrap();
    assert_eq!(corpo["temporaria"], serde_json::Value::Bool(true));

    let sem_sessao = pedir(&app, "GET", "/trocar-senha", None, true).await;
    assert!(
        sem_sessao.status.is_redirection(),
        "sem sessão não entrega o JSON"
    );
    assert!(!sem_sessao.corpo.contains("csrf_token"));
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn sem_a_flag_nada_muda() {
    let (app, su, base, nome) = app_com(None).await;
    let cookie = common::sessao_para(&su, 7).await;
    assert_eq!(
        pedir(&app, "GET", "/painel", Some(&cookie), false)
            .await
            .status,
        StatusCode::OK
    );
    assert_ne!(
        pedir(&app, "GET", "/fazendas", Some(&cookie), true)
            .await
            .status,
        StatusCode::FORBIDDEN,
        "sem a flag, o JSON não é barrado pela troca"
    );
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn sem_sessao_a_troca_responde_como_o_painel_e_o_post_da_401() {
    let (app, _su, base, nome) = app_com(None).await;
    let pagina = pedir(&app, "GET", "/trocar-senha", None, false).await;
    assert_eq!(pagina.status, StatusCode::SEE_OTHER);
    assert!(
        pagina
            .location()
            .starts_with("/entrar?aviso=sessao_expirada"),
        "{}",
        pagina.location()
    );
    let json = pedir(&app, "GET", "/trocar-senha", None, true).await;
    assert_eq!(
        json.status,
        StatusCode::SEE_OTHER,
        "JSON sem sessão recebe o redirect do painel"
    );

    // Token CSRF de uma sessão sem pessoa: o POST passa pelo CSRF e cai na checagem de sessão.
    let (cookie, token, _) = common::abrir_entrar(&app).await;
    let lida = trocar(
        &app,
        &cookie,
        &token,
        common::SENHA_SINTETICA,
        SENHA_FORTE,
        SENHA_FORTE,
        true,
    )
    .await;
    assert_eq!(lida.status, StatusCode::UNAUTHORIZED);
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn post_sem_token_csrf_e_recusado() {
    let (app, su, base, nome) = app_com(None).await;
    let cookie = common::sessao_para(&su, 7).await;
    let lida = ler(app
        .clone()
        .oneshot(formulario(
            "/trocar-senha",
            Some(&cookie),
            None,
            "senha_atual=x&senha_nova=y&repeticao=y",
        ))
        .await
        .unwrap())
    .await;
    assert_eq!(lida.status, StatusCode::FORBIDDEN);
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn senha_atual_errada_conta_e_a_quinta_bloqueia_com_auditoria() {
    let (app, su, base, nome) = app_com(None).await;
    let cookie = common::sessao_para(&su, 7).await;
    let token = token_da_troca(&app, &cookie).await;
    let hash_antes: String = coluna(&su, "SELECT senha_hash FROM app.pessoa WHERE id = 7").await;

    for tentativa in 1..=4 {
        let lida = trocar(
            &app,
            &cookie,
            &token,
            SENHA_ATUAL_ERRADA,
            SENHA_FORTE,
            SENHA_FORTE,
            true,
        )
        .await;
        assert_eq!(lida.status, StatusCode::BAD_REQUEST);
        assert_eq!(lida.corpo, r#"{"erro":"senha_atual_incorreta"}"#);
        let falhas: i32 = coluna(&su, "SELECT falhas_login FROM app.pessoa WHERE id = 7").await;
        assert_eq!(falhas, tentativa, "tentativa {tentativa} conta");
    }
    let quinta = trocar(
        &app,
        &cookie,
        &token,
        SENHA_ATUAL_ERRADA,
        SENHA_FORTE,
        SENHA_FORTE,
        true,
    )
    .await;
    assert_eq!(quinta.corpo, r#"{"erro":"senha_atual_incorreta"}"#);
    let bloqueada: bool = coluna(
        &su,
        "SELECT bloqueado_ate IS NOT NULL FROM app.pessoa WHERE id = 7",
    )
    .await;
    assert!(bloqueada, "a quinta falha bloqueia a conta");
    let auditoria: i64 = coluna(
        &su,
        "SELECT COUNT(*) FROM app.evento_auditoria WHERE pessoa_id IS NULL AND alvo_tipo = 'Pessoa' AND alvo_id = 7 AND acao = 'conta_bloqueada'",
    )
    .await;
    assert_eq!(auditoria, 1, "conta_bloqueada gravada na mesma transação");

    // Bloqueada não troca, mesmo com a senha certa, e não conta mais nada.
    let certa = trocar(
        &app,
        &cookie,
        &token,
        common::SENHA_SINTETICA,
        SENHA_FORTE,
        SENHA_FORTE,
        true,
    )
    .await;
    assert_eq!(certa.status, StatusCode::BAD_REQUEST);
    assert_eq!(certa.corpo, r#"{"erro":"senha_atual_incorreta"}"#);
    let hash_depois: String = coluna(&su, "SELECT senha_hash FROM app.pessoa WHERE id = 7").await;
    assert_eq!(hash_antes, hash_depois, "a senha não mudou");
    let falhas: i32 = coluna(&su, "SELECT falhas_login FROM app.pessoa WHERE id = 7").await;
    assert_eq!(falhas, 5, "bloqueada não conta de novo");
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn cada_codigo_de_senha_recusa_sem_contar_e_sem_trocar() {
    let (app, su, base, nome) = app_com(None).await;
    let cookie = common::sessao_para(&su, 7).await;
    let token = token_da_troca(&app, &cookie).await;
    let casos = [
        ("senha_curta", "a".repeat(14), "a".repeat(14)),
        ("senha_longa", "a".repeat(129), "a".repeat(129)),
        (
            "senha_comum",
            "1q2w3e4r5t6y7u8i9o0p".to_owned(),
            "1q2w3e4r5t6y7u8i9o0p".to_owned(),
        ),
        (
            "senha_contexto",
            "minha-agrion-senha-2026".to_owned(),
            "minha-agrion-senha-2026".to_owned(),
        ),
        (
            "senha_contexto",
            "minha-52998224725-senha-forte".to_owned(),
            "minha-52998224725-senha-forte".to_owned(),
        ),
        (
            "senha_contexto",
            "minha-529.982.247-25-senha".to_owned(),
            "minha-529.982.247-25-senha".to_owned(),
        ),
    ];
    for (codigo, nova, repeticao) in casos {
        let lida = trocar(
            &app,
            &cookie,
            &token,
            common::SENHA_SINTETICA,
            &nova,
            &repeticao,
            true,
        )
        .await;
        assert_eq!(lida.status, StatusCode::BAD_REQUEST, "{codigo}");
        assert_eq!(lida.corpo, format!(r#"{{"erro":"{codigo}"}}"#));
    }
    let falhas: i32 = coluna(&su, "SELECT falhas_login FROM app.pessoa WHERE id = 7").await;
    assert_eq!(falhas, 0, "nenhum código de senha conta falha");
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn repeticao_diferente_e_teto_de_bytes_recusam_sem_contar() {
    let (app, su, base, nome) = app_com(None).await;
    let cookie = common::sessao_para(&su, 7).await;
    let token = token_da_troca(&app, &cookie).await;
    let diferentes = trocar(
        &app,
        &cookie,
        &token,
        common::SENHA_SINTETICA,
        SENHA_FORTE,
        "outra-senha-forte-2026",
        true,
    )
    .await;
    assert_eq!(diferentes.corpo, r#"{"erro":"senhas_diferentes"}"#);
    // Atual acima do teto de bytes: 400 sem corpo, antes de qualquer conferência.
    let longa_demais = "a".repeat(300);
    let grande = trocar(
        &app,
        &cookie,
        &token,
        &longa_demais,
        SENHA_FORTE,
        SENHA_FORTE,
        true,
    )
    .await;
    assert_eq!(grande.status, StatusCode::BAD_REQUEST);
    let falhas: i32 = coluna(&su, "SELECT falhas_login FROM app.pessoa WHERE id = 7").await;
    assert_eq!(falhas, 0, "repetição e teto de bytes não contam falha");
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn troca_voluntaria_com_senha_certa_entra_com_a_nova_e_derruba_a_sessao() {
    let (app, su, base, nome) = app_com(None).await;
    let cookie = common::sessao_para(&su, 7).await;
    let token = token_da_troca(&app, &cookie).await;
    let lida = trocar(
        &app,
        &cookie,
        &token,
        common::SENHA_SINTETICA,
        SENHA_FORTE,
        SENHA_FORTE,
        true,
    )
    .await;
    assert_eq!(lida.status, StatusCode::NO_CONTENT, "{}", lida.corpo);
    assert_ne!(common::status_painel(&app, &cookie).await, StatusCode::OK);
    assert_eq!(entrar(&app, SENHA_FORTE).await.location(), "/painel");
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn respostas_da_troca_sao_no_store() {
    let (app, su, base, nome) = app_com(None).await;
    let cookie = common::sessao_para(&su, 7).await;
    let json = pedir(&app, "GET", "/trocar-senha", Some(&cookie), true).await;
    assert_eq!(json.cache(), "no-store");
    let sem_sessao = pedir(&app, "GET", "/trocar-senha", None, false).await;
    assert_eq!(sem_sessao.cache(), "no-store");
    common::limpar(&base, &nome).await;
}

// Log: nenhum valor de senha ou de CPF sai no log das rotas de login e de troca (molde de `log_real.rs`).
#[tokio::test]
async fn log_da_troca_nao_leva_senha_nem_cpf() {
    let coletor = common::Coletor::novo();
    web::log_global::instalar_log_com_saida("info", coletor.clone()).unwrap();
    let (app, su, base, nome) = app_com(None).await;
    let _ = entrar(&app, "senha-errada-sintetica").await;
    let cookie = common::sessao_para(&su, 7).await;
    let token = token_da_troca(&app, &cookie).await;
    let _ = trocar(
        &app,
        &cookie,
        &token,
        SENHA_ATUAL_ERRADA,
        "senha-curta",
        "outra",
        true,
    )
    .await;
    let _ = trocar(
        &app,
        &cookie,
        &token,
        common::SENHA_SINTETICA,
        "minha-52998224725-senha-forte",
        "minha-52998224725-senha-forte",
        true,
    )
    .await;
    let log = coletor.texto();
    assert!(log.contains("tentativa de login"), "o log capturou o login");
    for segredo in [
        common::SENHA_SINTETICA,
        SENHA_ATUAL_ERRADA,
        SENHA_FORTE,
        "senha-errada-sintetica",
        "minha-52998224725-senha-forte",
        common::CPF_SINTETICO,
    ] {
        assert!(!log.contains(segredo), "valor sensível vazou no log");
    }
    common::limpar(&base, &nome).await;
}

/// GET das páginas públicas de redefinição com a sessão de troca pendente: as duas abrem, e a de redefinir dá o token.
async fn abrir_paginas_publicas(app: &Router, sessao: &str) -> String {
    let esqueci = pedir(app, "GET", "/esqueci-senha", Some(sessao), true).await;
    assert_eq!(
        esqueci.status,
        StatusCode::OK,
        "esqueci aberto: {}",
        esqueci.corpo
    );
    let redefinir = pedir(app, "GET", "/redefinir-senha", Some(sessao), true).await;
    assert_eq!(
        redefinir.status,
        StatusCode::OK,
        "redefinir aberto: {}",
        redefinir.corpo
    );
    common::token_do_json(&redefinir.corpo)
}

/// Confirmação com link inválido: chega ao handler (recusa do link) e não é barrada pela troca pendente.
async fn confirmar_link_invalido(app: &Router, sessao: &str, token: &str) -> Lida {
    ler(app
        .clone()
        .oneshot(formulario(
            "/redefinir-senha/confirmar",
            Some(sessao),
            Some(token),
            "segredo=00&senha_nova=senha-nova-muito-segura-2026",
        ))
        .await
        .unwrap())
    .await
}

/// POST da rota de Administrador com a sessão de troca pendente: a barreira responde antes da checagem da rota.
async fn pedido_de_administrador(app: &Router, sessao: &str) -> Lida {
    ler(app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/empresa/1/pessoas/7/redefinir-senha")
                .header(header::ORIGIN, ORIGEM)
                .header(header::COOKIE, sessao)
                .header(header::CONTENT_LENGTH, "0")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap())
    .await
}

// Spec 021 T3.2: as rotas públicas de redefinição seguem abertas a quem tem senha temporária (Django
// `exige_entrada` só redireciona as páginas autenticadas, `paginas_autenticadas.py:70-95`). A rota de Administrador
// continua barrada para a sessão com troca pendente.
#[tokio::test]
async fn caminhos_publicos_de_redefinicao_seguem_abertos_com_senha_temporaria() {
    let (porta, _recebidas) = servidor_smtp(Duration::ZERO);
    let (app, su, base, nome) = app_com(Some(config_para(porta))).await;
    marcar_troca(&su, Some(time::Duration::days(1))).await;
    let login = entrar(&app, common::SENHA_SINTETICA).await;
    let sessao = common::cookie_da(&login.cabecalhos);

    let token = abrir_paginas_publicas(&app, &sessao).await;
    let confirmacao = confirmar_link_invalido(&app, &sessao, &token).await;
    assert_ne!(
        confirmacao.status,
        StatusCode::FORBIDDEN,
        "confirmar não é barrado"
    );
    assert!(
        !confirmacao.location().starts_with("/trocar-senha"),
        "confirmar não vai à troca"
    );

    let admin = pedido_de_administrador(&app, &sessao).await;
    assert_eq!(
        admin.status,
        StatusCode::FORBIDDEN,
        "rota de Administrador barrada na troca"
    );
    common::limpar(&base, &nome).await;
}
