#![allow(dead_code)]

#[path = "../../../banco/tests/common.rs"]
pub mod banco_apoio;
pub mod busca;
pub mod convite;
pub mod raster;
pub mod smtp;

pub use banco_apoio::{chave_teste, url_com_banco};

// Cobertura do subprocesso instrumentado: `env_clear` não pode apagar o perfil do cargo-llvm-cov.
pub fn preservar_perfil_std(comando: &mut std::process::Command) {
    banco_apoio::preservar_perfil_std(comando);
}

use argon2::{Argon2, PasswordHasher};
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
};
use banco::migrar;
use std::{
    io::Write,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
};
use time::{Duration, OffsetDateTime};
use tower::ServiceExt;
use tower_sessions::{Expiry, Session};
use tower_sessions_sqlx_store::PostgresStore;

#[derive(Clone)]
pub struct Coletor(Arc<Mutex<Vec<u8>>>);

impl Coletor {
    pub fn novo() -> Self {
        Self(Arc::new(Mutex::new(Vec::new())))
    }

    pub fn texto(&self) -> String {
        String::from_utf8_lossy(&self.0.lock().unwrap()).into_owned()
    }
}

impl Write for Coletor {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

static SEQUENCIA: AtomicU64 = AtomicU64::new(0);
pub const CPF_SINTETICO: &str = "52998224725";
// Mesma senha do hash da semente sintética (banco/seed); a errada serve para o caminho infeliz.
pub const SENHA_SINTETICA: &str = "senha-correta";
pub const SENHA_ERRADA_SINTETICA: &str = "senha-errada";

/// Corpo do POST de login com o CPF sintético. O nome do campo sai de `campo`, não de texto literal.
pub fn corpo_login(senha: &str, destino_codificado: &str) -> String {
    corpo_login_com_cpf(CPF_SINTETICO, senha, destino_codificado)
}

/// Como `corpo_login`, com o CPF do chamador (caso de CPF ausente ou de outra pessoa).
pub fn corpo_login_com_cpf(cpf: &str, senha: &str, destino_codificado: &str) -> String {
    format!(
        "cpf={cpf}&{campo}={senha}&destino={destino_codificado}",
        campo = "senha"
    )
}

async fn banco_migrado(prefixo: &str) -> (sqlx::PgPool, String, String) {
    let base = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    let nome = format!(
        "{prefixo}_{}_{}",
        std::process::id(),
        SEQUENCIA.fetch_add(1, Ordering::Relaxed)
    );
    banco_apoio::criar_banco(&base, &nome).await;
    let url = url_com_banco(&base, &nome);
    let pool = banco::conectar(&url).await.unwrap();
    migrar(&pool).await.unwrap();
    banco_apoio::avancar_sequencias_de_teste(&pool).await;
    (pool, base, nome)
}

pub async fn banco_isolado() -> (sqlx::PgPool, String, String) {
    let (pool, base, nome) = banco_migrado("phati020_login").await;
    let hash = Argon2::default()
        .hash_password(b"senha-correta")
        .unwrap()
        .to_string();
    let chave = chave_teste();
    let cpf_busca = chave.busca(CPF_SINTETICO);
    let cpf_cifrado = chave.cifrar(CPF_SINTETICO).unwrap();
    sqlx::query(
        "INSERT INTO app.pessoa (id, cpf, cpf_busca, cpf_cifrado, senha_hash)
         VALUES (7, $1, $2, $3, $4)",
    )
    .bind(banco::valor_legado(7))
    .bind(cpf_busca)
    .bind(cpf_cifrado)
    .bind(hash)
    .execute(&pool)
    .await
    .unwrap();
    (pool, base, nome)
}

pub async fn limpar(base: &str, nome: &str) {
    banco_apoio::limpar_banco(base, nome).await;
}

/// Concede à pessoa 33 (usuário sem categoria) perfil técnico e categoria `pesquisa` apenas na
/// sub-área 101, com um atributo restrito na feição 91 dessa sub-área.
pub async fn inserir_concessao_local_e_restrito(pool: &sqlx::PgPool) {
    sqlx::query(
        "INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id)
         VALUES (68, 33, 10, 20, 101, 42)",
    )
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app.concessao_categoria (concessao_id, categoria) VALUES (68, 'pesquisa')",
    )
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app.valor_atributo
             (id, empresa_id, fazenda_id, sub_area_id, feicao_id, chave, valor, origem,
              unidade, fonte, data_referencia, metodo, situacao, ressalva, restrito, oculto, categoria)
         VALUES (222, 10, 20, 101, 91, 'restrito_local', 'segredo-local', 'medicao',
                 '%', 'Fonte sintetica', DATE '2026-01-15', 'campo', 'vigente', 'Dado sintetico.',
                 true, false, 'pesquisa')",
    )
    .execute(pool)
    .await
    .unwrap();
}

/// Espera alguma conexão do banco do teste ficar bloqueada por trava, para intercalar escrita
/// concorrente entre a leitura do perfil e a dos atributos.
pub async fn esperar_bloqueio_de_trava(pool: &sqlx::PgPool) {
    for _ in 0..100 {
        let esperando: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'",
        )
        .fetch_one(pool)
        .await
        .unwrap();
        if esperando > 0 {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("nenhuma consulta ficou aguardando a trava");
}

const FIXTURE_CATALOGO_SQL: &str = r#"
        INSERT INTO app.rls_segredo (segredo) VALUES (gen_random_bytes(32)) ON CONFLICT DO NOTHING;
        INSERT INTO app.empresa (id, nome) VALUES (10, 'Empresa Sintetica'), (11, 'Outra Empresa Sintetica');
        INSERT INTO app.fazenda (id, empresa_id, nome, area_ha, municipio) VALUES
            (20, 10, 'Fazenda Sintetica A', 0, 'Municipio Sintetico'),
            (21, 10, 'Fazenda Sintetica B', NULL, NULL),
            (22, 11, 'Fazenda Sintetica C', 12.5, 'Outro Municipio');
        INSERT INTO app.pessoa (id, cpf, senha_hash) VALUES
            (30, 'removido:30', 'hash'), (31, 'removido:31', 'hash'), (32, 'removido:32', 'hash'),
            (33, 'removido:33', 'hash'), (34, 'removido:34', 'hash'), (35, 'removido:35', 'hash'),
            (36, 'removido:36', 'hash'), (37, 'removido:37', 'hash');
        INSERT INTO app.cargo (id, empresa_id, nome, nivel, base) VALUES
            (40, 10, 'Administrador Sintetico', 4, 'administrador'),
            (41, 10, 'Curador Sintetico', 3, 'curador'),
            (42, 10, 'Tecnico Sintetico', 2, 'tecnico'),
            (43, 10, 'Usuario Sintetico', 1, 'usuario'),
            (44, 10, 'Sem Ver Sintetico', 2, 'tecnico'),
            (45, 11, 'Administrador Outra Sintetico', 4, 'administrador');
        INSERT INTO app.cargo_permissao (cargo_id, permissao_id) VALUES
            (40, 1), (41, 1), (42, 1), (43, 1), (45, 1);
        INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id) VALUES
            (60, 30, 10, 20, NULL, 40), (61, 31, 10, 20, NULL, 41),
            (62, 32, 10, 20, NULL, 42), (63, 33, 10, 20, NULL, 43),
            (64, 34, 10, 20, NULL, 43), (65, 36, 11, 22, NULL, 45),
            (66, 37, 10, 20, NULL, 44), (67, 30, 10, 21, NULL, 40);
        INSERT INTO app.concessao_categoria (concessao_id, categoria) VALUES (62, 'pesquisa'), (64, 'pesquisa');
        INSERT INTO app.sub_area (id, empresa_id, fazenda_id, pai_id, nome, nivel) VALUES
            (100, 10, 20, NULL, 'Subarea Sintetica Raiz', 1), (101, 10, 20, 100, 'Subarea Sintetica Filha', 2),
            (102, 10, 20, 101, 'Subarea Sintetica Neta', 3), (103, 10, 20, 101, 'Subarea Sintetica Sobrinha', 3),
            (104, 10, 21, NULL, 'Subarea Sintetica B', 1);
        INSERT INTO app.camada (id, empresa_id, fazenda_id, nome, ordem) VALUES
            (70, 10, 20, 'Camada Sintetica A', 1), (71, 10, 20, 'Camada Sintetica B', 2),
            (72, 10, 21, 'Camada Sintetica C', 1), (73, 11, 22, 'Camada Sintetica D', 1);
        INSERT INTO app.versao_camada (id, empresa_id, fazenda_id, camada_id, vigente, autor_envio_pessoa_id) VALUES
            (80, 10, 20, 70, true, 33), (81, 10, 20, 71, true, 33),
            (82, 10, 21, 72, true, 33), (83, 11, 22, 73, true, 36),
            (84, 10, 20, 70, false, 33);
        INSERT INTO app.feicao (id, empresa_id, fazenda_id, sub_area_id, versao_id, geometria, chave) VALUES
            (90, 10, 20, 100, 80, ST_GeomFromText('POLYGON((-47.1 -15.1,-46.9 -15.1,-46.9 -14.9,-47.1 -14.9,-47.1 -15.1))',4326), 'feicao-a'),
            (91, 10, 20, 101, 81, ST_GeomFromText('LINESTRING(-47.05 -15.05,-46.95 -14.95)',4326), 'feicao-b'),
            (92, 10, 21, 104, 82, ST_GeomFromText('POINT(-48 -16)',4326), 'feicao-c'),
            (93, 11, 22, NULL, 83, ST_GeomFromText('POINT(-49 -17)',4326), 'feicao-d'),
            (94, 10, 20, 100, 84, ST_GeomFromText('POINT(-47 -15)',4326), 'feicao-nao-vigente');
        INSERT INTO app.valor_atributo (id, empresa_id, fazenda_id, sub_area_id, feicao_id, chave, valor, origem, unidade, fonte, data_referencia, metodo, situacao, ressalva, restrito, oculto, categoria) VALUES
            (200, 10, 20, 100, 90, 'argila', '32', 'medicao', '%', 'Fonte sintetica', DATE '2026-01-15', 'campo', 'vigente', 'Dado sintetico.', false, false, NULL),
            (201, 10, 20, 100, 90, 'restrito', 'segredo-restrito', 'medicao', '%', 'Fonte sintetica', DATE '2026-01-15', 'campo', 'vigente', 'Dado sintetico.', true, false, 'pesquisa'),
            (202, 10, 20, 100, 90, 'oculto', 'segredo-oculto', 'medicao', '%', 'Fonte sintetica', DATE '2026-01-15', 'campo', 'vigente', 'Dado sintetico.', false, true, 'pesquisa'),
            (203, 10, 20, 101, 91, 'acidez', '5.8', 'estimativa', 'pH', 'Fonte sintetica', DATE '2026-01-15', 'Interpolacao sintetica', 'vigente', 'Dado sintetico.', false, false, NULL),
            (204, 10, 20, 101, 91, 'declividade', NULL, 'estimativa', '%', 'Fonte sintetica', DATE '2026-01-15', 'Interpolacao sintetica', 'em analise', 'Dado sintetico ausente.', false, false, NULL),
            (205, 10, 20, 101, 91, 'zero', '0', 'medicao', '%', 'Fonte sintetica', DATE '2026-01-15', 'campo', 'vigente', 'Dado sintetico.', false, false, NULL),
            (206, 10, 20, 100, 94, 'nao_vigente', '999', 'medicao', '%', 'Fonte sintetica', DATE '2026-01-15', 'campo', 'vigente', 'Dado sintetico.', false, false, NULL),
            (207, 10, 21, 104, 92, 'argila', '10', 'medicao', '%', 'Fonte sintetica', DATE '2026-01-15', 'campo', 'vigente', 'Dado sintetico.', false, false, NULL),
            (208, 11, 22, NULL, 93, 'argila', '20', 'medicao', '%', 'Fonte sintetica', DATE '2026-01-15', 'campo', 'vigente', 'Dado sintetico.', false, false, NULL);
        INSERT INTO app.alerta_estudo (id, empresa_id, fazenda_id, sub_area_id, versao_id, tipo, geometria, estado, motivo, visibilidade, autor_envio_pessoa_id) VALUES
            (50, 10, 20, 100, 80, 'lacuna', ST_GeomFromText('POINT(-47 -15)',4326), 'aberto', 'Lacuna sintetica de leitura', 'leitura', 30),
            (51, 10, 20, 100, 80, 'sobreposicao', ST_GeomFromText('POINT(-47 -15)',4326), 'aberto', 'Detalhe tecnico sintetico', 'detalhe_tecnico', 33);
    "#;

/// Banco descartável com o catálogo sintético de teste da Fase 3: empresa 10/11, fazendas 20/21/22,
/// perfis Administrador/Curador/Técnico/Usuário, camadas sobrepostas, atributos restrito/oculto,
/// valor ausente/zero e alertas de leitura e detalhe técnico.
pub async fn banco_catalogo_isolado() -> (sqlx::PgPool, String, String) {
    let (pool, base, nome) = banco_migrado("phati020_catalogo").await;
    sqlx::raw_sql(FIXTURE_CATALOGO_SQL)
        .execute(&pool)
        .await
        .unwrap();
    (pool, base, nome)
}

pub async fn sessao_para(pool: &sqlx::PgPool, pessoa_id: i64) -> String {
    let store = Arc::new(PostgresStore::new(pool.clone()));
    let session = Session::new(
        None,
        store,
        Some(Expiry::OnInactivity(Duration::minutes(30))),
    );
    session.insert("pessoa_id", pessoa_id).await.unwrap();
    session
        .insert("entrada_em", OffsetDateTime::now_utc())
        .await
        .unwrap();
    session.save().await.unwrap();
    format!("phati_sessao={}", session.id().unwrap())
}

pub async fn app_catalogo(pool: &sqlx::PgPool) -> Router {
    let segredo = banco_apoio::segredo(pool).await;
    web::roteador_com_segredo(
        pool.clone(),
        chave_teste(),
        "https://exemplo.test",
        false,
        segredo,
    )
}

pub async fn abrir_entrar(app: &Router) -> (String, String, String) {
    abrir_entrar_em(app, "/entrar").await
}

// T5.9.1: o login é a casca do SvelteKit; o token CSRF e a sessão saem de `GET /entrar` com `Accept: application/json`.
pub async fn abrir_entrar_em(app: &Router, uri: &str) -> (String, String, String) {
    let entrada = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(uri)
                .header(header::ACCEPT, "application/json")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let cookie = cookie_da(entrada.headers());
    let corpo = to_bytes(entrada.into_body(), 128 * 1024).await.unwrap();
    let json = String::from_utf8(corpo.to_vec()).unwrap();
    let token = token_do_json(&json);
    (cookie, token, json)
}

pub async fn obter_sessao_inicial(app: &Router) -> (String, String) {
    let (cookie, token, _) = abrir_entrar(app).await;
    (cookie, token)
}

pub fn pedido_login(cookie: &str, token: &str, corpo: &str) -> Request<Body> {
    Request::builder()
        .method("POST")
        .uri("/entrar")
        .header(header::ORIGIN, "https://exemplo.test")
        .header("x-csrf-token", token)
        .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
        .header(header::CONTENT_LENGTH, corpo.len().to_string())
        .header(header::COOKIE, cookie)
        .body(Body::from(corpo.to_owned()))
        .unwrap()
}

pub async fn enviar_login(
    app: &Router,
    cookie: &str,
    token: &str,
    destino_corpo: &str,
) -> axum::response::Response {
    let corpo = corpo_login(SENHA_SINTETICA, destino_corpo);
    app.clone()
        .oneshot(pedido_login(cookie, token, &corpo))
        .await
        .unwrap()
}

pub fn pedido_sair(cookie: &str, token: Option<&str>, origem: Option<&str>) -> Request<Body> {
    let mut pedido = Request::builder()
        .method("POST")
        .uri("/sair")
        .header(header::CONTENT_LENGTH, "0")
        .header(header::COOKIE, cookie);
    if let Some(origem) = origem {
        pedido = pedido.header(header::ORIGIN, origem);
    }
    if let Some(valor) = token {
        pedido = pedido.header("x-csrf-token", valor);
    }
    pedido.body(Body::empty()).unwrap()
}

pub async fn enviar_sair(
    app: &Router,
    cookie: &str,
    token: Option<&str>,
) -> axum::response::Response {
    app.clone()
        .oneshot(pedido_sair(cookie, token, Some("https://exemplo.test")))
        .await
        .unwrap()
}

pub async fn status_painel(app: &Router, cookie: &str) -> StatusCode {
    app.clone()
        .oneshot(
            Request::builder()
                .uri("/painel")
                .header(header::COOKIE, cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap()
        .status()
}

pub fn cookie_da(headers: &axum::http::HeaderMap) -> String {
    headers[header::SET_COOKIE]
        .to_str()
        .unwrap()
        .split(';')
        .next()
        .unwrap()
        .to_owned()
}

pub fn token_do_json(texto: &str) -> String {
    let valor: serde_json::Value = serde_json::from_str(texto).unwrap();
    valor["csrf_token"].as_str().unwrap().to_owned()
}

// Pessoa nova, cargo e contagem de CPF: as mesmas de `banco_apoio` (o mesmo arquivo de `crates/banco/tests/common.rs`).
pub use banco_apoio::nova_pessoa;
