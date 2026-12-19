mod common;

use axum::{
    Router,
    body::to_bytes,
    http::{Request, StatusCode, header},
};
use std::sync::Arc;
use time::{Duration, OffsetDateTime};
use tower::ServiceExt;
use tower_sessions::{Expiry, Session};
use tower_sessions_sqlx_store::PostgresStore;
use web::roteador;

async fn app() -> (Router, sqlx::PgPool, String, String) {
    let (pool, base, nome) = common::banco_isolado().await;
    let app = roteador(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        true,
    );
    (app, pool, base, nome)
}

#[tokio::test]
async fn pagina_protegida_sem_sessao_redireciona_e_resposta_tem_cabecalhos() {
    let (app, pool, base, nome) = app().await;
    let resposta = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/painel?aba=mapa")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::SEE_OTHER);
    assert_eq!(
        resposta.headers()[header::LOCATION],
        "/entrar?aviso=sessao_expirada&proximo=/painel?aba=mapa"
    );
    assert_eq!(resposta.headers()["x-frame-options"], "DENY");
    assert_eq!(resposta.headers()["referrer-policy"], "same-origin");
    assert_eq!(resposta.headers()["x-content-type-options"], "nosniff");
    assert!(
        resposta.headers()["content-security-policy"]
            .to_str()
            .unwrap()
            .contains("nonce-")
    );
    let expirou = app
        .oneshot(
            Request::builder()
                .uri("/entrar?aviso=sessao_expirada&proximo=/painel?aba=mapa")
                .header("x-forwarded-proto", "https")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let hsts = expirou.headers()["strict-transport-security"]
        .to_str()
        .unwrap();
    assert!(
        hsts.contains("max-age=2592000"),
        "HSTS deveria ter 30 dias: {hsts}"
    );
    let corpo = to_bytes(expirou.into_body(), 128 * 1024).await.unwrap();
    assert!(
        std::str::from_utf8(&corpo)
            .unwrap()
            .contains("Sua sessão expirou.")
    );
    let texto = std::str::from_utf8(&corpo).unwrap();
    assert!(texto.contains("<style nonce=\""));
    assert!(texto.contains("name=destino value=\"/painel?aba=mapa\""));
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn mutacao_sem_origin_e_com_origin_de_outra_origem_e_negada() {
    let (app, pool, base, nome) = app().await;
    let (cookie, token) = common::obter_sessao_inicial(&app).await;
    for origem in [None, Some("https://atacante.test")] {
        let resposta = app
            .clone()
            .oneshot(common::pedido_sair(&cookie, Some(&token), origem))
            .await
            .unwrap();
        assert_eq!(
            resposta.status(),
            StatusCode::FORBIDDEN,
            "origem {origem:?}"
        );
    }
    let controle = app
        .clone()
        .oneshot(common::pedido_sair(
            &cookie,
            Some(&token),
            Some("https://exemplo.test"),
        ))
        .await
        .unwrap();
    assert_eq!(controle.status(), StatusCode::SEE_OTHER);
    assert_eq!(controle.headers()[header::LOCATION], "/entrar");
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn limite_e_redirecionamento_recusam_entrada_hostil() {
    let (app, pool, base, nome) = app().await;
    let sem_tamanho = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/entrar")
                .header(header::ORIGIN, "https://exemplo.test")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(sem_tamanho.status(), StatusCode::LENGTH_REQUIRED);

    let gigante = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/entrar")
                .header(header::ORIGIN, "https://exemplo.test")
                .header(header::CONTENT_LENGTH, "65537")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(gigante.status(), StatusCode::PAYLOAD_TOO_LARGE);

    let resposta = app
        .oneshot(
            Request::builder()
                .uri("/entrar")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let corpo = to_bytes(resposta.into_body(), 128 * 1024).await.unwrap();
    let texto = String::from_utf8(corpo.to_vec()).unwrap();
    assert!(texto.contains("name=csrf_token"));
    assert!(!texto.contains("javascript:"));
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn login_cria_sessao_postgres_rotaciona_id_e_sair_exige_csrf() {
    let (app, pool, base, nome) = app().await;
    let (cookie_antigo, token) = common::obter_sessao_inicial(&app).await;
    let login = enviar_login(&app, &cookie_antigo, &token).await;
    assert_eq!(login.status(), StatusCode::SEE_OTHER);
    assert_eq!(login.headers()[header::LOCATION], "/painel");
    let cookie_novo = common::cookie_da(login.headers());
    assert_ne!(cookie_novo, cookie_antigo);
    let atributos = login.headers()[header::SET_COOKIE].to_str().unwrap();
    assert!(atributos.contains("HttpOnly"));
    assert!(atributos.contains("Secure"));
    assert!(atributos.contains("SameSite=Lax"));

    assert_eq!(
        common::status_painel(&app, &cookie_novo).await,
        StatusCode::OK
    );

    let sair = common::enviar_sair(&app, &cookie_novo, Some(token.as_str())).await;
    assert_eq!(sair.status(), StatusCode::SEE_OTHER);

    assert_eq!(
        common::status_painel(&app, &cookie_novo).await,
        StatusCode::SEE_OTHER
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn destino_com_caractere_de_controle_cai_no_painel() {
    let (app, pool, base, nome) = app().await;
    let destinos_corpo = [
        "%2F%09%2Fatacante.test",
        "/%09/atacante.test",
        "%2F%0A%2Fatacante.test",
        "%2F%0D%2Fatacante.test",
    ];
    for destino_corpo in destinos_corpo {
        let (cookie, token) = common::obter_sessao_inicial(&app).await;
        let resposta = common::enviar_login(&app, &cookie, &token, destino_corpo).await;
        assert_eq!(resposta.status(), StatusCode::SEE_OTHER, "{destino_corpo}");
        let local = resposta.headers()[header::LOCATION].to_str().unwrap();
        assert_eq!(local, "/painel", "{destino_corpo}");
        assert!(!local.contains("atacante.test"), "{destino_corpo}");
    }
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn sessao_postgres_expira_depois_de_31_minutos_de_inatividade() {
    let (app, pool, base, nome) = app().await;
    let (cookie_antigo, token) = common::obter_sessao_inicial(&app).await;
    let login = enviar_login(&app, &cookie_antigo, &token).await;
    assert_eq!(login.status(), StatusCode::SEE_OTHER);
    let cookie = common::cookie_da(login.headers());
    let id = cookie.strip_prefix("phati_sessao=").unwrap().to_owned();
    let expiry: OffsetDateTime =
        sqlx::query_scalar("SELECT expiry_date FROM tower_sessions.session WHERE id = $1")
            .bind(&id)
            .fetch_one(&pool)
            .await
            .unwrap();
    let restante = expiry - OffsetDateTime::now_utc();
    assert!(
        restante > Duration::minutes(30) - Duration::seconds(10)
            && restante < Duration::minutes(30) + Duration::seconds(10),
        "expiry_date deveria ficar a ~30 min da criação, ficou {restante}"
    );
    sqlx::query(
        "UPDATE tower_sessions.session SET expiry_date = now() - interval '1 minute' WHERE id = $1",
    )
    .bind(&id)
    .execute(&pool)
    .await
    .unwrap();
    let expiracao: bool = sqlx::query_scalar(
        "SELECT expiry_date <= now() - interval '1 minute' FROM tower_sessions.session WHERE id = $1",
    )
    .bind(&id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(
        expiracao,
        "a sessão ficou 31 min ociosa no store PostgreSQL"
    );

    assert_eq!(
        common::status_painel(&app, &cookie).await,
        StatusCode::SEE_OTHER
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn uso_em_requisicao_de_leitura_renova_inatividade_no_postgres() {
    let (app, pool, base, nome) = app().await;
    let (cookie_antigo, token) = common::obter_sessao_inicial(&app).await;
    let login = enviar_login(&app, &cookie_antigo, &token).await;
    assert_eq!(login.status(), StatusCode::SEE_OTHER);
    let cookie = common::cookie_da(login.headers());
    let id = cookie.strip_prefix("phati_sessao=").unwrap().to_owned();
    sqlx::query(
        "UPDATE tower_sessions.session SET expiry_date = now() + interval '5 minutes' WHERE id = $1",
    )
    .bind(&id)
    .execute(&pool)
    .await
    .unwrap();
    let recuado: OffsetDateTime =
        sqlx::query_scalar("SELECT expiry_date FROM tower_sessions.session WHERE id = $1")
            .bind(&id)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(recuado < OffsetDateTime::now_utc() + Duration::minutes(10));

    assert_eq!(common::status_painel(&app, &cookie).await, StatusCode::OK);
    let renovado: OffsetDateTime =
        sqlx::query_scalar("SELECT expiry_date FROM tower_sessions.session WHERE id = $1")
            .bind(&id)
            .fetch_one(&pool)
            .await
            .unwrap();
    let restante = renovado - OffsetDateTime::now_utc();
    assert!(
        restante > Duration::minutes(30) - Duration::seconds(10)
            && restante < Duration::minutes(30) + Duration::seconds(10),
        "GET /painel de leitura não renovou expiry_date: {restante}"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn entrar_so_navega_no_sucesso_e_mostra_erro_sem_redirecionar() {
    let (app, pool, base, nome) = app().await;
    let (cookie, token, html) = common::abrir_entrar(&app).await;
    assert!(html.contains("id=\"erro-login\"") && html.contains("role=\"alert\""));
    assert!(html.contains("if(resposta.ok)") || html.contains("if (resposta.ok)"));
    assert!(html.contains("textContent"));
    assert!(!html.contains("innerHTML"));
    assert!(html.contains("name=destino value=\""));

    let corpo_post = "cpf=52998224725&senha=errada&destino=%2Fpainel";
    let resposta = app
        .clone()
        .oneshot(common::pedido_login(&cookie, &token, corpo_post))
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::UNAUTHORIZED);
    assert!(resposta.headers().get(header::LOCATION).is_none());
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn login_com_linha_bloqueada_responde_503_no_handler() {
    let (app, pool, base, nome) = app().await;
    let (cookie, token, html) = common::abrir_entrar(&app).await;
    assert!(html.contains("Serviço indisponível. Tente novamente."));
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SELECT id FROM app.pessoa WHERE id = 7 FOR UPDATE")
        .execute(&mut *tx)
        .await
        .unwrap();
    let corpo = "cpf=52998224725&senha=senha-correta&destino=%2Fpainel";
    let futuro = app
        .clone()
        .oneshot(common::pedido_login(&cookie, &token, corpo));
    let resposta = tokio::time::timeout(std::time::Duration::from_secs(8), futuro)
        .await
        .expect("handler esperou além do lock_timeout")
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert!(resposta.headers().get(header::LOCATION).is_none());
    tx.rollback().await.unwrap();
    common::limpar(&base, &nome).await;
    pool.close().await;
}

fn aceitar_json(mut pedido: Request<axum::body::Body>) -> Request<axum::body::Body> {
    pedido.headers_mut().insert(
        header::ACCEPT,
        header::HeaderValue::from_static("application/json"),
    );
    pedido
}

async fn corpo_json(resposta: axum::response::Response) -> serde_json::Value {
    let corpo = to_bytes(resposta.into_body(), 128 * 1024).await.unwrap();
    serde_json::from_slice(&corpo).unwrap()
}

async fn responder(app: &Router, pedido: Request<axum::body::Body>) -> axum::response::Response {
    app.clone().oneshot(pedido).await.unwrap()
}

fn destino_do_html(html: &str) -> String {
    html.split("name=destino value=\"")
        .nth(1)
        .unwrap()
        .split('"')
        .next()
        .unwrap()
        .to_owned()
}

#[tokio::test]
async fn fetch_de_login_so_navega_quando_servidor_confirma_e_valida_destino() {
    let (app, pool, base, nome) = app().await;
    let (_, _, html) = common::abrir_entrar(&app).await;
    assert!(html.contains("if(resposta.ok)"));
    assert!(html.contains("window.location.assign(resultado.destino)"));
    assert!(!html.contains("form.elements.destino.value"));
    assert!(html.contains("resposta.status===401?'CPF ou senha inválidos.'"));
    assert!(html.contains("resposta.status===503?'Serviço indisponível. Tente novamente.'"));

    let (cookie, token) = common::obter_sessao_inicial(&app).await;
    let sucesso = app
        .clone()
        .oneshot(aceitar_json(common::pedido_login(
            &cookie,
            &token,
            "cpf=52998224725&senha=senha-correta&destino=%2Ffazenda%2F7",
        )))
        .await
        .unwrap();
    assert_eq!(sucesso.status(), StatusCode::OK);
    let json = corpo_json(sucesso).await;
    assert_eq!(json["autenticado"], true);
    assert_eq!(json["destino"], "/fazenda/7");

    let (cookie, token) = common::obter_sessao_inicial(&app).await;
    let hostil = app
        .clone()
        .oneshot(aceitar_json(common::pedido_login(
            &cookie,
            &token,
            "cpf=52998224725&senha=senha-correta&destino=https%3A%2F%2Fatacante.test%2F",
        )))
        .await
        .unwrap();
    assert_eq!(hostil.status(), StatusCode::OK);
    assert_eq!(corpo_json(hostil).await["destino"], "/painel");

    let (cookie, token) = common::obter_sessao_inicial(&app).await;
    let negado = app
        .clone()
        .oneshot(aceitar_json(common::pedido_login(
            &cookie,
            &token,
            "cpf=52998224725&senha=errada&destino=%2Fpainel",
        )))
        .await
        .unwrap();
    assert_eq!(negado.status(), StatusCode::UNAUTHORIZED);
    assert!(negado.headers().get(header::LOCATION).is_none());

    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn pagina_entrar_associa_labels_aos_campos_de_cpf_e_senha() {
    let (app, pool, base, nome) = app().await;
    let (_, _, html) = common::abrir_entrar(&app).await;
    assert!(html.contains("<label for=\"cpf\">CPF</label>"));
    assert!(html.contains("<input id=\"cpf\" name=\"cpf\">"));
    assert!(html.contains("<label for=\"senha\">Senha</label>"));
    assert!(html.contains("<input id=\"senha\" name=\"senha\" type=password>"));
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn saude_com_pool_fechado_responde_503_indisponivel() {
    let (app, pool, base, nome) = app().await;
    pool.close().await;
    let resposta = app
        .oneshot(
            Request::builder()
                .uri("/saude")
                .body(axum::body::Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::SERVICE_UNAVAILABLE);
    let corpo = to_bytes(resposta.into_body(), 1024).await.unwrap();
    assert_eq!(&corpo[..], b"indisponivel");
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn falha_de_verificacao_de_senha_propaga_503_sem_redirecionar() {
    let (app, pool, base, nome) = app().await;
    let hash_invalido = "$argon2id$v=19$m=8,t=1,p=2$7geYNo+Ct8ZRQsDY66gbDQ$WK7lmGH+p9Q6s+XZoWTXVoI3mJr+u9yFWabdyjypYxs";
    sqlx::query("UPDATE app.pessoa SET senha_hash = $1 WHERE id = 7")
        .bind(hash_invalido)
        .execute(&pool)
        .await
        .unwrap();
    let (cookie, token) = common::obter_sessao_inicial(&app).await;
    let resposta = app
        .clone()
        .oneshot(common::pedido_login(
            &cookie,
            &token,
            "cpf=52998224725&senha=senha-correta&destino=%2Fpainel",
        ))
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert!(resposta.headers().get(header::LOCATION).is_none());
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn get_atrasado_nao_recria_sessao_encerrada_por_logout() {
    let (app, pool, base, nome) = app().await;
    let (cookie_antigo, token) = common::obter_sessao_inicial(&app).await;
    let login = enviar_login(&app, &cookie_antigo, &token).await;
    assert_eq!(login.status(), StatusCode::SEE_OTHER);
    let cookie = common::cookie_da(login.headers());
    let id_texto = cookie.strip_prefix("phati_sessao=").unwrap().to_owned();
    let id: tower_sessions::session::Id = id_texto.parse().unwrap();

    let store = Arc::new(web::ArmazemSessao::new(pool.clone()));
    let sessao_lida = Session::new(
        Some(id),
        store,
        Some(Expiry::OnInactivity(Duration::minutes(30))),
    );
    assert_eq!(
        sessao_lida.get::<i64>("pessoa_id").await.unwrap(),
        Some(7),
        "o GET deveria ter carregado a sessão antes do logout"
    );

    let sair = common::enviar_sair(&app, &cookie, Some(token.as_str())).await;
    assert_eq!(sair.status(), StatusCode::SEE_OTHER);
    let existentes: i64 =
        sqlx::query_scalar("SELECT count(*) FROM tower_sessions.session WHERE id = $1")
            .bind(&id_texto)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(existentes, 0);

    sessao_lida.save().await.unwrap();

    let reinstaurada: i64 =
        sqlx::query_scalar("SELECT count(*) FROM tower_sessions.session WHERE id = $1")
            .bind(&id_texto)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        reinstaurada, 0,
        "a renovação de um GET atrasado não pode recriar o id encerrado"
    );
    assert_eq!(
        common::status_painel(&app, &cookie).await,
        StatusCode::SEE_OTHER,
        "o id encerrado não pode voltar a autorizar"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn get_atrasado_nao_recria_id_rotacionado_por_login() {
    let (app, pool, base, nome) = app().await;
    let (cookie_antigo, token) = common::obter_sessao_inicial(&app).await;
    let id_texto = cookie_antigo
        .strip_prefix("phati_sessao=")
        .unwrap()
        .to_owned();
    let id: tower_sessions::session::Id = id_texto.parse().unwrap();
    let store = Arc::new(web::ArmazemSessao::new(pool.clone()));
    let sessao_lida = Session::new(
        Some(id),
        store,
        Some(Expiry::OnInactivity(Duration::minutes(30))),
    );
    assert_eq!(
        sessao_lida.get::<String>("csrf_token").await.unwrap(),
        Some(token.clone()),
        "o GET deveria ter carregado a sessão antes do login rotacionar o id"
    );

    let login = enviar_login(&app, &cookie_antigo, &token).await;
    assert_eq!(login.status(), StatusCode::SEE_OTHER);
    let cookie_novo = common::cookie_da(login.headers());
    assert_ne!(cookie_novo, cookie_antigo);

    sessao_lida.save().await.unwrap();
    let recriada: i64 =
        sqlx::query_scalar("SELECT count(*) FROM tower_sessions.session WHERE id = $1")
            .bind(&id_texto)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        recriada, 0,
        "a renovação de um GET atrasado não pode recriar o id rotacionado"
    );

    assert_eq!(
        common::status_painel(&app, &cookie_antigo).await,
        StatusCode::SEE_OTHER,
        "o id rotacionado não pode voltar a autorizar"
    );
    assert_eq!(
        common::status_painel(&app, &cookie_novo).await,
        StatusCode::OK
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn destino_escapado_apos_expiracao_volta_ao_painel_com_busca_de_cem_caracteres() {
    let (app, pool, base, nome) = app().await;
    let busca = "%C3%A1".repeat(100);
    let caminho = format!("/painel?busca={busca}");
    let expirada = responder(
        &app,
        Request::builder()
            .uri(&caminho)
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(expirada.status(), StatusCode::SEE_OTHER);
    let location = expirada.headers()[header::LOCATION]
        .to_str()
        .unwrap()
        .to_owned();
    let (cookie, token, html) = common::abrir_entrar_em(&app, &location).await;
    let destino = destino_do_html(&html);
    assert_eq!(destino, caminho);
    assert!(
        destino.len() > 256,
        "destino escapado tem {} bytes",
        destino.len()
    );

    let corpo = serde_urlencoded::to_string([
        ("cpf", "52998224725"),
        ("senha", "senha-correta"),
        ("destino", destino.as_str()),
    ])
    .unwrap();
    let login = responder(&app, common::pedido_login(&cookie, &token, &corpo)).await;
    assert_eq!(login.status(), StatusCode::SEE_OTHER);
    assert_eq!(login.headers()[header::LOCATION], destino);
    let cookie_novo = common::cookie_da(login.headers());
    let painel = responder(
        &app,
        Request::builder()
            .uri(&destino)
            .header(header::COOKIE, &cookie_novo)
            .body(axum::body::Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(painel.status(), StatusCode::OK);
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn destino_aceita_limite_novo_e_recusa_acima_dele_sem_alterar_outros_limites() {
    let (app, pool, base, nome) = app().await;
    for (destino, esperado) in [
        (format!("/{}", "a".repeat(2047)), StatusCode::SEE_OTHER),
        (format!("/{}", "a".repeat(2048)), StatusCode::BAD_REQUEST),
    ] {
        let (cookie, token) = common::obter_sessao_inicial(&app).await;
        let corpo = serde_urlencoded::to_string([
            ("cpf", "52998224725"),
            ("senha", "senha-correta"),
            ("destino", destino.as_str()),
        ])
        .unwrap();
        let resposta = app
            .clone()
            .oneshot(common::pedido_login(&cookie, &token, &corpo))
            .await
            .unwrap();
        assert_eq!(resposta.status(), esperado, "destino len {}", destino.len());
    }
    for (cpf, senha) in [
        ("5".repeat(33), "senha-correta".to_owned()),
        ("52998224725".to_owned(), "x".repeat(257)),
    ] {
        let (cookie, token) = common::obter_sessao_inicial(&app).await;
        let corpo = serde_urlencoded::to_string([
            ("cpf", cpf.as_str()),
            ("senha", senha.as_str()),
            ("destino", "/painel"),
        ])
        .unwrap();
        let resposta = app
            .clone()
            .oneshot(common::pedido_login(&cookie, &token, &corpo))
            .await
            .unwrap();
        assert_eq!(resposta.status(), StatusCode::BAD_REQUEST);
    }
    common::limpar(&base, &nome).await;
    pool.close().await;
}

#[tokio::test]
async fn sessao_postgres_expira_no_teto_de_12_horas_e_um_segundo() {
    let (app, pool, base, nome) = app().await;
    let cookie = sessao_sintetica(
        &pool,
        OffsetDateTime::now_utc() - Duration::hours(12) - Duration::seconds(1),
    )
    .await;
    assert_eq!(
        common::status_painel(&app, &cookie).await,
        StatusCode::SEE_OTHER
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

async fn sessao_sintetica(pool: &sqlx::PgPool, entrada: OffsetDateTime) -> String {
    let store = Arc::new(PostgresStore::new(pool.clone()));
    let session = Session::new(
        None,
        store,
        Some(Expiry::OnInactivity(Duration::minutes(30))),
    );
    session.insert("pessoa_id", 7_i64).await.unwrap();
    session.insert("entrada_em", entrada).await.unwrap();
    session.save().await.unwrap();
    format!("phati_sessao={}", session.id().unwrap())
}

async fn enviar_login(app: &Router, cookie: &str, token: &str) -> axum::response::Response {
    common::enviar_login(app, cookie, token, "%2F%2Fatacante.test").await
}
