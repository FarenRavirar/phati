// Spec 022 Fase 2 (T2.2 a T2.4): rotas de criar fazenda e sub-área e de renomear empresa, fazenda e sub-área.
// Caminho feliz, negativos de acesso (D063: 404 byte a byte), CSRF, limite de corpo (411/413 da 020), tag HTML recusada
// com `<>` legítimos preservados, erro do domínio e log sem segredo. Dados sintéticos do catálogo de teste (`banco_catalogo_isolado`).
mod common;

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use common::Coletor;
use sqlx::PgPool;
use std::sync::OnceLock;
use tower::ServiceExt;
use web::log_global::instalar_log_com_saida;

const ORIGEM: &str = "https://exemplo.test";
const LIMITE: usize = 64 * 1024;

// Pessoas do catálogo sintético (`common::FIXTURE_CATALOGO_SQL`): 30 Administrador, 31 Curador, 32 Técnico,
// 33 Usuário, 36 Administrador da empresa 11 (outra), 37 sem ação. Empresa 10, fazenda 20, sub-área 100 (raiz).
const ADMIN: i64 = 30;
const CURADOR: i64 = 31;
const TECNICO: i64 = 32;
const USUARIO: i64 = 33;
const ADMIN_OUTRA: i64 = 36;
const SEM_ACAO: i64 = 37;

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

// Banco descartável com o cadastro sintético deste teste. Não usa `common::banco_catalogo_isolado`: este teste só
// precisa de empresas, fazendas, sub-áreas de nível 1, pessoas, cargos e concessões, sem o catálogo completo.
async fn banco_territorio() -> (PgPool, String, String) {
    let (pool, base, nome) = common::banco_isolado().await;
    sqlx::raw_sql(
        "INSERT INTO app.rls_segredo (segredo) VALUES (gen_random_bytes(32)) ON CONFLICT DO NOTHING;
         INSERT INTO app.empresa (id, nome) VALUES (10, 'Empresa Sintetica'), (11, 'Outra Empresa Sintetica');
         INSERT INTO app.fazenda (id, empresa_id, nome, area_ha, municipio) VALUES
             (20, 10, 'Fazenda Sintetica A', 0, 'Municipio Sintetico'),
             (21, 10, 'Fazenda Sintetica B', NULL, NULL),
             (22, 11, 'Fazenda Sintetica C', 12.5, 'Outro Municipio');
         INSERT INTO app.pessoa (id, cpf, senha_hash) VALUES
             (30, 'removido:30', 'hash'), (31, 'removido:31', 'hash'), (32, 'removido:32', 'hash'),
             (33, 'removido:33', 'hash'), (36, 'removido:36', 'hash'), (37, 'removido:37', 'hash');
         INSERT INTO app.cargo (id, empresa_id, nome, nivel, base) VALUES
             (40, 10, 'Administrador Sintetico', 4, 'administrador'),
             (41, 10, 'Curador Sintetico', 3, 'curador'),
             (42, 10, 'Tecnico Sintetico', 2, 'tecnico'),
             (43, 10, 'Usuario Sintetico', 1, 'usuario'),
             (44, 10, 'Sem Ver Sintetico', 2, 'tecnico'),
             (45, 11, 'Administrador Outra Sintetico', 4, 'administrador');
         INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id) VALUES
             (60, 30, 10, 20, NULL, 40), (61, 31, 10, 20, NULL, 41), (62, 32, 10, 20, NULL, 42),
             (63, 33, 10, 20, NULL, 43), (66, 37, 10, 20, NULL, 44), (65, 36, 11, 22, NULL, 45);
         INSERT INTO app.sub_area (id, empresa_id, fazenda_id, pai_id, nome, nivel) VALUES
             (100, 10, 20, NULL, 'Subarea Sintetica Raiz', 1),
             (104, 10, 21, NULL, 'Subarea Sintetica B', 1);",
    )
    .execute(&pool)
    .await
    .unwrap();
    (pool, base, nome)
}

// Permissões e concessões de nível empresa (o `renomear` de empresa exige alvo de empresa). Cargo 40 pode tudo;
// Curador (41) cria mas não renomeia; Técnico (42) e Usuário (43) só leem; 44 não tem ação alguma.
async fn semear_acoes(pool: &PgPool) {
    sqlx::raw_sql(
        "INSERT INTO app.cargo_permissao (cargo_id, permissao_id)
             SELECT c.id, p.id FROM (VALUES (40), (41), (42), (43), (45)) AS c(id)
             CROSS JOIN app.permissao p WHERE p.chave = 'ver'
             ON CONFLICT DO NOTHING;
         INSERT INTO app.cargo_permissao (cargo_id, permissao_id)
             SELECT 40, id FROM app.permissao WHERE chave IN ('renomear', 'criar_fazenda', 'criar_sub_area')
             ON CONFLICT DO NOTHING;
         INSERT INTO app.cargo_permissao (cargo_id, permissao_id)
             SELECT 41, id FROM app.permissao WHERE chave IN ('criar_fazenda', 'criar_sub_area')
             ON CONFLICT DO NOTHING;
         INSERT INTO app.cargo_permissao (cargo_id, permissao_id)
             SELECT 45, id FROM app.permissao WHERE chave IN ('renomear', 'criar_fazenda', 'criar_sub_area')
             ON CONFLICT DO NOTHING;
         INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id) VALUES
             (80, 30, 10, NULL, NULL, 40), (81, 31, 10, NULL, NULL, 41),
             (82, 32, 10, NULL, NULL, 42), (83, 33, 10, NULL, NULL, 43),
             (84, 36, 11, NULL, NULL, 45);",
    )
    .execute(pool)
    .await
    .unwrap();
}

// Router com o pool do papel `app` (RLS e GRANT valem como em produção); `pool` (superusuário) só semeia e confere.
async fn app_rls(pool: &PgPool, base: &str, nome: &str) -> Router {
    web::roteador_com_segredo(
        common::smtp::pool_como_app(base, nome).await,
        common::chave_teste(),
        ORIGEM,
        false,
        common::banco_apoio::segredo(pool).await,
    )
}

// Sessão autenticada da pessoa e o token CSRF dela (mesma sessão, lido por `GET /entrar` em JSON).
async fn sessao_com_token(app: &Router, pool: &PgPool, pessoa: i64) -> (String, String) {
    let cookie = common::sessao_para(pool, pessoa).await;
    let resposta = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/entrar")
                .header(header::ACCEPT, "application/json")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let corpo = to_bytes(resposta.into_body(), 128 * 1024).await.unwrap();
    let token = common::token_do_json(core::str::from_utf8(&corpo).unwrap());
    (cookie, token)
}

// Mutação com corpo JSON. `token` ausente não manda o cabeçalho; `origem` ausente não manda o Origin.
async fn mutar(
    app: &Router,
    uri: &str,
    cookie: Option<&str>,
    token: Option<&str>,
    corpo: &str,
) -> (StatusCode, Vec<u8>) {
    let mut pedido = Request::builder()
        .method("POST")
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_LENGTH, corpo.len().to_string())
        .header(header::ORIGIN, ORIGEM);
    if let Some(cookie) = cookie {
        pedido = pedido.header(header::COOKIE, cookie);
    }
    if let Some(token) = token {
        pedido = pedido.header("x-csrf-token", token);
    }
    let resposta = app
        .clone()
        .oneshot(pedido.body(Body::from(corpo.to_owned())).unwrap())
        .await
        .unwrap();
    let status = resposta.status();
    let bytes = to_bytes(resposta.into_body(), LIMITE * 2).await.unwrap();
    (status, bytes.to_vec())
}

// Pedido com sessão e token válidos da pessoa: o caminho que chega à função do banco.
async fn mutar_como(
    app: &Router,
    pool: &PgPool,
    pessoa: i64,
    uri: &str,
    corpo: &str,
) -> (StatusCode, Vec<u8>) {
    let (cookie, token) = sessao_com_token(app, pool, pessoa).await;
    mutar(app, uri, Some(cookie.as_str()), Some(token.as_str()), corpo).await
}

async fn nome_da_empresa(pool: &PgPool, id: i64) -> String {
    sqlx::query_scalar("SELECT nome FROM app.empresa WHERE id = $1")
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn nome_da_fazenda(pool: &PgPool, id: i64) -> String {
    sqlx::query_scalar("SELECT nome FROM app.fazenda WHERE id = $1")
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn nome_da_sub_area(pool: &PgPool, id: i64) -> String {
    sqlx::query_scalar("SELECT nome FROM app.sub_area WHERE id = $1")
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn contar(pool: &PgPool, sql: &'static str) -> i64 {
    sqlx::query_scalar(sql).fetch_one(pool).await.unwrap()
}

// 404 de referência do roteador de território: o mesmo corpo para inexistente, outra empresa e sem ação.
const NAO_ENCONTRADO: &[u8] = b"nao encontrado";

#[tokio::test]
async fn caminho_feliz_renomeia_e_cria_com_status_de_sucesso() {
    let (pool, base, nome) = banco_territorio().await;
    semear_acoes(&pool).await;
    let app = app_rls(&pool, &base, &nome).await;

    let (status, _) = mutar_como(
        &app,
        &pool,
        ADMIN,
        "/empresa/10/renomear",
        r#"{"nome":"Empresa Renomeada"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(nome_da_empresa(&pool, 10).await, "Empresa Renomeada");

    let (status, corpo) = mutar_como(
        &app,
        &pool,
        ADMIN,
        "/empresa/10/fazendas",
        r#"{"nome":"Fazenda Nova","municipio":"Municipio Sintetico"}"#,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "{}",
        String::from_utf8_lossy(&corpo)
    );
    assert_eq!(
        contar(
            &pool,
            "SELECT count(*) FROM app.fazenda WHERE nome = 'Fazenda Nova'"
        )
        .await,
        1
    );

    let (status, _) = mutar_como(
        &app,
        &pool,
        ADMIN,
        "/fazenda/20/renomear",
        r#"{"nome":"Fazenda Renomeada","municipio":"Outro Municipio"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(nome_da_fazenda(&pool, 20).await, "Fazenda Renomeada");

    let (status, _) = mutar_como(
        &app,
        &pool,
        ADMIN,
        "/fazenda/20/sub-areas",
        r#"{"nome":"Sub Nova","pai_id":null}"#,
    )
    .await;
    assert_eq!(status, StatusCode::CREATED);

    pool.close().await;
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn renomear_fazenda_sem_municipio_recusa_sem_apagar_valor_existente() {
    let (pool, base, nome) = banco_territorio().await;
    semear_acoes(&pool).await;
    let app = app_rls(&pool, &base, &nome).await;

    let (status, _) = mutar_como(
        &app,
        &pool,
        ADMIN,
        "/fazenda/20/renomear",
        r#"{"nome":"Fazenda Renomeada"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (nome_atual, municipio): (String, Option<String>) =
        sqlx::query_as("SELECT nome, municipio FROM app.fazenda WHERE id = 20")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(nome_atual, "Fazenda Sintetica A");
    assert_eq!(municipio.as_deref(), Some("Municipio Sintetico"));

    pool.close().await;
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn caminho_feliz_sub_area_renomeia_pelo_administrador() {
    let (pool, base, nome) = banco_territorio().await;
    semear_acoes(&pool).await;
    let app = app_rls(&pool, &base, &nome).await;

    let (status, _) = mutar_como(
        &app,
        &pool,
        ADMIN,
        "/sub-area/100/renomear",
        r#"{"nome":"Sub Renomeada"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(nome_da_sub_area(&pool, 100).await, "Sub Renomeada");

    pool.close().await;
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn curador_cria_mas_nao_renomeia_e_recebe_o_mesmo_404() {
    let (pool, base, nome) = banco_territorio().await;
    semear_acoes(&pool).await;
    let app = app_rls(&pool, &base, &nome).await;

    // Antes da negativa, a mesma rota responde 200 ao Administrador (E037: positivo antes da ausência).
    let (status, _) = mutar_como(
        &app,
        &pool,
        ADMIN,
        "/empresa/10/renomear",
        r#"{"nome":"Antes"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (status, _) = mutar_como(
        &app,
        &pool,
        CURADOR,
        "/empresa/10/renomear",
        r#"{"nome":"Curador Tenta"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(
        nome_da_empresa(&pool, 10).await,
        "Antes",
        "o Curador não renomeia a empresa"
    );

    let (status, corpo) = mutar_como(
        &app,
        &pool,
        CURADOR,
        "/fazenda/20/renomear",
        r#"{"nome":"Curador Tenta","municipio":""}"#,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(corpo, NAO_ENCONTRADO);
    assert_eq!(nome_da_fazenda(&pool, 20).await, "Fazenda Sintetica A");

    let (status, _) = mutar_como(
        &app,
        &pool,
        CURADOR,
        "/fazenda/20/sub-areas",
        r#"{"nome":"Curador Cria","pai_id":null}"#,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "o Curador cria sub-área (ação criar_sub_area)"
    );

    pool.close().await;
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn tecnico_e_usuario_nao_renomeiam_nem_criam() {
    let (pool, base, nome) = banco_territorio().await;
    semear_acoes(&pool).await;
    let app = app_rls(&pool, &base, &nome).await;

    let (status, _) = mutar_como(
        &app,
        &pool,
        ADMIN,
        "/sub-area/100/renomear",
        r#"{"nome":"Antes"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    for pessoa in [TECNICO, USUARIO] {
        let (status, corpo) = mutar_como(
            &app,
            &pool,
            pessoa,
            "/sub-area/100/renomear",
            r#"{"nome":"Tenta"}"#,
        )
        .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "pessoa {pessoa}");
        assert_eq!(corpo, NAO_ENCONTRADO);
        let (status, _) = mutar_como(
            &app,
            &pool,
            pessoa,
            "/fazenda/20/sub-areas",
            r#"{"nome":"Tenta","pai_id":null}"#,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::NOT_FOUND,
            "pessoa {pessoa} sem criar_sub_area"
        );
    }
    assert_eq!(nome_da_sub_area(&pool, 100).await, "Antes");
    assert_eq!(
        contar(
            &pool,
            "SELECT count(*) FROM app.sub_area WHERE nome = 'Tenta'"
        )
        .await,
        0
    );

    pool.close().await;
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn inexistente_outra_empresa_sem_acao_e_id_hostil_saem_com_o_mesmo_404() {
    let (pool, base, nome) = banco_territorio().await;
    semear_acoes(&pool).await;
    let app = app_rls(&pool, &base, &nome).await;

    // Positivo antes das negativas: o Administrador renomeia a fazenda 20 (E037).
    let (status, _) = mutar_como(
        &app,
        &pool,
        ADMIN,
        "/fazenda/20/renomear",
        r#"{"nome":"Fazenda Ok","municipio":""}"#,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let corpo_ok = r#"{"nome":"Tenta","municipio":""}"#;
    let casos = [
        (ADMIN, "/fazenda/999999/renomear"),
        (ADMIN, "/fazenda/22/renomear"),
        (SEM_ACAO, "/fazenda/20/renomear"),
        (ADMIN, "/fazenda/abc/renomear"),
        (ADMIN, "/fazenda/-1/renomear"),
        (ADMIN, "/fazenda/0/renomear"),
        (ADMIN, "/fazenda/%00/renomear"),
    ];
    for (pessoa, uri) in casos {
        let (status, corpo) = mutar_como(&app, &pool, pessoa, uri, corpo_ok).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{uri} da pessoa {pessoa}");
        assert_eq!(
            corpo, NAO_ENCONTRADO,
            "{uri} da pessoa {pessoa}: corpo tem de ser o do 404 comum"
        );
    }
    // Outra empresa pelo Administrador da empresa 11: mesma resposta para a empresa 10 e para id inexistente.
    let (status_outra, corpo_outra) = mutar_como(
        &app,
        &pool,
        ADMIN_OUTRA,
        "/empresa/10/renomear",
        r#"{"nome":"Tenta"}"#,
    )
    .await;
    let (status_nada, corpo_nada) = mutar_como(
        &app,
        &pool,
        ADMIN_OUTRA,
        "/empresa/777777/renomear",
        r#"{"nome":"Tenta"}"#,
    )
    .await;
    assert_eq!(status_outra, StatusCode::NOT_FOUND);
    assert_eq!(status_outra, status_nada);
    assert_eq!(
        corpo_outra, corpo_nada,
        "outra empresa e inexistente têm de sair iguais"
    );

    assert_eq!(nome_da_fazenda(&pool, 20).await, "Fazenda Ok");
    assert_eq!(nome_da_empresa(&pool, 10).await, "Empresa Sintetica");

    pool.close().await;
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn sem_sessao_nao_muda_nada() {
    let (pool, base, nome) = banco_territorio().await;
    semear_acoes(&pool).await;
    let app = app_rls(&pool, &base, &nome).await;

    let (status, _) = mutar_como(
        &app,
        &pool,
        ADMIN,
        "/empresa/10/renomear",
        r#"{"nome":"Ok"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::OK);

    let (cookie, token) = sessao_com_token(&app, &pool, ADMIN).await;
    let _ = cookie;
    let (status, _) = mutar(
        &app,
        "/empresa/10/renomear",
        None,
        Some(token.as_str()),
        r#"{"nome":"Sem Sessao"}"#,
    )
    .await;
    assert!(
        !status.is_success(),
        "sem sessão não responde sucesso: {status}"
    );
    assert_eq!(nome_da_empresa(&pool, 10).await, "Ok");

    pool.close().await;
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn sem_token_csrf_ou_com_token_errado_responde_403_e_nao_grava() {
    let (pool, base, nome) = banco_territorio().await;
    semear_acoes(&pool).await;
    let app = app_rls(&pool, &base, &nome).await;
    let (cookie, token) = sessao_com_token(&app, &pool, ADMIN).await;

    let (status, _) = mutar(
        &app,
        "/empresa/10/renomear",
        Some(cookie.as_str()),
        Some(token.as_str()),
        r#"{"nome":"Ok"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "com token certo passa");

    let (status, _) = mutar(
        &app,
        "/empresa/10/renomear",
        Some(cookie.as_str()),
        None,
        r#"{"nome":"Sem Token"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "sem token: 403 de CSRF");
    let (status, _) = mutar(
        &app,
        "/empresa/10/renomear",
        Some(cookie.as_str()),
        Some("token-errado"),
        r#"{"nome":"Token Errado"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "token errado: 403 de CSRF");
    assert_eq!(nome_da_empresa(&pool, 10).await, "Ok");

    pool.close().await;
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn corpo_acima_do_teto_recebe_413_e_sem_content_length_411() {
    let (pool, base, nome) = banco_territorio().await;
    semear_acoes(&pool).await;
    let app = app_rls(&pool, &base, &nome).await;
    let (cookie, token) = sessao_com_token(&app, &pool, ADMIN).await;

    let (status, _) = mutar(
        &app,
        "/empresa/10/renomear",
        Some(cookie.as_str()),
        Some(token.as_str()),
        r#"{"nome":"Ok"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "com corpo pequeno passa");

    let grande = format!(r#"{{"nome":"{}"}}"#, "a".repeat(LIMITE + 1));
    let (status, _) = mutar(
        &app,
        "/empresa/10/renomear",
        Some(cookie.as_str()),
        Some(token.as_str()),
        &grande,
    )
    .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE, "acima do teto: 413");

    let pedido = Request::builder()
        .method("POST")
        .uri("/empresa/10/renomear")
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::COOKIE, &cookie)
        .header(header::ORIGIN, ORIGEM)
        .header("x-csrf-token", &token)
        .body(Body::from(r#"{"nome":"Sem Tamanho"}"#))
        .unwrap();
    let resposta = app.clone().oneshot(pedido).await.unwrap();
    assert_eq!(
        resposta.status(),
        StatusCode::LENGTH_REQUIRED,
        "sem Content-Length: 411"
    );
    assert_eq!(nome_da_empresa(&pool, 10).await, "Ok");

    pool.close().await;
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn entrada_invalida_e_erro_de_dominio_saem_com_codigo_do_dominio() {
    let (pool, base, nome) = banco_territorio().await;
    semear_acoes(&pool).await;
    let app = app_rls(&pool, &base, &nome).await;

    let (status, corpo) = mutar_como(
        &app,
        &pool,
        ADMIN,
        "/empresa/10/renomear",
        r#"{"nome":"   "}"#,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let json: serde_json::Value = serde_json::from_slice(&corpo).unwrap();
    assert_eq!(json["erro"], "nome_invalido");
    assert!(
        json["mensagem"].is_string(),
        "mensagem vem do domínio: {json}"
    );

    let (status, corpo) = mutar_como(
        &app,
        &pool,
        ADMIN,
        "/empresa/10/renomear",
        r#"{"nome":"Ok","extra":1}"#,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&corpo).unwrap()["erro"],
        "entrada_invalida"
    );

    let (status, corpo) =
        mutar_como(&app, &pool, ADMIN, "/empresa/10/renomear", "nao-e-json").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&corpo).unwrap()["erro"],
        "entrada_invalida"
    );

    pool.close().await;
    common::limpar(&base, &nome).await;
}

// pai de outra fazenda: a sub-área 104 é da fazenda 21, não da 20.
#[tokio::test]
async fn pai_de_outra_fazenda_e_recusado_pelo_dominio() {
    let (pool, base, nome) = banco_territorio().await;
    semear_acoes(&pool).await;
    let app = app_rls(&pool, &base, &nome).await;

    let (status, corpo) = mutar_como(
        &app,
        &pool,
        ADMIN,
        "/fazenda/20/sub-areas",
        r#"{"nome":"Pai Errado","pai_id":104}"#,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&corpo).unwrap()["erro"],
        "pai_de_outra_fazenda"
    );

    assert_eq!(nome_da_empresa(&pool, 10).await, "Empresa Sintetica");
    assert_eq!(
        contar(
            &pool,
            "SELECT count(*) FROM app.sub_area WHERE nome = 'Pai Errado'"
        )
        .await,
        0
    );

    pool.close().await;
    common::limpar(&base, &nome).await;
}

// Nome duplicado no mesmo pai da fazenda (índice `sub_area_nome_ativo_unico`, sem diferenciar maiúscula): 400 com o
// código do domínio e nada gravado. Controle positivo: o mesmo nome em outra fazenda é aceito.
#[tokio::test]
async fn sub_area_com_nome_duplicado_no_mesmo_pai_sai_400_com_codigo_do_dominio() {
    let (pool, base, nome) = banco_territorio().await;
    semear_acoes(&pool).await;
    let app = app_rls(&pool, &base, &nome).await;

    let (status, corpo) = mutar_como(
        &app,
        &pool,
        ADMIN,
        "/fazenda/20/sub-areas",
        r#"{"nome":"subarea sintetica RAIZ","pai_id":null}"#,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "{}",
        String::from_utf8_lossy(&corpo)
    );
    let json: serde_json::Value = serde_json::from_slice(&corpo).unwrap();
    assert_eq!(json["erro"], "nome_duplicado");
    assert!(
        json["mensagem"].is_string(),
        "mensagem vem do domínio: {json}"
    );
    assert_eq!(
        contar(
            &pool,
            "SELECT count(*) FROM app.sub_area WHERE fazenda_id = 20"
        )
        .await,
        1,
        "nada gravado além da raiz 100"
    );

    let (status, corpo) = mutar_como(
        &app,
        &pool,
        ADMIN,
        "/fazenda/21/sub-areas",
        r#"{"nome":"Subarea Sintetica Raiz","pai_id":null}"#,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "mesmo nome em outra fazenda passa: {}",
        String::from_utf8_lossy(&corpo)
    );

    pool.close().await;
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn nome_com_tag_e_recusado_com_erro_claro_e_menor_maior_legitimos_sao_preservados() {
    let (pool, base, nome) = banco_territorio().await;
    semear_acoes(&pool).await;
    let app = app_rls(&pool, &base, &nome).await;

    let (status, corpo) = mutar_como(
        &app,
        &pool,
        ADMIN,
        "/empresa/10/renomear",
        r#"{"nome":"<script>alert(1)</script>"}"#,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "{}",
        String::from_utf8_lossy(&corpo)
    );
    let json: serde_json::Value = serde_json::from_slice(&corpo).unwrap();
    assert_eq!(json["erro"], "nome_com_marcacao", "{json}");
    assert!(
        json["mensagem"]
            .as_str()
            .is_some_and(|m| m.contains("marcação HTML")),
        "erro claro: {json}"
    );
    assert_eq!(
        nome_da_empresa(&pool, 10).await,
        "Empresa Sintetica",
        "nome com tag não grava nada"
    );

    // Menor e maior soltos, como em "Área < 5 ha", passam como digitados (o Django também guarda como digitado).
    let (status, corpo) = mutar_como(
        &app,
        &pool,
        ADMIN,
        "/empresa/10/renomear",
        r#"{"nome":"  Área < 5 ha  "}"#,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "{}",
        String::from_utf8_lossy(&corpo)
    );
    assert_eq!(nome_da_empresa(&pool, 10).await, "Área < 5 ha");
    let auditado: String = sqlx::query_scalar(
        "SELECT detalhe->>'nome_novo' FROM app.evento_auditoria
          WHERE acao = 'empresa_renomeada' ORDER BY id DESC LIMIT 1",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(auditado, "Área < 5 ha");

    pool.close().await;
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn log_do_fluxo_nao_leva_token_csrf_nem_cpf() {
    let coletor = coletor_global();
    let (pool, base, nome) = banco_territorio().await;
    semear_acoes(&pool).await;
    let app = app_rls(&pool, &base, &nome).await;
    let (cookie, token) = sessao_com_token(&app, &pool, ADMIN).await;

    let (status, _) = mutar(
        &app,
        "/empresa/10/renomear",
        Some(cookie.as_str()),
        Some(token.as_str()),
        r#"{"nome":"Log Ok"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = mutar(
        &app,
        "/empresa/10/renomear",
        Some(cookie.as_str()),
        Some("token-errado"),
        r#"{"nome":"Log Negado"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let log = coletor.texto();
    for proibido in [
        token.as_str(),
        common::CPF_SINTETICO,
        common::SENHA_SINTETICA,
    ] {
        assert!(!log.contains(proibido), "{proibido} vazou no log: {log}");
    }

    pool.close().await;
    common::limpar(&base, &nome).await;
}

// R15: cartório, matrícula, versão e vigência. Cargo 40 lança e torna vigente, o 42 (Técnico) só lança, o 43 só vê.
async fn semear_matricula(pool: &PgPool) {
    semear_acoes(pool).await;
    sqlx::raw_sql(
        "INSERT INTO app.cargo_permissao (cargo_id, permissao_id)
             SELECT c.id, p.id FROM (VALUES (40), (42), (45)) AS c(id)
             CROSS JOIN app.permissao p WHERE p.chave IN ('ver', 'lancar_matricula')
             ON CONFLICT DO NOTHING;
         INSERT INTO app.cargo_permissao (cargo_id, permissao_id)
             SELECT 40, id FROM app.permissao WHERE chave = 'tornar_revisao_vigente'
             ON CONFLICT DO NOTHING;",
    )
    .execute(pool)
    .await
    .unwrap();
}

const CARTORIO: &str =
    r#"{"nome":"Cartorio Sintetico","comarca":"Comarca","uf":"PR","cns":"123456"}"#;
const VERSAO: &str = r#"{"perimetro":"Perimetro novo","area_ha":10.5,"titularidade":"Titular Sintetico","motivo":"Ajuste"}"#;

fn id_de(corpo: &[u8], campo: &str) -> i64 {
    serde_json::from_slice::<serde_json::Value>(corpo).unwrap()[campo]
        .as_i64()
        .unwrap()
}

#[tokio::test]
async fn matricula_feliz_do_cartorio_a_troca_da_vigente() {
    let (pool, base, nome) = banco_territorio().await;
    semear_matricula(&pool).await;
    let app = app_rls(&pool, &base, &nome).await;

    let (status, corpo) = mutar_como(&app, &pool, TECNICO, "/empresa/10/cartorios", CARTORIO).await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "{}",
        String::from_utf8_lossy(&corpo)
    );
    let cartorio = id_de(&corpo, "id");
    let nova = format!(
        r#"{{"cartorio_id":{cartorio},"numero":"M-1","perimetro":"Perimetro","area_ha":10,"titularidade":"Titular"}}"#
    );
    let (status, corpo) = mutar_como(&app, &pool, TECNICO, "/fazenda/20/matriculas", &nova).await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "{}",
        String::from_utf8_lossy(&corpo)
    );
    let matricula = id_de(&corpo, "id");
    let versao_1 = id_de(&corpo, "versao_id");

    let vigencia = format!("/matricula/{matricula}/vigencia");
    let corpo_1 = format!(r#"{{"versao_id":{versao_1},"justificativa":"Conferido"}}"#);
    let (status, _) = mutar_como(&app, &pool, ADMIN, &vigencia, &corpo_1).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = mutar_como(&app, &pool, ADMIN, &vigencia, &corpo_1).await;
    assert_eq!(
        status,
        StatusCode::CONFLICT,
        "a mesma versão já é a vigente"
    );

    let (status, corpo) = mutar_como(
        &app,
        &pool,
        TECNICO,
        &format!("/matricula/{matricula}/versoes"),
        VERSAO,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "{}",
        String::from_utf8_lossy(&corpo)
    );
    let versao_2 = id_de(&corpo, "versao_id");
    let corpo_2 = format!(r#"{{"versao_id":{versao_2},"justificativa":"Ajuste"}}"#);
    let (status, _) = mutar_como(&app, &pool, ADMIN, &vigencia, &corpo_2).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        contar(&pool, "SELECT count(*) FROM app.matricula_vigencia").await,
        2
    );

    pool.close().await;
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn matricula_nega_acesso_csrf_e_entrada_invalida_sem_gravar() {
    let (pool, base, nome) = banco_territorio().await;
    semear_matricula(&pool).await;
    let app = app_rls(&pool, &base, &nome).await;
    let (_, corpo) = mutar_como(&app, &pool, ADMIN, "/empresa/10/cartorios", CARTORIO).await;
    let cartorio = id_de(&corpo, "id");
    let nova = format!(
        r#"{{"cartorio_id":{cartorio},"numero":"M-1","perimetro":"Perimetro","area_ha":10,"titularidade":"Titular"}}"#
    );
    let (_, corpo) = mutar_como(&app, &pool, ADMIN, "/fazenda/20/matriculas", &nova).await;
    let matricula = id_de(&corpo, "id");
    let versao = id_de(&corpo, "versao_id");

    let versoes = format!("/matricula/{matricula}/versoes");
    let vigencia = format!("/matricula/{matricula}/vigencia");
    let outra = format!(r#"{{"versao_id":{versao},"justificativa":"x"}}"#);
    let pedidos = [
        ("/empresa/10/cartorios", CARTORIO),
        ("/fazenda/20/matriculas", nova.as_str()),
        (versoes.as_str(), VERSAO),
        (vigencia.as_str(), outra.as_str()),
    ];
    for (uri, corpo_pedido) in pedidos {
        for pessoa in [USUARIO, ADMIN_OUTRA, SEM_ACAO] {
            let (status, corpo) = mutar_como(&app, &pool, pessoa, uri, corpo_pedido).await;
            assert_eq!(status, StatusCode::NOT_FOUND, "pessoa {pessoa}: {uri}");
            assert_eq!(corpo, NAO_ENCONTRADO);
        }
        let (status, _) = mutar(&app, uri, None, None, corpo_pedido).await;
        assert!(
            status == StatusCode::FORBIDDEN || status == StatusCode::UNAUTHORIZED,
            "sem sessão: {uri} {status}"
        );
        let (cookie, _) = sessao_com_token(&app, &pool, ADMIN).await;
        let (status, _) = mutar(&app, uri, Some(&cookie), None, corpo_pedido).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "sem CSRF: {uri}");
    }
    // Técnico lança e ajusta, mas não torna vigente.
    let (status, _) = mutar_como(&app, &pool, TECNICO, &vigencia, &outra).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    // Campo fora do contrato e UF minúscula são 400.
    for corpo_ruim in [
        r#"{"nome":"C","comarca":"C","uf":"PR","cns":"654321","empresa_id":11}"#,
        r#"{"nome":"C","comarca":"C","uf":"pr","cns":"654321"}"#,
    ] {
        let (status, _) = mutar_como(&app, &pool, ADMIN, "/empresa/10/cartorios", corpo_ruim).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{corpo_ruim}");
    }
    for (sql, esperado) in [
        ("SELECT count(*) FROM app.cartorio", 1),
        ("SELECT count(*) FROM app.matricula", 1),
        ("SELECT count(*) FROM app.matricula_versao", 1),
        ("SELECT count(*) FROM app.matricula_vigencia", 0),
    ] {
        assert_eq!(contar(&pool, sql).await, esperado, "{sql}");
    }

    pool.close().await;
    common::limpar(&base, &nome).await;
}

// Caminho infeliz da área da matrícula: 9999999999.999999 cabe em f64 (< 1e10) mas estoura numeric(14,4) ao
// arredondar; a rota responde 400 dado_invalido, nunca 500, e nada é gravado.
#[tokio::test]
async fn matricula_com_area_acima_do_numeric_14_4_responde_400() {
    let (pool, base, nome) = banco_territorio().await;
    semear_matricula(&pool).await;
    let app = app_rls(&pool, &base, &nome).await;
    let (_, corpo) = mutar_como(&app, &pool, ADMIN, "/empresa/10/cartorios", CARTORIO).await;
    let cartorio = id_de(&corpo, "id");
    // 9999999999.999999 é o literal citado; 9999999999.99995 é o mesmo estouro depois que o JSON vira f64 sem
    // arredondar para 1e10 (cabe em < 1e10 e estoura numeric(14,4) no banco antes do ajuste).
    for numero in ["M-AREA-1", "M-AREA-2"] {
        let area = if numero == "M-AREA-1" {
            "9999999999.999999"
        } else {
            "9999999999.99995"
        };
        let nova = format!(
            r#"{{"cartorio_id":{cartorio},"numero":"{numero}","perimetro":"Perimetro","area_ha":{area},"titularidade":"Titular"}}"#
        );
        let (status, corpo) = mutar_como(&app, &pool, ADMIN, "/fazenda/20/matriculas", &nova).await;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "{area}: {}",
            String::from_utf8_lossy(&corpo)
        );
        let corpo_json: serde_json::Value = serde_json::from_slice(&corpo).unwrap();
        assert_eq!(
            corpo_json["erro"],
            "dado_invalido",
            "a área fora do limite é dado inválido: {}",
            String::from_utf8_lossy(&corpo)
        );
    }
    assert_eq!(contar(&pool, "SELECT count(*) FROM app.matricula").await, 0);

    pool.close().await;
    common::limpar(&base, &nome).await;
}

async fn ler(app: &Router, uri: &str, cookie: Option<&str>) -> (StatusCode, Vec<u8>) {
    let mut pedido = Request::builder()
        .method("GET")
        .uri(uri)
        .header(header::ACCEPT, "application/json");
    if let Some(cookie) = cookie {
        pedido = pedido.header(header::COOKIE, cookie);
    }
    let resposta = app
        .clone()
        .oneshot(pedido.body(Body::empty()).unwrap())
        .await
        .unwrap();
    let status = resposta.status();
    let bytes = to_bytes(resposta.into_body(), LIMITE * 2).await.unwrap();
    (status, bytes.to_vec())
}

#[tokio::test]
async fn lista_de_cartorios_da_empresa_traz_nome_cns_e_preserva_menor_maior_legitimos() {
    let (pool, base, nome) = banco_territorio().await;
    semear_matricula(&pool).await;
    let app = app_rls(&pool, &base, &nome).await;

    let (status, corpo) = mutar_como(
        &app,
        &pool,
        ADMIN,
        "/empresa/10/cartorios",
        r#"{"nome":"Cartorio < 5","comarca":"Comarca","uf":"PR","cns":"654321"}"#,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "{}",
        String::from_utf8_lossy(&corpo)
    );
    let cartorio = id_de(&corpo, "id");
    let (_, corpo) = mutar_como(&app, &pool, ADMIN, "/empresa/10/cartorios", CARTORIO).await;
    let outro = id_de(&corpo, "id");
    let gravado: String = sqlx::query_scalar("SELECT nome FROM app.cartorio WHERE id = $1")
        .bind(cartorio)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(gravado, "Cartorio < 5");

    let cookie = common::sessao_para(&pool, TECNICO).await;
    let (status, corpo) = ler(&app, "/empresa/10/cartorios", Some(&cookie)).await;
    assert_eq!(
        status,
        StatusCode::OK,
        "{}",
        String::from_utf8_lossy(&corpo)
    );
    let json: serde_json::Value = serde_json::from_slice(&corpo).unwrap();
    let itens = json["cartorios"].as_array().unwrap();
    assert_eq!(itens.len(), 2, "{json}");
    let primeiro = itens
        .iter()
        .find(|item| item["id"].as_i64() == Some(cartorio))
        .expect("cartório na lista");
    assert_eq!(primeiro["nome"], "Cartorio < 5");
    assert_eq!(primeiro["cns"], "654321");
    assert!(itens.iter().any(|item| item["id"].as_i64() == Some(outro)));

    pool.close().await;
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn cartorio_com_tag_html_e_recusado_com_erro_claro() {
    let (pool, base, nome) = banco_territorio().await;
    semear_matricula(&pool).await;
    let app = app_rls(&pool, &base, &nome).await;
    let (status, corpo) = mutar_como(
        &app,
        &pool,
        ADMIN,
        "/empresa/10/cartorios",
        r#"{"nome":"Cartorio <b>Sintetico</b>","comarca":"Comarca","uf":"PR","cns":"654321"}"#,
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let json: serde_json::Value = serde_json::from_slice(&corpo).unwrap();
    assert_eq!(json["erro"], "nome_com_marcacao", "{json}");
    assert_eq!(contar(&pool, "SELECT count(*) FROM app.cartorio").await, 0);

    pool.close().await;
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn pode_aprovar_da_matricula_vem_do_servidor_por_matricula() {
    let (pool, base, nome) = banco_territorio().await;
    semear_matricula(&pool).await;
    let app = app_rls(&pool, &base, &nome).await;
    let (_, corpo) = mutar_como(&app, &pool, ADMIN, "/empresa/10/cartorios", CARTORIO).await;
    let cartorio = id_de(&corpo, "id");
    let nova = format!(
        r#"{{"cartorio_id":{cartorio},"numero":"M-PERM","perimetro":"Perimetro","area_ha":10,"titularidade":"Titular"}}"#
    );
    let (_, corpo) = mutar_como(&app, &pool, ADMIN, "/fazenda/20/matriculas", &nova).await;
    let matricula = id_de(&corpo, "id");
    let uri = format!("/matricula/{matricula}/pode-aprovar");

    // Quem aprova (Administrador) vê true; quem só vê ou lança vê false; quem não vê a fazenda recebe 404.
    for (pessoa, esperado) in [
        (ADMIN, Some(true)),
        (TECNICO, Some(false)),
        (USUARIO, Some(false)),
    ] {
        let cookie = common::sessao_para(&pool, pessoa).await;
        let (status, corpo) = ler(&app, &uri, Some(&cookie)).await;
        assert_eq!(
            status,
            StatusCode::OK,
            "pessoa {pessoa}: {}",
            String::from_utf8_lossy(&corpo)
        );
        let json: serde_json::Value = serde_json::from_slice(&corpo).unwrap();
        assert_eq!(json["pode_aprovar"], esperado.unwrap(), "{pessoa} {json}");
    }
    for (pessoa, uri_pedido) in [
        (SEM_ACAO, uri.as_str()),
        (ADMIN_OUTRA, uri.as_str()),
        (ADMIN, "/matricula/abc/pode-aprovar"),
    ] {
        let cookie = common::sessao_para(&pool, pessoa).await;
        let (status, corpo) = ler(&app, uri_pedido, Some(&cookie)).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{pessoa} {uri_pedido}");
        assert_eq!(corpo, NAO_ENCONTRADO);
    }
    let (status, corpo) = ler(&app, &uri, None).await;
    assert!(status.is_redirection(), "sem sessão vai ao login: {status}");
    assert!(!String::from_utf8_lossy(&corpo).contains("pode_aprovar"));

    pool.close().await;
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn lista_de_cartorios_nega_sem_permissao_outra_empresa_e_sem_sessao() {
    let (pool, base, nome) = banco_territorio().await;
    semear_matricula(&pool).await;
    let app = app_rls(&pool, &base, &nome).await;
    let (_, corpo) = mutar_como(&app, &pool, ADMIN, "/empresa/10/cartorios", CARTORIO).await;
    let _ = id_de(&corpo, "id");

    // Sem `ver`, de outra empresa e id hostil saem com o mesmo 404 do inexistente.
    for (pessoa, uri) in [
        (SEM_ACAO, "/empresa/10/cartorios"),
        (ADMIN_OUTRA, "/empresa/10/cartorios"),
        (ADMIN, "/empresa/abc/cartorios"),
    ] {
        let cookie = common::sessao_para(&pool, pessoa).await;
        let (status, corpo) = ler(&app, uri, Some(&cookie)).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{pessoa} {uri}");
        assert_eq!(corpo, NAO_ENCONTRADO);
    }
    let (status, corpo) = ler(&app, "/empresa/10/cartorios", None).await;
    assert!(status.is_redirection(), "sem sessão vai ao login: {status}");
    assert!(!String::from_utf8_lossy(&corpo).contains("cartorios"));

    pool.close().await;
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn todos_os_caminhos_de_escrita_de_territorio_recusam_nome_acima_de_200() {
    let (pool, base, nome) = banco_territorio().await;
    semear_acoes(&pool).await;
    let app = app_rls(&pool, &base, &nome).await;
    let longo = "x".repeat(201);
    for (uri, corpo) in [
        ("/empresa/10/renomear", format!(r#"{{"nome":"{longo}"}}"#)),
        ("/empresa/10/fazendas", format!(r#"{{"nome":"{longo}"}}"#)),
        (
            "/fazenda/20/renomear",
            format!(r#"{{"nome":"{longo}","municipio":""}}"#),
        ),
        (
            "/fazenda/20/sub-areas",
            format!(r#"{{"nome":"{longo}","pai_id":null}}"#),
        ),
        ("/sub-area/100/renomear", format!(r#"{{"nome":"{longo}"}}"#)),
    ] {
        let (status, resposta) = mutar_como(&app, &pool, ADMIN, uri, &corpo).await;
        assert_eq!(
            status,
            StatusCode::BAD_REQUEST,
            "{uri}: {}",
            String::from_utf8_lossy(&resposta)
        );
        let json: serde_json::Value = serde_json::from_slice(&resposta).unwrap();
        assert_eq!(json["erro"], "nome_invalido", "{uri}: {json}");
    }
    pool.close().await;
    common::limpar(&base, &nome).await;
}

#[tokio::test]
async fn sub_area_recusa_nivel_acima_de_3_pelo_dominio() {
    let (pool, base, nome) = banco_territorio().await;
    semear_acoes(&pool).await;
    let app = app_rls(&pool, &base, &nome).await;
    // Nível 4: raiz 100 (1) -> 105 (2) -> 106 (3); filha da 106 passaria do nível 3.
    sqlx::raw_sql(
        "INSERT INTO app.sub_area (id, empresa_id, fazenda_id, pai_id, nome, nivel) VALUES
             (105, 10, 20, 100, 'Subarea Nivel Dois', 2),
             (106, 10, 20, 105, 'Subarea Nivel Tres', 3);",
    )
    .execute(&pool)
    .await
    .unwrap();
    let (status, corpo) = mutar_como(
        &app,
        &pool,
        ADMIN,
        "/fazenda/20/sub-areas",
        r#"{"nome":"Subarea Nivel Quatro","pai_id":106}"#,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "{}",
        String::from_utf8_lossy(&corpo)
    );
    let json: serde_json::Value = serde_json::from_slice(&corpo).unwrap();
    assert_eq!(json["erro"], "nivel_maximo", "{json}");
    assert_eq!(
        contar(
            &pool,
            "SELECT count(*) FROM app.sub_area WHERE nome = 'Subarea Nivel Quatro'"
        )
        .await,
        0
    );
    pool.close().await;
    common::limpar(&base, &nome).await;
}
