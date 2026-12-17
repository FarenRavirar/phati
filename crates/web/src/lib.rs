pub mod catalogo;
pub mod log_global;
pub mod login;

use async_trait::async_trait;
use axum::{
    Form, Router,
    body::Body,
    extract::{DefaultBodyLimit, OriginalUri, Query, Request, State},
    http::{HeaderValue, Method, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Redirect, Response},
    routing::{get, post},
};
use axum_tower_sessions_csrf::{TOKEN_HEADER, get_or_create_token};
use banco::ChaveCpf;
use login::{ResultadoLogin, autenticar};
use serde::Deserialize;
use sqlx::PgPool;
use time::{Duration, OffsetDateTime};
use tower_sessions::cookie::SameSite;
use tower_sessions::session::{Id, Record};
use tower_sessions::{
    ExpiredDeletion, Expiry, Session, SessionManagerLayer, SessionStore, session_store,
};
use tower_sessions_sqlx_store::PostgresStore;

pub(crate) const SESSAO_PESSOA: &str = "pessoa_id";
const SESSAO_ENTRADA: &str = "entrada_em";
const LIMITE_CORPO: u64 = 64 * 1024;
// Busca de 100 caracteres escapada em percent-encoding cabe em 1200 bytes; 2048 cobre o path_and_query apoiado.
const LIMITE_DESTINO: usize = 2048;
pub const INTERVALO_LIMPEZA_SESSOES: std::time::Duration = std::time::Duration::from_secs(60);

pub fn agendar_limpeza_sessoes(
    pool: PgPool,
    intervalo: std::time::Duration,
) -> tokio::task::JoinHandle<()> {
    let store = PostgresStore::new(pool);
    tokio::spawn(async move {
        loop {
            match store.clone().continuously_delete_expired(intervalo).await {
                Ok(()) => break,
                Err(erro) => {
                    tracing::error!(erro = %erro, "falha ao remover sessões vencidas");
                    tokio::time::sleep(intervalo).await;
                }
            }
        }
    })
}

#[derive(Clone)]
pub struct EstadoWeb {
    pub pool: PgPool,
    pub chave_cpf: ChaveCpf,
    pub origem_publica: String,
    pub confiar_proxy: bool,
    pub segredo_rls: Vec<u8>,
}

#[derive(Debug, Deserialize)]
pub struct EntradaLogin {
    pub cpf: String,
    pub senha: String,
    #[serde(default)]
    pub destino: String,
}

#[derive(Debug, Deserialize, Default)]
struct ConsultaEntrada {
    aviso: Option<String>,
    proximo: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
struct ConsultaPainel {
    busca: Option<String>,
}

// Distingue criação de renovação: `save` só atualiza uma sessão que ainda existe no store, enquanto `create`
// (sessão nova ou `cycle_id`) continua inserindo. Assim um GET que carregou a sessão antes do logout não recria o id.
#[derive(Clone, Debug)]
pub struct ArmazemSessao {
    store: PostgresStore,
    pool: PgPool,
}

impl ArmazemSessao {
    pub fn new(pool: PgPool) -> Self {
        Self {
            store: PostgresStore::new(pool.clone()),
            pool,
        }
    }
}

#[async_trait]
impl SessionStore for ArmazemSessao {
    async fn create(&self, record: &mut Record) -> session_store::Result<()> {
        self.store.create(record).await
    }

    async fn save(&self, record: &Record) -> session_store::Result<()> {
        // Diferente do upsert do store SQLx, a renovação só atualiza a linha ainda existente.
        let data = rmp_serde::to_vec(record)
            .map_err(|erro| session_store::Error::Encode(erro.to_string()))?;
        sqlx::query("UPDATE tower_sessions.session SET data = $1, expiry_date = $2 WHERE id = $3")
            .bind(data)
            .bind(record.expiry_date)
            .bind(record.id.to_string())
            .execute(&self.pool)
            .await
            .map_err(|erro| session_store::Error::Backend(erro.to_string()))?;
        Ok(())
    }

    async fn load(&self, session_id: &Id) -> session_store::Result<Option<Record>> {
        self.store.load(session_id).await
    }

    async fn delete(&self, session_id: &Id) -> session_store::Result<()> {
        self.store.delete(session_id).await
    }
}

fn segredo_rls_do_ambiente_com(
    ler: impl FnOnce(&str) -> Result<String, std::env::VarError>,
) -> Vec<u8> {
    ler(banco::VARIAVEL_SEGREDO_RLS)
        .ok()
        .and_then(|texto| banco::segredo_rls_de_texto(&texto))
        .unwrap_or_default()
}

fn segredo_rls_do_ambiente() -> Vec<u8> {
    segredo_rls_do_ambiente_com(|nome| std::env::var(nome))
}

pub fn roteador(
    pool: PgPool,
    chave_cpf: ChaveCpf,
    origem_publica: impl Into<String>,
    confiar_proxy: bool,
) -> Router {
    roteador_com_segredo(
        pool,
        chave_cpf,
        origem_publica,
        confiar_proxy,
        segredo_rls_do_ambiente(),
    )
}

pub fn roteador_com_segredo(
    pool: PgPool,
    chave_cpf: ChaveCpf,
    origem_publica: impl Into<String>,
    confiar_proxy: bool,
    segredo_rls: Vec<u8>,
) -> Router {
    let estado = EstadoWeb {
        pool,
        chave_cpf,
        origem_publica: origem_publica.into(),
        confiar_proxy,
        segredo_rls,
    };
    let store = ArmazemSessao::new(estado.pool.clone());
    let sessoes = SessionManagerLayer::new(store)
        .with_name("phati_sessao")
        .with_http_only(true)
        .with_secure(true)
        .with_same_site(SameSite::Lax)
        .with_expiry(Expiry::OnInactivity(Duration::minutes(30)))
        // Sem always_save o tower-sessions 0.15 só grava sessão modificada; a leitura não renova a inatividade.
        .with_always_save(true);

    Router::new()
        .route("/saude", get(saude))
        .route("/entrar", get(entrar).post(entrar_post))
        .route("/painel", get(painel))
        .route("/sair", post(sair))
        .route("/fazendas", get(catalogo::listar_fazendas))
        .route(
            "/empresa/{empresa_id}/fazenda/{fazenda_id}/catalogo",
            get(catalogo::catalogo_da_fazenda),
        )
        .route(
            "/empresa/{empresa_id}/fazenda/{fazenda_id}/arvore",
            get(catalogo::arvore_de_subareas),
        )
        .route(
            "/empresa/{empresa_id}/fazenda/{fazenda_id}/camadas.geojson",
            get(catalogo::camadas_geojson),
        )
        .with_state(estado.clone())
        .layer(middleware::from_fn_with_state(estado.clone(), cabecalhos))
        .layer(middleware::from_fn_with_state(estado, proteger_mutacao))
        .layer(DefaultBodyLimit::max(LIMITE_CORPO as usize))
        .layer(sessoes)
}

pub async fn saude(State(estado): State<EstadoWeb>) -> impl IntoResponse {
    match sqlx::query_scalar::<_, i32>("SELECT 1")
        .fetch_one(&estado.pool)
        .await
    {
        Ok(1) => (StatusCode::OK, "ok"),
        _ => (StatusCode::SERVICE_UNAVAILABLE, "indisponivel"),
    }
}

async fn entrar(
    Query(consulta): Query<ConsultaEntrada>,
    axum::Extension(nonce): axum::Extension<String>,
    session: Session,
) -> Response {
    let token = match get_or_create_token(&session).await {
        Ok(token) => token,
        Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
        format!(
            "<style nonce=\"{nonce}\"></style><main><h1>Entrar</h1>{}<p id=\"erro-login\" role=\"alert\" aria-live=\"polite\"></p><form method=post action=/entrar><label for=\"cpf\">CPF</label><input id=\"cpf\" name=\"cpf\"><label for=\"senha\">Senha</label><input id=\"senha\" name=\"senha\" type=password><input type=hidden name=destino value=\"{}\"><input type=hidden name=csrf_token value=\"{token}\"><button>Entrar</button></form><script nonce=\"{nonce}\">document.querySelector('form').addEventListener('submit',async(event)=>{{event.preventDefault();const form=event.currentTarget;const mensagem=document.getElementById('erro-login');mensagem.textContent='';try{{const resposta=await fetch(form.action,{{method:'POST',body:new URLSearchParams(new FormData(form)),headers:{{'x-csrf-token':form.elements.csrf_token.value,Accept:'application/json'}}}});if(resposta.ok){{const resultado=await resposta.json();if(resultado.autenticado===true&&typeof resultado.destino==='string'){{window.location.assign(resultado.destino);return;}}mensagem.textContent='Não foi possível entrar. Tente novamente.';return;}}mensagem.textContent=resposta.status===401?'CPF ou senha inválidos.':resposta.status===503?'Serviço indisponível. Tente novamente.':'Não foi possível entrar. Tente novamente.';}}catch(_erro){{mensagem.textContent='Falha de conexão. Tente novamente.';}}}});</script></main>",
            if consulta.aviso.as_deref() == Some("sessao_expirada") {
                "<p>Sua sessão expirou.</p>"
            } else {
                ""
            },
            html_atributo(consulta.proximo.as_deref().unwrap_or("/painel"))
        ),
    )
        .into_response()
}

async fn entrar_post(
    State(estado): State<EstadoWeb>,
    session: Session,
    headers: axum::http::HeaderMap,
    Form(entrada): Form<EntradaLogin>,
) -> Response {
    if entrada.cpf.len() > 32 || entrada.senha.len() > 256 || entrada.destino.len() > LIMITE_DESTINO
    {
        return StatusCode::BAD_REQUEST.into_response();
    }
    logar_tentativa_login(&entrada, &headers);
    let resultado = match autenticar(
        &estado.pool,
        &estado.chave_cpf,
        &entrada.cpf,
        &entrada.senha,
    )
    .await
    {
        Ok(resultado) => resultado,
        Err(erro) => {
            logar_falha_login(&entrada, &headers, &erro);
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        }
    };
    match resultado {
        ResultadoLogin::Sucesso { pessoa_id } => {
            if session.cycle_id().await.is_err()
                || session.insert(SESSAO_PESSOA, pessoa_id).await.is_err()
                || session
                    .insert(SESSAO_ENTRADA, OffsetDateTime::now_utc())
                    .await
                    .is_err()
            {
                return StatusCode::SERVICE_UNAVAILABLE.into_response();
            }
            let destino = destino_interna(&entrada.destino);
            if pede_json(&headers) {
                return (
                    StatusCode::OK,
                    axum::Json(serde_json::json!({
                        "autenticado": true,
                        "destino": destino,
                    })),
                )
                    .into_response();
            }
            Redirect::to(&destino).into_response()
        }
        ResultadoLogin::ContaBloqueada { .. }
        | ResultadoLogin::CredenciaisInvalidas
        | ResultadoLogin::CpfInvalido => StatusCode::UNAUTHORIZED.into_response(),
    }
}

fn cabecalhos_sensiveis(headers: &axum::http::HeaderMap) -> (&str, &str, &str) {
    let token = headers
        .get("x-csrf-token")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let cookie = headers
        .get(header::COOKIE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let chave_api = headers
        .get("x-api-key")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    (token, cookie, chave_api)
}

// A camada global redige os valores sensíveis antes de qualquer formatação de log.
fn logar_tentativa_login(entrada: &EntradaLogin, headers: &axum::http::HeaderMap) {
    let (token, cookie, chave_api) = cabecalhos_sensiveis(headers);
    #[rustfmt::skip]
    tracing::info!(cpf = %entrada.cpf, senha = %entrada.senha, token = %token, cookie = %cookie, chave_api = %chave_api, "tentativa de login");
}

fn logar_falha_login(
    entrada: &EntradaLogin,
    headers: &axum::http::HeaderMap,
    erro: &login::ErroLogin,
) {
    let (token, cookie, chave_api) = cabecalhos_sensiveis(headers);
    #[rustfmt::skip]
    tracing::error!(cpf = %entrada.cpf, senha = %entrada.senha, token = %token, cookie = %cookie, chave_api = %chave_api, erro = %erro, "falha ao autenticar");
}

async fn painel(OriginalUri(uri): OriginalUri, session: Session) -> Response {
    if !sessao_valida(&session).await {
        let destino = uri
            .path_and_query()
            .map(ToString::to_string)
            .unwrap_or_else(|| "/painel".to_owned());
        return Redirect::to(&format!(
            "/entrar?aviso=sessao_expirada&proximo={}",
            percent_encode(&destino)
        ))
        .into_response();
    }
    if !busca_valida(uri.query()) {
        return StatusCode::BAD_REQUEST.into_response();
    }
    (StatusCode::OK, "painel").into_response()
}

fn percent_encoding_valida(texto: &str) -> bool {
    let bytes = texto.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len()
                || !bytes[i + 1].is_ascii_hexdigit()
                || !bytes[i + 2].is_ascii_hexdigit()
            {
                return false;
            }
            i += 3;
        } else {
            i += 1;
        }
    }
    true
}

// Id de URL é inteiro positivo decimal, sem NUL e com o mesmo teto de tamanho da busca (R16).
pub fn id_url_valido(bruto: &str) -> Option<i64> {
    if bruto.is_empty() || bruto.len() > 100 || bruto.contains('\0') {
        return None;
    }
    if !bruto.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    bruto.parse::<i64>().ok().filter(|id| *id > 0)
}

fn busca_valida(query: Option<&str>) -> bool {
    let Some(query) = query else {
        return true;
    };
    if !percent_encoding_valida(query) {
        return false;
    }
    let Ok(consulta) = serde_urlencoded::from_str::<ConsultaPainel>(query) else {
        return false;
    };
    consulta
        .busca
        .is_none_or(|busca| !busca.contains('\0') && busca.chars().count() <= 100)
}

async fn sair(session: Session) -> Response {
    if session.flush().await.is_err() {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    Redirect::to("/entrar").into_response()
}

pub(crate) async fn sessao_valida(session: &Session) -> bool {
    let Ok(Some(pessoa_id)) = session.get::<i64>(SESSAO_PESSOA).await else {
        return false;
    };
    let Ok(Some(entrada)) = session.get::<OffsetDateTime>(SESSAO_ENTRADA).await else {
        return false;
    };
    pessoa_id > 0 && dentro_teto_absoluto(entrada, OffsetDateTime::now_utc())
}

fn dentro_teto_absoluto(entrada: OffsetDateTime, agora: OffsetDateTime) -> bool {
    agora - entrada <= Duration::hours(12)
}

fn pede_json(headers: &axum::http::HeaderMap) -> bool {
    headers
        .get(header::ACCEPT)
        .and_then(|valor| valor.to_str().ok())
        .is_some_and(|valor| {
            valor
                .split(',')
                .any(|parte| parte.trim().eq_ignore_ascii_case("application/json"))
        })
}

fn destino_interna(destino: &str) -> String {
    if destino.starts_with('/')
        && !destino.starts_with("//")
        && !destino.contains('\\')
        && !destino.chars().any(char::is_control)
    {
        destino.to_owned()
    } else {
        "/painel".to_owned()
    }
}

pub(crate) fn percent_encode(valor: &str) -> String {
    valor
        .bytes()
        .flat_map(|byte| match byte {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'-'
            | b'_'
            | b'.'
            | b'~'
            | b'/'
            | b'?'
            | b'=' => {
                vec![byte as char]
            }
            _ => format!("%{byte:02X}").chars().collect(),
        })
        .collect()
}

fn html_atributo(valor: &str) -> String {
    valor
        .chars()
        .flat_map(|caractere| match caractere {
            '&' => "&amp;".chars().collect(),
            '"' => "&quot;".chars().collect(),
            '<' => "&lt;".chars().collect(),
            '>' => "&gt;".chars().collect(),
            _ => vec![caractere],
        })
        .collect()
}

fn resposta_login(uri: &axum::http::Uri) -> Response {
    let destino = uri
        .path_and_query()
        .map(ToString::to_string)
        .unwrap_or_else(|| "/".to_owned());
    let mut resposta = StatusCode::FOUND.into_response();
    let local = format!(
        "/entrar?aviso=sessao_expirada&proximo={}",
        percent_encode(&destino)
    );
    if let Ok(valor) = HeaderValue::from_str(&local) {
        resposta.headers_mut().insert(header::LOCATION, valor);
    }
    resposta
}

fn rota_somente_leitura(caminho: &str) -> bool {
    caminho == "/fazendas"
        || (caminho.starts_with("/empresa/")
            && (caminho.ends_with("/catalogo")
                || caminho.ends_with("/arvore")
                || caminho.ends_with("/camadas.geojson")))
}

async fn proteger_mutacao(
    State(estado): State<EstadoWeb>,
    session: Session,
    request: Request,
    next: Next,
) -> Response {
    if matches!(
        request.method(),
        &Method::POST | &Method::PUT | &Method::PATCH | &Method::DELETE
    ) && !rota_somente_leitura(request.uri().path())
    {
        let Some(comprimento) = request.headers().get(header::CONTENT_LENGTH) else {
            return StatusCode::LENGTH_REQUIRED.into_response();
        };
        let Ok(comprimento) = comprimento
            .to_str()
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .ok_or(())
        else {
            return StatusCode::BAD_REQUEST.into_response();
        };
        if comprimento > LIMITE_CORPO {
            return StatusCode::PAYLOAD_TOO_LARGE.into_response();
        }
        let Some(origem) = request
            .headers()
            .get(header::ORIGIN)
            .and_then(|v| v.to_str().ok())
        else {
            return StatusCode::FORBIDDEN.into_response();
        };
        if origem != estado.origem_publica {
            return StatusCode::FORBIDDEN.into_response();
        }
        let Ok(token) = get_or_create_token(&session).await else {
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        };
        let Some(recebido) = request
            .headers()
            .get(TOKEN_HEADER)
            .and_then(|v| v.to_str().ok())
        else {
            return StatusCode::FORBIDDEN.into_response();
        };
        if !comparacao_constante(recebido.as_bytes(), token.as_bytes()) {
            return StatusCode::FORBIDDEN.into_response();
        }
    }
    next.run(request).await
}

fn comparacao_constante(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len()
        && a.iter()
            .zip(b)
            .fold(0u8, |acumulador, (x, y)| acumulador | (x ^ y))
            == 0
}

async fn cabecalhos(
    State(estado): State<EstadoWeb>,
    mut request: Request<Body>,
    next: Next,
) -> Response {
    let proxy_proto = request
        .headers()
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let proxy_https = proxy_proto
        .as_deref()
        .is_some_and(|v| v.eq_ignore_ascii_case("https"));
    let nonce = axum_tower_sessions_csrf::generate_token();
    if estado.confiar_proxy
        && proxy_proto.is_some()
        && request.uri().path() != "/saude"
        && !proxy_https
    {
        let caminho = request
            .uri()
            .path_and_query()
            .map(ToString::to_string)
            .unwrap_or_else(|| "/".to_owned());
        let destino = format!("{}{}", estado.origem_publica.trim_end_matches('/'), caminho);
        return Redirect::temporary(&destino).into_response();
    }
    request.extensions_mut().insert(nonce.clone());
    let mut resposta = next.run(request).await;
    let csp = format!(
        "default-src 'self'; script-src 'self' 'nonce-{nonce}'; style-src 'self' 'nonce-{nonce}'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'; img-src 'self' data:"
    );
    let cabecalhos = resposta.headers_mut();
    cabecalhos.insert(
        "content-security-policy",
        HeaderValue::from_str(&csp).expect("nonce ASCII"),
    );
    cabecalhos.insert("x-frame-options", HeaderValue::from_static("DENY"));
    cabecalhos.insert("referrer-policy", HeaderValue::from_static("same-origin"));
    cabecalhos.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    if estado.confiar_proxy && proxy_https {
        cabecalhos.insert(
            "strict-transport-security",
            HeaderValue::from_static("max-age=2592000; includeSubDomains"),
        );
    }
    resposta
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn segredo_rls_do_ambiente_aceita_so_valor_canonico() {
        let ausente = segredo_rls_do_ambiente_com(|_| Err(std::env::VarError::NotPresent));
        assert!(ausente.is_empty());
        let vazio = segredo_rls_do_ambiente_com(|_| Ok(String::new()));
        assert!(vazio.is_empty());
        let invalido = segredo_rls_do_ambiente_com(|_| Ok("curto".to_owned()));
        assert!(invalido.is_empty());
        let valido = segredo_rls_do_ambiente_com(|nome| {
            assert_eq!(nome, banco::VARIAVEL_SEGREDO_RLS);
            Ok("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=".to_owned())
        });
        assert_eq!(valido, vec![0u8; 32]);
    }

    #[test]
    fn teto_absoluto_recusa_doze_horas_e_um_segundo() {
        let entrada = OffsetDateTime::UNIX_EPOCH;
        assert!(dentro_teto_absoluto(entrada, entrada + Duration::hours(12)));
        assert!(!dentro_teto_absoluto(
            entrada,
            entrada + Duration::hours(12) + Duration::seconds(1)
        ));
    }

    #[test]
    fn destino_externo_cai_no_painel() {
        assert_eq!(destino_interna("https://externo.exemplo/"), "/painel");
        assert_eq!(destino_interna("//externo.exemplo/"), "/painel");
        assert_eq!(destino_interna("/fazenda/7"), "/fazenda/7");
    }

    #[test]
    fn busca_tem_limite_de_cem_caracteres_e_rejeita_nul() {
        assert!(busca_valida(Some("busca=")));
        assert!(busca_valida(Some(&format!("busca={}", "a".repeat(100)))));
        assert!(!busca_valida(Some(&format!("busca={}", "a".repeat(101)))));
        assert!(!busca_valida(Some("busca=%00")));
        assert!(!busca_valida(Some("busca=%")));
        assert!(!busca_valida(Some("busca=%0")));
        assert!(!busca_valida(Some("busca=%GG")));
        assert!(busca_valida(Some("busca=%41")));
    }

    #[test]
    fn id_de_url_aceita_so_inteiro_positivo_no_limite() {
        assert_eq!(id_url_valido("1"), Some(1));
        assert_eq!(id_url_valido("9223372036854775807"), Some(i64::MAX));
        let mut hostis = vec![
            "".to_owned(),
            "0".to_owned(),
            "-1".to_owned(),
            "+1".to_owned(),
            "1.5".to_owned(),
            "1e3".to_owned(),
            "9".repeat(30),
            "9".repeat(100),
            "7\0".to_owned(),
            "%3Cscript%3E".to_owned(),
            " 7".to_owned(),
        ];
        hostis.extend(["9".repeat(101), "9".repeat(100) + "\0"]);
        for hostil in hostis {
            assert_eq!(id_url_valido(&hostil), None, "id hostil {hostil:?}");
        }
    }
}
