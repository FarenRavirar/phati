// Auxiliares de convite (spec 021 F2) para os testes web: banco isolado com a pessoa 7 de Administrador da empresa de
// teste, SMTP falso e chamadas à rota `POST /convites`. Dados sintéticos; o papel app de produção (RLS nos pedidos).
use axum::{
    Router,
    body::{Body, to_bytes},
    http::{HeaderMap, Request, StatusCode, header},
    response::Response,
};
use sqlx::PgPool;
use tower::ServiceExt;

use super::banco_apoio::{cargo_base, chave_teste, conceder, empresa};
use super::smtp::{app_com_envio_e_pool, config_para};
use super::{cookie_da, enviar_login, limpar, obter_sessao_inicial};

pub const ORIGEM: &str = "https://exemplo.test";
// Pessoa 7 do banco de login (`common::banco_isolado`): vira Administrador da empresa de teste.
const PESSOA_LOGIN: i64 = 7;

pub struct Cenario {
    pub app: Router,
    pub como_app: PgPool,
    pub superusuario: PgPool,
    pub base: String,
    pub nome: String,
    pub empresa: i64,
    pub fazenda: i64,
    pub cargo_tecnico: i64,
    pub cookie: String,
    pub token: String,
}

// Empresa com a pessoa 7 de Administrador da empresa inteira, uma fazenda e sessão logada. `porta` é o SMTP do envio.
pub async fn cenario(porta: u16) -> Cenario {
    cenario_com_build(porta, None).await
}

/// Cenário com o build de casca (`estatico`) no caminho dado; `cenario` passa `None`.
pub async fn cenario_com_build(porta: u16, estatico: Option<std::path::PathBuf>) -> Cenario {
    let (app, como_app, superusuario, base, nome) =
        app_com_envio_e_pool(config_para(porta), estatico).await;
    let e = empresa(&superusuario).await;
    let admin = cargo_base(&superusuario, e.id, "administrador").await;
    conceder(&superusuario, PESSOA_LOGIN, admin, e.id, None, &[]).await;
    let cargo_tecnico = cargo_base(&superusuario, e.id, "tecnico").await;
    let (cookie, token) = obter_sessao_inicial(&app).await;
    let login = enviar_login(&app, &cookie, &token, "%2Fpainel").await;
    Cenario {
        app,
        como_app,
        superusuario,
        base,
        nome,
        empresa: e.id,
        fazenda: e.fazenda_a,
        cargo_tecnico,
        cookie: cookie_da(login.headers()),
        token,
    }
}

impl Cenario {
    pub async fn fechar(self) {
        self.como_app.close().await;
        self.superusuario.close().await;
        limpar(&self.base, &self.nome).await;
    }

    pub fn corpo(&self, cpf: &str, nome: &str, email: &str) -> String {
        serde_json::json!({
            "nome": nome,
            "email": email,
            "cpf": cpf,
            "cargo_id": self.cargo_tecnico,
            "empresa_id": self.empresa,
            "fazenda_id": self.fazenda,
        })
        .to_string()
    }

    // POST com sessão, token e origem do próprio site: status, cabeçalhos e corpo.
    pub async fn enviar(&self, corpo: &str) -> (StatusCode, HeaderMap, String) {
        let resposta = self
            .app
            .clone()
            .oneshot(pedido(
                Some(&self.cookie),
                Some(&self.token),
                Some(ORIGEM),
                corpo,
            ))
            .await
            .unwrap();
        texto(resposta).await
    }
}

pub fn pedido(
    cookie: Option<&str>,
    token: Option<&str>,
    origem: Option<&str>,
    corpo: &str,
) -> Request<Body> {
    let mut pedido = Request::builder()
        .method("POST")
        .uri("/convites")
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_LENGTH, corpo.len().to_string());
    if let Some(valor) = cookie {
        pedido = pedido.header(header::COOKIE, valor);
    }
    if let Some(origem) = origem {
        pedido = pedido.header(header::ORIGIN, origem);
    }
    if let Some(valor) = token {
        pedido = pedido.header("x-csrf-token", valor);
    }
    pedido.body(Body::from(corpo.to_owned())).unwrap()
}

pub async fn texto(resposta: Response) -> (StatusCode, HeaderMap, String) {
    let status = resposta.status();
    let cabecalhos = resposta.headers().clone();
    let bytes = to_bytes(resposta.into_body(), 64 * 1024).await.unwrap();
    (
        status,
        cabecalhos,
        String::from_utf8_lossy(&bytes).into_owned(),
    )
}

// Pedido com a sessão de `c`, origem do próprio site, corpo vazio (`Content-Length: 0`) e, quando dado, o token CSRF.
pub fn pedido_sem_corpo(
    c: &Cenario,
    metodo: &str,
    uri: &str,
    token: Option<&str>,
) -> Request<Body> {
    let mut pedido = Request::builder()
        .method(metodo)
        .uri(uri)
        .header(header::COOKIE, c.cookie.as_str())
        .header(header::ORIGIN, ORIGEM)
        .header(header::CONTENT_LENGTH, "0");
    if let Some(valor) = token {
        pedido = pedido.header("x-csrf-token", valor);
    }
    pedido.body(Body::empty()).unwrap()
}

pub async fn resposta_de(c: &Cenario, pedido: Request<Body>) -> (StatusCode, HeaderMap, String) {
    texto(c.app.clone().oneshot(pedido).await.unwrap()).await
}

pub async fn convites_do_cpf(pool: &PgPool, cpf: &str) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM app.convite cv JOIN app.pessoa p ON p.id = cv.pessoa_id WHERE p.cpf_busca = $1")
        .bind(chave_teste().busca(cpf))
        .fetch_one(pool)
        .await
        .unwrap()
}

// Pessoa com este CPF, já existente antes do convite.
pub async fn pessoa_existente(pool: &PgPool, cpf: &str) {
    super::nova_pessoa(pool, false, Some(cpf)).await;
}
