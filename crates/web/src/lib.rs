pub mod busca;
mod cargos;
pub mod catalogo;
mod concessoes;
pub mod contrato;
mod convidar;
mod convite_opcoes;
mod convites_enviados;
mod criar_empresa;
pub mod envio;
mod esqueci;
mod estatico;
pub mod fazenda;
pub mod log_global;
pub mod login;
mod pessoas;
mod pessoas_redefinir;
pub mod raster;
mod redefinicao;
mod redefinir;
mod responder_convite;
pub mod subarea;
mod territorio_escrita;
mod trocar_senha;

use async_trait::async_trait;
use axum::{
    Form, Router,
    body::Body,
    extract::{DefaultBodyLimit, OriginalUri, Request, State},
    http::{HeaderValue, Method, StatusCode, Uri, header},
    middleware::{self, Next},
    response::{IntoResponse, Redirect, Response},
    routing::{delete, get, post},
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
/// Pessoa com senha temporária vigente: a sessão só passa pela troca. Vem do banco a cada carga (`ArmazemSessao::load`).
pub(crate) const SESSAO_DEVE_TROCAR: &str = "deve_trocar_senha";
const LIMITE_CORPO: u64 = 64 * 1024;
// Busca de 100 caracteres escapada em percent-encoding cabe em 1200 bytes; 2048 cobre o path_and_query apoiado.
const LIMITE_DESTINO: usize = 2048;
pub const INTERVALO_LIMPEZA_SESSOES: std::time::Duration = std::time::Duration::from_secs(60);
pub const VARIAVEL_MAPA_GOOGLE_ATIVO: &str = "PHATI_MAPA_FUNDO_GOOGLE_ATIVO";
pub const VARIAVEL_MAPA_GOOGLE_TILES_ORIGEM: &str = "PHATI_MAPA_GOOGLE_TILES_ORIGEM";
pub const VARIAVEL_MAPA_GOOGLE_CHAVE: &str = "PHATI_MAPA_GOOGLE_CHAVE";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConfiguracaoCspMapa {
    pub fundo_google_ativo: bool,
    pub origem_tiles: Option<String>,
    pub chave_google: String,
}

impl ConfiguracaoCspMapa {
    pub fn do_ambiente() -> Self {
        let ativo = std::env::var(VARIAVEL_MAPA_GOOGLE_ATIVO).is_ok_and(|valor| valor == "1");
        let origem_tiles = std::env::var(VARIAVEL_MAPA_GOOGLE_TILES_ORIGEM)
            .ok()
            .and_then(|valor| origem_tiles_valida(&valor));
        let chave_google = if ativo {
            std::env::var(VARIAVEL_MAPA_GOOGLE_CHAVE)
                .unwrap_or_default()
                .trim()
                .to_owned()
        } else {
            String::new()
        };
        Self {
            fundo_google_ativo: ativo,
            origem_tiles,
            chave_google,
        }
    }

    pub fn nova(fundo_google_ativo: bool, origem_tiles: Option<&str>) -> Self {
        Self {
            fundo_google_ativo,
            origem_tiles: origem_tiles.and_then(origem_tiles_valida),
            chave_google: String::new(),
        }
    }

    pub fn nova_com_chave(
        fundo_google_ativo: bool,
        origem_tiles: Option<&str>,
        chave_google: &str,
    ) -> Self {
        Self {
            fundo_google_ativo,
            origem_tiles: origem_tiles.and_then(origem_tiles_valida),
            chave_google: if fundo_google_ativo {
                chave_google.trim().to_owned()
            } else {
                String::new()
            },
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CabecalhosCsp {
    pub politica: String,
    pub politica_referenciador: &'static str,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PoliticaMapa;

pub fn marcar_resposta_mapa(mut resposta: Response) -> Response {
    resposta.extensions_mut().insert(PoliticaMapa);
    resposta
}

/// Resposta com dado de uma pessoa (busca, coordenada, catálogo): o navegador revalida (`no-cache`) e o
/// `Vary: Cookie` impede que cache compartilhado sirva a resposta a outra pessoa. Padrão único de catálogo,
/// busca e tile; não repetir os dois cabeçalhos à mão.
pub fn marcar_resposta_privada(mut resposta: Response) -> Response {
    resposta.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, no-cache"),
    );
    resposta
        .headers_mut()
        .insert(header::VARY, HeaderValue::from_static("Cookie"));
    resposta
}

/// Páginas e rotas de identidade desta fatia (início, login, senha, sair e painel). Sai com `no-store` como o
/// `never_cache` do Django (`servidor/projeto/paginas_acesso.py:34,76`; `paginas.py:10`). Lista única, usada só por
/// `sem_cache_identidade`.
const ROTAS_IDENTIDADE: &[&str] = &[
    "/",
    "/entrar",
    "/esqueci-senha",
    "/redefinir-senha",
    "/redefinir-senha/confirmar",
    "/sair",
    "/painel",
    "/trocar-senha",
    "/empresas",
    "/empresas/pode-criar",
    "/convites",
    "/convites-enviados",
    "/pessoas",
    "/cargos",
    "/permissoes-cargo",
    "/categorias-dado",
];

/// Caminho canônico para a comparação: sem barra final e sem `/index.html` de uma pasta (`/esqueci-senha/` e
/// `/redefinir-senha/index.html` são a mesma página que o `servir` do build entrega). O `/index.html` da raiz não
/// vira `/`: é o arquivo do build, não a página de identidade (estatico.rs, `private, no-cache`).
fn caminho_de_identidade(caminho: &str) -> &str {
    let sem_index = match caminho.strip_suffix("/index.html") {
        Some(pasta) if !pasta.is_empty() => pasta,
        _ => caminho,
    };
    let sem_barra = sem_index.trim_end_matches('/');
    if sem_barra.is_empty() { "/" } else { sem_barra }
}

/// Forma canônica do caminho para a comparação de identidade: decodifica `%XX` (como o `ServeDir`, `/%65ntrar` é
/// `/entrar`) e colapsa barras repetidas e segmentos `.` (`//entrar/` e `/./entrar/` são `/entrar`). Sequência que não é
/// `%` seguido de dois hexadecimais fica como está (crate `percent-encoding`, já no Cargo.lock).
fn caminho_canonico(bruto: &str) -> String {
    let decodificado = percent_encoding::percent_decode_str(bruto).decode_utf8_lossy();
    let segmentos: Vec<&str> = decodificado
        .split('/')
        .filter(|segmento| !segmento.is_empty() && *segmento != ".")
        .collect();
    format!("/{}", segmentos.join("/"))
}

/// Página de erro que troca a resposta original mantém o `no-store` dela (a troca não pode perder a política de identidade).
fn com_no_store_da(original: &axum::http::HeaderMap, mut nova: Response) -> Response {
    if original
        .get(header::CACHE_CONTROL)
        .is_some_and(|valor| valor == "no-store")
    {
        nova.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    nova
}

#[cfg(test)]
mod testes_no_store_de_identidade {
    use super::{caminho_canonico, com_no_store_da};
    use axum::body::Body;
    use axum::http::{HeaderMap, HeaderValue, Response, StatusCode, header};

    #[test]
    fn caminho_com_percent_encoding_decodifica_como_o_servedir() {
        assert_eq!(caminho_canonico("/%65ntrar"), "/entrar");
        assert_eq!(caminho_canonico("/%65sq%75eci-senha/"), "/esqueci-senha");
        assert_eq!(caminho_canonico("/a%2Fb"), "/a/b");
        assert_eq!(caminho_canonico("/%C3%A9"), "/é");
    }

    #[test]
    fn barras_repetidas_e_segmento_ponto_viram_o_caminho_limpo() {
        assert_eq!(caminho_canonico("//entrar/"), "/entrar");
        assert_eq!(caminho_canonico("/./entrar/"), "/entrar");
        assert_eq!(caminho_canonico("/%2F%2Fentrar"), "/entrar");
        assert_eq!(
            caminho_canonico("/redefinir-senha/./index.html"),
            "/redefinir-senha/index.html"
        );
    }

    #[test]
    fn sequencia_que_nao_e_percent_hex_fica_como_esta() {
        // Negativos: `%` sem dois dígitos, `%` no fim, dígito inválido e sinal `+` depois do `%` não são decodificados.
        assert_eq!(caminho_canonico("/100%"), "/100%");
        assert_eq!(caminho_canonico("/%4"), "/%4");
        assert_eq!(caminho_canonico("/%zz"), "/%zz");
        assert_eq!(caminho_canonico("/%+5"), "/%+5");
        assert_eq!(caminho_canonico("/"), "/");
    }

    #[test]
    fn troca_de_pagina_mantem_no_store_so_quando_a_original_tinha() {
        let mut com_no_store = HeaderMap::new();
        com_no_store.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        let mut privada = HeaderMap::new();
        privada.insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("private, no-cache"),
        );

        // A página de erro nova sai com o cache privado do próprio molde.
        let nova = || {
            Response::builder()
                .status(StatusCode::NOT_FOUND)
                .header(header::CACHE_CONTROL, "private, no-cache")
                .body(Body::empty())
                .unwrap()
        };
        // Caso feliz: a original de identidade (no-store) passa para a página de erro.
        assert_eq!(
            com_no_store_da(&com_no_store, nova()).headers()[header::CACHE_CONTROL],
            "no-store"
        );
        // Negativo: fora da identidade a página nova mantém o próprio cache privado.
        assert_eq!(
            com_no_store_da(&privada, nova()).headers()[header::CACHE_CONTROL],
            "private, no-cache"
        );
        assert_eq!(
            com_no_store_da(&HeaderMap::new(), nova()).headers()[header::CACHE_CONTROL],
            "private, no-cache"
        );
    }
}

/// Rota de identidade pela forma canônica do caminho (uma só checagem, usada pelas duas camadas de `no-store`).
fn e_rota_de_identidade(uri: &axum::http::Uri) -> bool {
    let canonico = caminho_canonico(uri.path());
    let caminho = caminho_de_identidade(&canonico);
    // Todas as rotas de convite são de identidade, inclusive o id que não é número (que responde 404).
    caminho.starts_with("/convites/")
        || caminho.starts_with("/convites-enviados/")
        || caminho.starts_with("/cargos/")
        || caminho.starts_with("/categorias-dado/")
        || caminho.starts_with("/pessoas/")
        || ROTAS_IDENTIDADE.contains(&caminho)
}

/// Camada mais interna do roteador (depois das rotas e do fallback do build): sobrescreve o cabeçalho de cache das
/// páginas de identidade, inclusive o `private, no-cache` da casca do build. As negativas de CSRF e o limite de corpo
/// saem antes desta camada e ficam como estão: a página "Formulário vencido" segue `private, no-cache` (paginas_erro).
/// Camada de dentro: sobrescreve o cache de tudo que sai de uma rota de identidade (inclusive a casca do build).
async fn sem_cache_identidade(request: Request, next: Next) -> Response {
    let identidade = e_rota_de_identidade(request.uri());
    let mut resposta = next.run(request).await;
    if identidade {
        resposta
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    resposta
}

pub fn cabecalhos_csp(
    rota_mapa: bool,
    nonce: &str,
    configuracao: &ConfiguracaoCspMapa,
) -> CabecalhosCsp {
    let origem_tiles = (rota_mapa && configuracao.fundo_google_ativo)
        .then_some(configuracao.origem_tiles.as_deref())
        .flatten();
    let mut img_src = "'self' data:".to_owned();
    if rota_mapa {
        img_src.push_str(" blob:");
    }
    if let Some(origem) = origem_tiles {
        img_src.push(' ');
        img_src.push_str(origem);
    }
    let connect_src = origem_tiles.map(|origem| format!("; connect-src 'self' {origem}"));
    // Sem 'wasm-unsafe-eval': o mapa é SvelteKit/MapLibre, sem módulo wasm (a ponte saiu no T5.9.1).
    CabecalhosCsp {
        politica: format!(
            "default-src 'self'; script-src 'self' 'nonce-{nonce}'; style-src 'self' 'nonce-{nonce}'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'; img-src {img_src}{}",
            connect_src.as_deref().unwrap_or("")
        ),
        politica_referenciador: if origem_tiles.is_some() {
            "strict-origin-when-cross-origin"
        } else {
            "same-origin"
        },
    }
}

fn origem_tiles_valida(valor: &str) -> Option<String> {
    let valor = valor.trim_end_matches('/');
    let uri = valor.parse::<Uri>().ok()?;
    if uri.scheme_str() != Some("https")
        || uri.host().is_none()
        || (uri.path() != "" && uri.path() != "/")
        || uri.query().is_some()
        || uri.authority()?.as_str().contains('@')
    {
        return None;
    }
    Some(valor.to_owned())
}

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
    pub configuracao_csp_mapa: ConfiguracaoCspMapa,
    /// Raiz privada dos rasters (`CAMADAS_DIR`). `None` = não configurada: a rota de tile responde 500.
    pub camadas_dir: Option<std::path::PathBuf>,
    /// Vagas de leitura GDAL (tile e consulta pontual). Sem vaga, a leitura responde 503 `ocupado`.
    pub leitura_raster: std::sync::Arc<tokio::sync::Semaphore>,
    /// Build do SvelteKit (`PHATI_WEB_ESTATICO`). `None` = não configurado: login e mapa respondem 503.
    pub estatico: Option<estatico::Estatico>,
    /// Canal de e-mail (`PHATI_EMAIL_*`). `None` = desligado: o POST de esqueci a senha responde 503.
    pub envio: Option<envio::ConfigEmail>,
}

#[derive(Debug, Deserialize)]
pub struct EntradaLogin {
    pub cpf: String,
    pub senha: String,
    #[serde(default)]
    pub destino: String,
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
        let Some(mut registro) = self.store.load(session_id).await? else {
            return Ok(None);
        };
        // Troca de senha depois do login derruba a sessão anterior (Django `definir_senha`, `_encerrar_credenciais_antigas`).
        let pessoa = registro
            .data
            .get(SESSAO_PESSOA)
            .and_then(|valor| valor.as_i64());
        let entrada = registro
            .data
            .get(SESSAO_ENTRADA)
            .and_then(|valor| serde_json::from_value::<OffsetDateTime>(valor.clone()).ok());
        let mut deve_trocar = false;
        if let (Some(pessoa), Some(entrada)) = (pessoa, entrada) {
            // A flag vem do banco a cada carga (spec 021 F3): a troca que a zera vale na próxima requisição.
            let linha: Option<(Option<f64>, bool)> = sqlx::query_as(
                "SELECT EXTRACT(EPOCH FROM senha_alterada_em)::float8, deve_trocar_senha FROM app.pessoa WHERE id = $1",
            )
            .bind(pessoa)
            .fetch_optional(&self.pool)
            .await
            .map_err(|erro| session_store::Error::Backend(erro.to_string()))?;
            let (trocada, trocar) = linha.unwrap_or((None, false));
            let entrada_em = entrada.unix_timestamp_nanos() as f64 / 1e9;
            if trocada.is_some_and(|momento| momento > entrada_em) {
                return Ok(None);
            }
            deve_trocar = trocar;
        }
        if deve_trocar {
            registro
                .data
                .insert(SESSAO_DEVE_TROCAR.to_owned(), serde_json::Value::Bool(true));
        } else {
            registro.data.remove(SESSAO_DEVE_TROCAR);
        }
        Ok(Some(registro))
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

fn sessao_segura_da_origem(origem_publica: &str) -> bool {
    let Ok(uri) = origem_publica.parse::<Uri>() else {
        return true;
    };
    let local = uri.host().is_some_and(|host| {
        let host = host.trim_start_matches('[').trim_end_matches(']');
        host.eq_ignore_ascii_case("localhost")
            || host.eq_ignore_ascii_case("127.0.0.1")
            || host == "::1"
    });
    !(uri.scheme_str() == Some("http") && local)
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

#[allow(clippy::too_many_lines)]
pub fn roteador_com_segredo(
    pool: PgPool,
    chave_cpf: ChaveCpf,
    origem_publica: impl Into<String>,
    confiar_proxy: bool,
    segredo_rls: Vec<u8>,
) -> Router {
    roteador_com_camadas(
        pool,
        chave_cpf,
        origem_publica,
        confiar_proxy,
        segredo_rls,
        std::env::var_os("CAMADAS_DIR").map(std::path::PathBuf::from),
        std::env::var_os("PHATI_WEB_ESTATICO").map(std::path::PathBuf::from),
    )
}

/// Roteador com a raiz de rasters explícita (testes e composição). `roteador_com_segredo` lê `CAMADAS_DIR`.
/// O limite de leituras GDAL é o de produção (`LIMITE_LEITURA_RASTER`); testes de saturação usam
/// `roteador_com_leituras`.
pub fn roteador_com_camadas(
    pool: PgPool,
    chave_cpf: ChaveCpf,
    origem_publica: impl Into<String>,
    confiar_proxy: bool,
    segredo_rls: Vec<u8>,
    camadas_dir: Option<std::path::PathBuf>,
    estatico: Option<std::path::PathBuf>,
) -> Router {
    roteador_com_leituras(
        pool,
        chave_cpf,
        origem_publica,
        confiar_proxy,
        segredo_rls,
        camadas_dir,
        raster::LIMITE_LEITURA_RASTER,
        estatico,
    )
}

/// Igual a `roteador_com_camadas`, com o limite de leituras GDAL simultâneas explícito. Com `0`, toda leitura
/// raster responde 503 `ocupado` (testes de saturação).
#[allow(clippy::too_many_arguments)]
pub fn roteador_com_leituras(
    pool: PgPool,
    chave_cpf: ChaveCpf,
    origem_publica: impl Into<String>,
    confiar_proxy: bool,
    segredo_rls: Vec<u8>,
    camadas_dir: Option<std::path::PathBuf>,
    limite_leituras: usize,
    estatico: Option<std::path::PathBuf>,
) -> Router {
    roteador_com_mapa(
        pool,
        chave_cpf,
        origem_publica,
        confiar_proxy,
        segredo_rls,
        camadas_dir,
        limite_leituras,
        estatico,
        ConfiguracaoCspMapa::do_ambiente(),
    )
}

/// Igual a `roteador_com_leituras`, com a configuração do mapa (fundo Google e origem de tiles) explícita:
/// os testes de `fundo_google` ligam e desligam o fundo sem mutar o ambiente do processo.
#[allow(clippy::too_many_arguments)]
pub fn roteador_com_mapa(
    pool: PgPool,
    chave_cpf: ChaveCpf,
    origem_publica: impl Into<String>,
    confiar_proxy: bool,
    segredo_rls: Vec<u8>,
    camadas_dir: Option<std::path::PathBuf>,
    limite_leituras: usize,
    estatico: Option<std::path::PathBuf>,
    configuracao_csp_mapa: ConfiguracaoCspMapa,
) -> Router {
    roteador_com_envio(
        pool,
        chave_cpf,
        origem_publica,
        confiar_proxy,
        segredo_rls,
        camadas_dir,
        limite_leituras,
        estatico,
        configuracao_csp_mapa,
        envio::ConfigEmail::do_ambiente(),
    )
}

/// Igual a `roteador_com_mapa`, com o canal de e-mail explícito (testes do envio do link usam um SMTP falso local).
#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
pub fn roteador_com_envio(
    pool: PgPool,
    chave_cpf: ChaveCpf,
    origem_publica: impl Into<String>,
    confiar_proxy: bool,
    segredo_rls: Vec<u8>,
    camadas_dir: Option<std::path::PathBuf>,
    limite_leituras: usize,
    estatico: Option<std::path::PathBuf>,
    configuracao_csp_mapa: ConfiguracaoCspMapa,
    envio: Option<envio::ConfigEmail>,
) -> Router {
    let estado = EstadoWeb {
        pool,
        chave_cpf,
        origem_publica: origem_publica.into(),
        confiar_proxy,
        segredo_rls,
        configuracao_csp_mapa,
        camadas_dir,
        leitura_raster: std::sync::Arc::new(tokio::sync::Semaphore::new(limite_leituras)),
        estatico: estatico.map(estatico::Estatico::novo),
        envio,
    };
    let store = ArmazemSessao::new(estado.pool.clone());
    let sessao_segura = sessao_segura_da_origem(&estado.origem_publica);
    let sessoes = SessionManagerLayer::new(store)
        .with_name("phati_sessao")
        .with_http_only(true)
        .with_secure(sessao_segura)
        .with_same_site(SameSite::Lax)
        .with_expiry(Expiry::OnInactivity(Duration::minutes(30)))
        // Sem always_save o tower-sessions 0.15 só grava sessão modificada; a leitura não renova a inatividade.
        .with_always_save(true);

    let rotas = Router::new()
        .route("/", get(inicio))
        .route("/saude", get(saude))
        .route("/entrar", get(entrar).post(entrar_post))
        .route(
            "/esqueci-senha",
            get(esqueci::get_esqueci).post(esqueci::post_esqueci),
        )
        .route("/redefinir-senha", get(redefinir::get_redefinir))
        .route(
            "/redefinir-senha/confirmar",
            post(redefinir::post_confirmar),
        )
        .route("/painel", get(painel))
        .route(
            "/trocar-senha",
            get(trocar_senha::get_trocar).post(trocar_senha::post_trocar),
        )
        .route(
            "/trocar-senha/",
            get(trocar_senha::get_trocar).post(trocar_senha::post_trocar),
        )
        .route("/sair", post(sair))
        .route(
            "/empresa/{empresa_id}/pessoas/{pessoa_id}/redefinir-senha",
            post(pessoas_redefinir::redefinir_senha),
        )
        .route("/empresas", post(criar_empresa::criar))
        .route("/empresas/pode-criar", get(criar_empresa::pode_criar))
        .route(
            "/empresa/{empresa_id}/renomear",
            post(territorio_escrita::renomear_empresa),
        )
        .route(
            "/empresa/{empresa_id}/fazendas",
            post(territorio_escrita::criar_fazenda),
        )
        .route(
            "/fazenda/{fazenda_id}/renomear",
            post(territorio_escrita::renomear_fazenda),
        )
        .route(
            "/fazenda/{fazenda_id}/sub-areas",
            post(territorio_escrita::criar_sub_area),
        )
        .route(
            "/sub-area/{sub_area_id}/renomear",
            post(territorio_escrita::renomear_sub_area),
        )
        .route(
            "/empresa/{empresa_id}/arquivar",
            get(pagina_gestao).post(territorio_escrita::arquivar_empresa),
        )
        .route(
            "/empresa/{empresa_id}/desarquivar",
            get(pagina_gestao).post(territorio_escrita::desarquivar_empresa),
        )
        .route(
            "/empresa/{empresa_id}/arquivar/dados",
            get(territorio_escrita::confirmar_arquivar_empresa),
        )
        .route(
            "/empresa/{empresa_id}/desarquivar/dados",
            get(territorio_escrita::confirmar_desarquivar_empresa),
        )
        .route(
            "/fazenda/{fazenda_id}/arquivar",
            post(territorio_escrita::arquivar_fazenda),
        )
        .route(
            "/fazenda/{fazenda_id}/desarquivar",
            post(territorio_escrita::desarquivar_fazenda),
        )
        .route(
            "/fazenda/{fazenda_id}/arquivar/dados",
            get(territorio_escrita::confirmar_arquivar_fazenda),
        )
        .route(
            "/fazenda/{fazenda_id}/desarquivar/dados",
            get(territorio_escrita::confirmar_desarquivar_fazenda),
        )
        .route(
            "/sub-area/{sub_area_id}/arquivar",
            post(territorio_escrita::arquivar_sub_area),
        )
        .route(
            "/sub-area/{sub_area_id}/desarquivar",
            post(territorio_escrita::desarquivar_sub_area),
        )
        .route(
            "/sub-area/{sub_area_id}/arquivar/dados",
            get(territorio_escrita::confirmar_arquivar_sub_area),
        )
        .route(
            "/sub-area/{sub_area_id}/desarquivar/dados",
            get(territorio_escrita::confirmar_desarquivar_sub_area),
        )
        .route(
            "/empresa/{empresa_id}/cartorios",
            get(territorio_escrita::listar_cartorios).post(territorio_escrita::cadastrar_cartorio),
        )
        .route(
            "/fazenda/{fazenda_id}/matriculas",
            post(territorio_escrita::lancar_matricula),
        )
        .route(
            "/matricula/{matricula_id}/pode-aprovar",
            get(territorio_escrita::pode_aprovar),
        )
        .route(
            "/matricula/{matricula_id}/versoes",
            post(territorio_escrita::ajustar_perimetro),
        )
        .route(
            "/matricula/{matricula_id}/vigencia",
            post(territorio_escrita::tornar_vigente),
        )
        .route(
            "/convites",
            get(responder_convite::listar).post(convidar::convidar),
        )
        .route(
            "/convites/{convite_id}/aceitar",
            post(responder_convite::aceitar),
        )
        .route(
            "/convites/{convite_id}/recusar",
            post(responder_convite::recusar),
        )
        .route(
            "/cargos",
            get(cargos::listar_cargos).post(cargos::criar_cargo),
        )
        .route("/cargos/{cargo_id}", get(cargos::detalhar_cargo))
        .route("/cargos/{cargo_id}/alterar", post(cargos::alterar_cargo))
        .route("/permissoes-cargo", get(cargos::catalogo_permissoes))
        .route(
            "/categorias-dado",
            get(cargos::listar_categorias).post(cargos::criar_categoria),
        )
        .route(
            "/categorias-dado/{categoria_id}/renomear",
            post(cargos::renomear_categoria),
        )
        .route(
            "/categorias-dado/{categoria_id}/arquivar",
            post(cargos::arquivar_categoria),
        )
        .route(
            "/categorias-dado/{categoria_id}/desarquivar",
            post(cargos::desarquivar_categoria),
        )
        .route("/pessoas", get(pessoas::listar))
        .route("/pessoas/", get(pessoas::listar))
        .route("/pessoas/convidar", get(pagina_convidar))
        .route("/pessoas/convidar/", get(pagina_convidar))
        .route("/pessoas/convites", get(pagina_convites))
        .route("/pessoas/convites/", get(pagina_convites))
        .route("/empresas/nova", get(pagina_empresa_nova))
        .route("/empresas/nova/", get(pagina_empresa_nova))
        .route(
            "/pessoas/{pessoa_id}/concessoes",
            post(concessoes::conceder),
        )
        .route(
            "/pessoas/{pessoa_id}/concessoes/{concessao_id}/revogar",
            get(concessoes::confirmar_revogacao).post(concessoes::revogar),
        )
        .route("/convites/opcoes", get(convite_opcoes::opcoes))
        .route("/convites-enviados", get(convites_enviados::listar))
        .route(
            "/convites-enviados/{convite_id}",
            delete(convites_enviados::cancelar),
        )
        .route(
            "/convites-enviados/{convite_id}/reenviar",
            post(convites_enviados::reenviar),
        )
        .route("/fazendas", get(catalogo::listar_fazendas))
        .route("/escopo", get(catalogo::escopo))
        .route("/empresa/{empresa_id}/cargos", get(pagina_gestao))
        .route("/empresa/{empresa_id}/cargos/", get(pagina_gestao))
        .route(
            "/empresa/{empresa_id}/categorias-de-dado",
            get(pagina_gestao),
        )
        // Páginas SPA de território (spec 022, Fase 7) e camadas pendentes (spec 023): mesma casca e barreira de sessão.
        .route("/lista-fazendas", get(pagina_gestao))
        .route("/arquivadas", get(pagina_gestao))
        .route("/arquivadas/dados", get(catalogo::arquivadas_dados))
        .route("/empresa/{empresa_id}/editar", get(pagina_gestao))
        .route("/empresa/{empresa_id}/nova-fazenda", get(pagina_gestao))
        .route("/empresa/{empresa_id}/novo-cartorio", get(pagina_gestao))
        .route(
            "/empresa/{empresa_id}/fazenda/{fazenda_id}/arquivar",
            get(pagina_gestao),
        )
        .route(
            "/empresa/{empresa_id}/fazenda/{fazenda_id}/desarquivar",
            get(pagina_gestao),
        )
        .route(
            "/empresa/{empresa_id}/fazenda/{fazenda_id}/sub-area/{sub_area_id}/arquivar",
            get(pagina_gestao),
        )
        .route(
            "/empresa/{empresa_id}/fazenda/{fazenda_id}/sub-area/{sub_area_id}/desarquivar",
            get(pagina_gestao),
        )
        .route(
            "/empresa/{empresa_id}/fazenda/{fazenda_id}/renomear",
            get(pagina_gestao),
        )
        .route(
            "/empresa/{empresa_id}/fazenda/{fazenda_id}/nova-sub-area",
            get(pagina_gestao),
        )
        .route(
            "/empresa/{empresa_id}/fazenda/{fazenda_id}/lancar-matricula",
            get(pagina_gestao),
        )
        .route(
            "/empresa/{empresa_id}/fazenda/{fazenda_id}/camadas-pendentes",
            get(pagina_gestao),
        )
        .route(
            "/empresa/{empresa_id}/fazenda/{fazenda_id}/sub-area/{sub_area_id}/renomear",
            get(pagina_gestao),
        )
        .route("/matricula/{matricula_id}/ajustar", get(pagina_gestao))
        .route(
            "/matricula/{matricula_id}/tornar-vigente",
            get(pagina_gestao),
        )
        .route(
            "/empresa/{empresa_id}/categorias-de-dado/",
            get(pagina_gestao),
        )
        .route(
            "/empresa/{empresa_id}/fazenda/{fazenda_id}",
            get(fazenda::pagina),
        )
        .route(
            "/empresa/{empresa_id}/fazenda/{fazenda_id}/sub-area/{sub_area_id}",
            get(subarea::pagina),
        )
        .route(
            "/empresa/{empresa_id}/fazenda/{fazenda_id}/sub-area/{sub_area_id}/dados",
            get(subarea::dados),
        )
        .route(
            "/empresa/{empresa_id}/fazenda/{fazenda_id}/area/{area_id}",
            get(subarea::ficha),
        )
        .route(
            "/empresa/{empresa_id}/fazenda/{fazenda_id}/catalogo",
            get(catalogo::catalogo_da_fazenda),
        )
        .route(
            "/empresa/{empresa_id}/fazenda/{fazenda_id}/pendencias-camadas",
            get(catalogo::pendencias_de_camadas),
        )
        .route(
            "/empresa/{empresa_id}/fazenda/{fazenda_id}/arvore",
            get(catalogo::arvore_de_subareas),
        )
        .route(
            "/empresa/{empresa_id}/fazenda/{fazenda_id}/camadas.geojson",
            get(catalogo::camadas_geojson),
        )
        .route(
            "/empresa/{empresa_id}/fazenda/{fazenda_id}/raster/{raster_id}/tile/{z}/{x}/{y}",
            get(raster::tile),
        )
        .route("/empresa/{empresa_id}/busca", get(busca::buscar_imoveis))
        .route(
            "/empresa/{empresa_id}/fazenda/{fazenda_id}/busca",
            get(busca::buscar_na_fazenda),
        )
        .route(
            "/empresa/{empresa_id}/fazenda/{fazenda_id}/coordenada",
            get(busca::buscar_coordenada),
        );
    // Build do SvelteKit (`PHATI_WEB_ESTATICO`) só como fallback: nenhuma rota da API é sobreposta.
    let rotas = match estado.estatico.clone() {
        Some(estatico) => rotas.fallback(move |request: Request<Body>| {
            let estatico = estatico.clone();
            async move { estatico.servir(request).await }
        }),
        None => rotas,
    };
    rotas
        .with_state(estado.clone())
        // Mais interna de todas: pega rotas e fallback do build, e as camadas de fora (CSRF, cabeçalhos) não passam por ela.
        .layer(middleware::from_fn(sem_cache_identidade))
        // Antes de `cabecalhos` (camada de dentro): a casca de erro recebe a política CSP do próprio HTML.
        .layer(middleware::from_fn_with_state(
            estado.clone(),
            paginas_de_erro,
        ))
        // `proteger_mutacao` fica de dentro de `cabecalhos`: a página "Formulário vencido" (403 de CSRF) sai com a política de cabeçalhos.
        .layer(middleware::from_fn_with_state(
            estado.clone(),
            proteger_mutacao,
        ))
        // Dentro de `cabecalhos` (a recusa da troca, 403 ou redirecionamento, sai com a política CSP) e da sessão
        // (lê a flag). Uma só barreira da troca.
        .layer(middleware::from_fn(bloquear_troca_obrigatoria))
        .layer(middleware::from_fn_with_state(estado, cabecalhos))
        .layer(DefaultBodyLimit::max(LIMITE_CORPO as usize))
        .layer(sessoes)
        // Mais externa: pega o que sai fora do roteador (erro da sessão no banco, por exemplo), sem cabeçalho de cache.
        // Não sobrescreve o que já tem: a página "Formulário vencido" segue `private, no-cache` (paginas_erro.rs).
        .layer(middleware::from_fn(no_store_sem_cabecalho_em_identidade))
}

/// Caminhos que a pessoa com senha temporária ainda alcança (Django `exige_entrada` e `_ROTAS_DA_TROCA`): a troca, a
/// saída, o login e a saúde, e as páginas públicas de redefinição (esqueci e redefinir, com a confirmação), que o Django
/// nunca barra (`paginas_autenticadas.py:70-95`; spec 021 T3.2). Os arquivos do build (`/_app/`) também passam, por serem
/// estáticos sem dado. A rota de Administrador que redefine senha de outra pessoa não está aqui: segue barrada.
const CAMINHOS_DA_TROCA: [&str; 7] = [
    "/trocar-senha",
    "/sair",
    "/entrar",
    "/saude",
    "/esqueci-senha",
    "/redefinir-senha",
    "/redefinir-senha/confirmar",
];

/// Barreira única da troca obrigatória (spec 021 F3): com a flag da sessão, só passam os caminhos de `CAMINHOS_DA_TROCA`
/// e os arquivos do build. O resto responde 403 em pedido de JSON ou de escrita, e manda GET de página para a troca.
async fn bloquear_troca_obrigatoria(session: Session, request: Request, next: Next) -> Response {
    let deve_trocar = match flag_da_troca(session.get::<bool>(SESSAO_DEVE_TROCAR).await) {
        Ok(deve) => deve,
        Err(resposta) => return resposta,
    };
    if !deve_trocar {
        return next.run(request).await;
    }
    let canonico = caminho_canonico(request.uri().path());
    let pagina = caminho_de_identidade(&canonico);
    let leitura = matches!(request.method(), &Method::GET | &Method::HEAD);
    let estatico = leitura
        && canonico.starts_with("/_app/")
        && !canonico.split('/').any(|parte| parte == "..");
    if CAMINHOS_DA_TROCA.contains(&pagina) || estatico {
        return next.run(request).await;
    }
    if !leitura || pede_json(request.headers()) {
        return (
            StatusCode::FORBIDDEN,
            axum::Json(serde_json::json!({ "detalhe": "troca_de_senha_obrigatoria" })),
        )
            .into_response();
    }
    let destino = request
        .uri()
        .path_and_query()
        .map(ToString::to_string)
        .unwrap_or_else(|| "/".to_owned());
    Redirect::to(&format!(
        "/trocar-senha?proximo={}",
        percent_encode(&destino)
    ))
    .into_response()
}

async fn no_store_sem_cabecalho_em_identidade(request: Request, next: Next) -> Response {
    let identidade = e_rota_de_identidade(request.uri());
    let mut resposta = next.run(request).await;
    if identidade && !resposta.headers().contains_key(header::CACHE_CONTROL) {
        resposta
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    resposta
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
    State(estado): State<EstadoWeb>,
    session: Session,
    headers: axum::http::HeaderMap,
) -> Response {
    let token = match get_or_create_token(&session).await {
        Ok(token) => token,
        Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    // O login é a casca do SvelteKit (`web/src/routes/entrar`); o token CSRF vai por JSON, como o SvelteKit pede.
    if pede_json(&headers) {
        return (
            StatusCode::OK,
            axum::Json(contrato::TokenCsrf { csrf_token: token }),
        )
            .into_response();
    }
    casca_do_build(&estado, "/entrar/index.html").await
}

/// Casca HTML do build (`PHATI_WEB_ESTATICO`) para uma rota que checa a sessão antes. Sem build: 503 `indisponivel`.
pub(crate) async fn casca_do_build(estado: &EstadoWeb, caminho: &str) -> Response {
    let casca = match estado.estatico.as_ref() {
        Some(estatico) => estatico.html(caminho).await,
        None => None,
    };
    match casca {
        Some(resposta) => resposta,
        None => (StatusCode::SERVICE_UNAVAILABLE, "indisponivel").into_response(),
    }
}

/// `/`: com sessão, a tela de início (casca com o seletor de escopo); sem sessão, o login. Nunca vira a casca sem
/// checar a sessão, por isso `/inicio/index.html` fica fora do `servir`.
async fn inicio(State(estado): State<EstadoWeb>, session: Session) -> Response {
    if !sessao_valida(&session).await {
        // Sem `proximo`, o login cai em /painel; a raiz leva o usuário de volta ao início.
        return Redirect::to("/entrar?proximo=/").into_response();
    }
    casca_do_build(&estado, "/inicio/index.html").await
}

/// Páginas SPA autenticadas: o servidor só entrega a casca depois de validar a sessão. A rota com barra final também
/// entra (`trailingSlash = always` do SvelteKit); o `servir` direto desses HTML continua bloqueado (`estatico.rs`).
async fn pagina_do_build(
    estado: &EstadoWeb,
    uri: &Uri,
    session: &Session,
    caminho: &str,
) -> Response {
    if !sessao_valida(session).await {
        let destino = uri
            .path_and_query()
            .map(ToString::to_string)
            .unwrap_or_else(|| "/painel".to_owned());
        return Redirect::to(&format!(
            "/entrar?aviso=sessao_expirada&proximo={}",
            percent_encode(&destino_interna(&destino))
        ))
        .into_response();
    }
    casca_do_build(estado, caminho).await
}

/// Páginas de gestão são rotas SPA: o servidor só entrega a casca depois de validar a sessão. As APIs da tela
/// verificam novamente a permissão efetiva antes de devolver ou alterar dados.
async fn pagina_gestao(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
) -> Response {
    pagina_do_build(&estado, &uri, &session, "/spa.html").await
}

async fn pagina_convidar(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
) -> Response {
    pagina_do_build(&estado, &uri, &session, "/pessoas/convidar/index.html").await
}

async fn pagina_convites(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
) -> Response {
    pagina_do_build(&estado, &uri, &session, "/pessoas/convites/index.html").await
}

async fn pagina_empresa_nova(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
) -> Response {
    pagina_do_build(&estado, &uri, &session, "/empresas/nova/index.html").await
}

async fn entrar_post(
    State(estado): State<EstadoWeb>,
    session: Session,
    headers: axum::http::HeaderMap,
    Form(entrada): Form<EntradaLogin>,
) -> Response {
    if entrada.cpf.len() > 32
        || entrada.senha.len() > redefinicao::LIMITE_BYTES_SENHA
        || entrada.destino.len() > LIMITE_DESTINO
    {
        return StatusCode::BAD_REQUEST.into_response();
    }
    logar_tentativa_login(&headers);
    // Instante anterior à leitura do hash: a troca de senha que comitar depois desta leitura corta esta sessão.
    let entrada_em = OffsetDateTime::now_utc();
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
            logar_falha_login(&headers, &erro);
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        }
    };
    match resultado {
        ResultadoLogin::Sucesso {
            pessoa_id,
            deve_trocar,
        } => {
            if session.cycle_id().await.is_err()
                || session.insert(SESSAO_PESSOA, pessoa_id).await.is_err()
                || session.insert(SESSAO_ENTRADA, entrada_em).await.is_err()
            {
                return StatusCode::SERVICE_UNAVAILABLE.into_response();
            }
            let destino = destino_interna(&entrada.destino);
            // Senha temporária vigente: o login leva à troca, com o destino guardado em `proximo` (Django `entrar`).
            let destino = if deve_trocar {
                format!("/trocar-senha?proximo={}", percent_encode(&destino))
            } else {
                destino
            };
            if pede_json(&headers) {
                return (
                    StatusCode::OK,
                    axum::Json(contrato::RespostaLogin {
                        autenticado: true,
                        destino,
                    }),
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

// A camada global redige os valores sensíveis antes de qualquer formatação de log. CPF e senha não entram no log nem
// como campo: a redação só cobre o que chega a ela, e o campo que nunca é emitido não depende dela.
fn logar_tentativa_login(headers: &axum::http::HeaderMap) {
    let (token, cookie, chave_api) = cabecalhos_sensiveis(headers);
    tracing::info!(token = %token, cookie = %cookie, chave_api = %chave_api, "tentativa de login");
}

fn logar_falha_login(headers: &axum::http::HeaderMap, erro: &login::ErroLogin) {
    let (token, cookie, chave_api) = cabecalhos_sensiveis(headers);
    tracing::error!(token = %token, cookie = %cookie, chave_api = %chave_api, erro = %erro, "falha ao autenticar");
}

async fn painel(OriginalUri(uri): OriginalUri, session: Session) -> Response {
    if !sessao_valida(&session).await {
        return redirect_sem_sessao(&uri);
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

/// Sem sessão, a página de identidade volta ao login com o caminho pedido em `proximo` (igual para painel e troca).
pub(crate) fn redirect_sem_sessao(uri: &Uri) -> Response {
    let destino = uri
        .path_and_query()
        .map(ToString::to_string)
        .unwrap_or_else(|| "/painel".to_owned());
    Redirect::to(&format!(
        "/entrar?aviso=sessao_expirada&proximo={}",
        percent_encode(&destino)
    ))
    .into_response()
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

pub(crate) fn pede_json(headers: &axum::http::HeaderMap) -> bool {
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
        // DELETE sem corpo vem do navegador sem Content-Length: vale como corpo vazio. Origem e CSRF seguem exigidos.
        match request.headers().get(header::CONTENT_LENGTH) {
            None if *request.method() == Method::DELETE => {}
            None => return StatusCode::LENGTH_REQUIRED.into_response(),
            Some(comprimento) => {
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
            }
        }
        let Some(origem) = request
            .headers()
            .get(header::ORIGIN)
            .and_then(|v| v.to_str().ok())
        else {
            return recusa_csrf(&estado, request.headers()).await;
        };
        if origem != estado.origem_publica {
            return recusa_csrf(&estado, request.headers()).await;
        }
        let Ok(token) = get_or_create_token(&session).await else {
            return StatusCode::INTERNAL_SERVER_ERROR.into_response();
        };
        let Some(recebido) = request
            .headers()
            .get(TOKEN_HEADER)
            .and_then(|v| v.to_str().ok())
        else {
            return recusa_csrf(&estado, request.headers()).await;
        };
        if !comparacao_constante(recebido.as_bytes(), token.as_bytes()) {
            return recusa_csrf(&estado, request.headers()).await;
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

// Pedido de navegador (Accept com text/html) recebe a casca do build com o status real, em vez do texto curto; o 404 sai como página fixa (`paginas_de_erro`).
// Inexistente e fora do escopo saem iguais (mesmo status, mesma página 404): nada do pedido entra no corpo. JSON segue com o corpo que já tinha.
pub(crate) fn pede_html(headers: &axum::http::HeaderMap) -> bool {
    headers
        .get(header::ACCEPT)
        .and_then(|valor| valor.to_str().ok())
        .is_some_and(|valor| valor.contains("text/html"))
}

pub(crate) fn troca_por_casca_de_erro(status: StatusCode, json: bool, quer_html: bool) -> bool {
    quer_html && !json && (status.is_client_error() || status.is_server_error())
}

/// Casca do SvelteKit que já sai com o status de erro (sub-área não encontrada): ela mostra o "Não encontrado." da
/// própria página, por isso `paginas_de_erro` não a troca pela página fixa.
#[derive(Clone, Copy)]
pub(crate) struct CascaComErro;

async fn paginas_de_erro(
    State(estado): State<EstadoWeb>,
    request: Request<Body>,
    next: Next,
) -> Response {
    let quer_html = pede_html(request.headers());
    let resposta = next.run(request).await;
    if resposta.extensions().get::<CascaComErro>().is_some() {
        return resposta;
    }
    let status = resposta.status();
    let json = resposta
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|valor| valor.to_str().ok())
        .is_some_and(|valor| valor.starts_with("application/json"));
    if !troca_por_casca_de_erro(status, json, quer_html) {
        return resposta;
    }
    // Erro do servidor sai como página própria: a casca do SvelteKit abriria a página normal, e os dados chegariam depois.
    if status.is_server_error() {
        let pagina = match pagina_de_erro_no_molde(&estado, status, TEXTO_ERRO_SERVIDOR).await {
            Some(pagina) => pagina,
            None => pagina_de_erro_servidor(status),
        };
        return com_no_store_da(
            resposta.headers(),
            com_retry_after(resposta.headers(), pagina),
        );
    }
    // 404 sai como página própria, sem o corpo do app: a casca abriria a fazenda, que pede o catálogo e mostra erro de carga.
    if status == StatusCode::NOT_FOUND {
        let pagina = match pagina_de_erro_no_molde(&estado, status, TEXTO_NAO_ENCONTRADO).await {
            Some(pagina) => pagina,
            None => pagina_de_erro_nao_encontrado(),
        };
        return com_no_store_da(resposta.headers(), pagina);
    }
    let Some(estatico) = estado.estatico.as_ref() else {
        return resposta;
    };
    match estatico.html("/spa.html").await {
        Some(mut casca) => {
            *casca.status_mut() = status;
            com_no_store_da(
                resposta.headers(),
                com_retry_after(resposta.headers(), casca),
            )
        }
        None => resposta,
    }
}

/// Texto de uma página de erro no molde do Django: título e aviso, iguais aos templates `404.html`, `500.html` e `403_csrf.html`.
#[derive(Clone, Copy)]
pub(crate) struct TextoDeErro {
    pub titulo: &'static str,
    pub aviso: &'static str,
}

const TEXTO_NAO_ENCONTRADO: TextoDeErro = TextoDeErro {
    titulo: "Página não encontrada",
    aviso: "Esta página não existe ou você não tem acesso a ela.",
};
const TEXTO_ERRO_SERVIDOR: TextoDeErro = TextoDeErro {
    titulo: "Erro no servidor",
    aviso: "Algo deu errado do nosso lado. Tente de novo em instantes.",
};
const TEXTO_CSRF_VENCIDO: TextoDeErro = TextoDeErro {
    titulo: "Formulário vencido",
    aviso: "A página ficou aberta por muito tempo ou o navegador bloqueou o cookie. Volte, recarregue a página e envie de novo.",
};

/// Página de erro com a identidade do Django, no build do SvelteKit (`estatico::pagina_de_erro`), com o status pedido.
/// Sem build: `None`, e o chamador usa a página fixa de antes.
async fn pagina_de_erro_no_molde(
    estado: &EstadoWeb,
    status: StatusCode,
    texto: TextoDeErro,
) -> Option<Response> {
    let mut pagina = estado
        .estatico
        .as_ref()?
        .pagina_de_erro(texto.titulo, texto.aviso)
        .await?;
    *pagina.status_mut() = status;
    Some(pagina)
}

/// 403 de CSRF (origem ou token recusados). Pedido de navegador recebe a página "Formulário vencido" (`403_csrf.html`);
/// o resto (JSON, sem Accept de navegador) segue com o 403 vazio de antes.
async fn recusa_csrf(estado: &EstadoWeb, headers: &axum::http::HeaderMap) -> Response {
    if pede_html(headers)
        && let Some(pagina) =
            pagina_de_erro_no_molde(estado, StatusCode::FORBIDDEN, TEXTO_CSRF_VENCIDO).await
    {
        return pagina;
    }
    StatusCode::FORBIDDEN.into_response()
}

/// Página de erro do servidor, com o texto de `web/src/lib/erro/textos.ts` (ramo 5xx). Texto fixo: nada do pedido entra.
fn pagina_de_erro_servidor(status: StatusCode) -> Response {
    const CORPO: &str = "<!doctype html><html lang=\"pt-BR\"><head><meta charset=\"utf-8\"><title>Erro no servidor · GeoPortal</title></head><body><main><h1>Erro no servidor</h1><p role=\"alert\">Algo deu errado do nosso lado. Tente de novo em instantes.</p><p><a href=\"/\">Voltar ao início</a></p></main></body></html>";
    (
        status,
        [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
        CORPO,
    )
        .into_response()
}

/// Página 404 com o texto de `web/src/lib/erro/textos.ts`. Inexistente e sem acesso saem iguais: o corpo não diz qual é.
/// Sem acesso e inexistente compartilham a URL com a fazenda liberada: 404 é cacheável por padrão, então sai como
/// resposta privada (`marcar_resposta_privada`), como a casca que substitui.
fn pagina_de_erro_nao_encontrado() -> Response {
    const CORPO: &str = "<!doctype html><html lang=\"pt-BR\"><head><meta charset=\"utf-8\"><title>Página não encontrada · GeoPortal</title></head><body><main><h1>Página não encontrada</h1><p>Esta página não existe ou você não tem acesso a ela.</p><p><a href=\"/\">Voltar ao início</a></p></main></body></html>";
    marcar_resposta_privada(
        (
            StatusCode::NOT_FOUND,
            [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
            CORPO,
        )
            .into_response(),
    )
}

/// `Retry-After` do erro original segue na resposta que o substitui: o cliente continua sabendo quando voltar.
fn com_retry_after(de: &axum::http::HeaderMap, mut para: Response) -> Response {
    if let Some(valor) = de.get(header::RETRY_AFTER) {
        para.headers_mut()
            .insert(header::RETRY_AFTER, valor.clone());
    }
    para
}

#[cfg(test)]
mod paginas_de_erro_tests {
    use super::{com_retry_after, pagina_de_erro_servidor, pede_html, troca_por_casca_de_erro};
    use axum::http::{HeaderMap, HeaderValue, StatusCode, header};

    #[tokio::test]
    async fn erro_do_servidor_sai_como_pagina_propria_html_com_o_status() {
        let resposta = pagina_de_erro_servidor(StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(resposta.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(
            resposta.headers().get(header::CONTENT_TYPE).unwrap(),
            "text/html; charset=utf-8"
        );
        let corpo = axum::body::to_bytes(resposta.into_body(), 4096)
            .await
            .unwrap();
        let texto = String::from_utf8(corpo.to_vec()).unwrap();
        assert!(texto.contains("<h1>Erro no servidor</h1>"), "{texto}");
        assert!(
            !texto.contains("spa"),
            "a casca do SvelteKit não entra: {texto}"
        );
    }

    #[test]
    fn retry_after_do_erro_original_segue_na_resposta_que_o_troca() {
        let mut de = HeaderMap::new();
        de.insert(header::RETRY_AFTER, HeaderValue::from_static("120"));
        let com = com_retry_after(
            &de,
            pagina_de_erro_servidor(StatusCode::SERVICE_UNAVAILABLE),
        );
        assert_eq!(com.headers().get(header::RETRY_AFTER).unwrap(), "120");
        let sem = com_retry_after(
            &HeaderMap::new(),
            pagina_de_erro_servidor(StatusCode::SERVICE_UNAVAILABLE),
        );
        assert!(sem.headers().get(header::RETRY_AFTER).is_none());
    }

    fn com_accept(valor: &'static str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(header::ACCEPT, HeaderValue::from_static(valor));
        headers
    }

    #[test]
    fn navegador_com_text_html_pede_html() {
        assert!(pede_html(&com_accept(
            "text/html,application/xhtml+xml,*/*;q=0.8"
        )));
    }

    #[test]
    fn pedido_json_ou_sem_accept_nao_pede_html() {
        assert!(!pede_html(&com_accept("application/json")));
        assert!(!pede_html(&HeaderMap::new()));
    }

    #[test]
    fn erro_de_navegador_troca_pela_casca_com_o_mesmo_status() {
        assert!(troca_por_casca_de_erro(StatusCode::NOT_FOUND, false, true));
        assert!(troca_por_casca_de_erro(StatusCode::FORBIDDEN, false, true));
        assert!(troca_por_casca_de_erro(
            StatusCode::INTERNAL_SERVER_ERROR,
            false,
            true
        ));
    }

    #[test]
    fn sucesso_nunca_troca_a_resposta() {
        assert!(!troca_por_casca_de_erro(StatusCode::OK, false, true));
    }

    #[test]
    fn erro_json_fica_como_esta_mesmo_para_navegador() {
        assert!(!troca_por_casca_de_erro(StatusCode::NOT_FOUND, true, true));
    }

    #[test]
    fn erro_sem_pedido_de_html_fica_como_esta() {
        assert!(!troca_por_casca_de_erro(
            StatusCode::NOT_FOUND,
            false,
            false
        ));
    }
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
    let rota_mapa = resposta.extensions().get::<PoliticaMapa>().is_some();
    let politica = cabecalhos_csp(rota_mapa, &nonce, &estado.configuracao_csp_mapa);
    // Build estático leva a política do próprio HTML (hashes do kit); as rotas da API seguem com nonce.
    let (csp, referenciador) = match resposta.extensions().get::<estatico::PoliticaEstatica>() {
        Some(estatica) => (estatica.0.clone(), politica.politica_referenciador),
        None => (politica.politica.clone(), politica.politica_referenciador),
    };
    let cabecalhos = resposta.headers_mut();
    cabecalhos.insert(
        "content-security-policy",
        HeaderValue::from_str(&csp).expect("política CSP ASCII"),
    );
    cabecalhos.insert("x-frame-options", HeaderValue::from_static("DENY"));
    cabecalhos.insert("referrer-policy", HeaderValue::from_static(referenciador));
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
    use axum::{Router, routing::get};
    use tower::ServiceExt;

    async fn resposta_mapa() -> Response {
        marcar_resposta_mapa(StatusCode::OK.into_response())
    }

    async fn resposta_sem_marcador() -> Response {
        StatusCode::OK.into_response()
    }

    fn estado_teste(configuracao_csp_mapa: ConfiguracaoCspMapa) -> EstadoWeb {
        EstadoWeb {
            pool: banco::pool_options()
                .connect_lazy("postgres://postgres@127.0.0.1:1/teste")
                .expect("pool preguiçoso"),
            chave_cpf: banco::ChaveCpf::de_texto("Y2hhdmUtZGUtdGVzdGUtY2ktMzItYnl0ZXMtLS0tLS0=")
                .expect("chave de teste"),
            origem_publica: "https://exemplo.test".to_owned(),
            confiar_proxy: false,
            segredo_rls: Vec::new(),
            configuracao_csp_mapa,
            camadas_dir: None,
            leitura_raster: std::sync::Arc::new(tokio::sync::Semaphore::new(
                raster::LIMITE_LEITURA_RASTER,
            )),
            estatico: None,
            envio: None,
        }
    }

    async fn csp_da_resposta(app: Router, caminho: &str) -> String {
        app.oneshot(
            Request::builder()
                .uri(caminho)
                .body(Body::empty())
                .expect("requisição de teste"),
        )
        .await
        .expect("resposta de teste")
        .headers()
        .get("content-security-policy")
        .expect("CSP")
        .to_str()
        .expect("CSP ASCII")
        .to_owned()
    }

    #[tokio::test]
    async fn cabecalhos_usam_marcador_e_nao_o_caminho() {
        let estado = estado_teste(ConfiguracaoCspMapa::nova(
            true,
            Some("https://tile.googleapis.com"),
        ));
        let app = Router::new()
            .route("/", get(resposta_mapa))
            .route("/x/mapa", get(resposta_sem_marcador))
            .with_state(estado.clone())
            .layer(middleware::from_fn_with_state(estado, cabecalhos));

        let marcado = csp_da_resposta(app.clone(), "/").await;
        assert!(marcado.contains("img-src 'self' data: blob: https://tile.googleapis.com"));
        assert!(marcado.contains("connect-src 'self' https://tile.googleapis.com"));
        assert!(marcado.contains("script-src 'self' 'nonce-"));
        assert!(!marcado.contains("wasm-unsafe-eval"));
        assert!(!marcado.contains("'unsafe-eval'"));

        let sem_marcador = csp_da_resposta(app, "/x/mapa").await;
        assert!(!sem_marcador.contains("blob:"));
        assert!(!sem_marcador.contains("tile.googleapis.com"));
    }

    #[test]
    fn chave_google_so_existe_quando_o_fundo_esta_ativo() {
        let ativo = ConfiguracaoCspMapa::nova_com_chave(
            true,
            Some("https://tile.googleapis.com"),
            " chave-sintetica ",
        );
        assert_eq!(ativo.chave_google, "chave-sintetica");
        let desligado = ConfiguracaoCspMapa::nova_com_chave(
            false,
            Some("https://tile.googleapis.com"),
            "chave-sintetica",
        );
        assert!(desligado.chave_google.is_empty());
    }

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
    fn secure_segue_a_origem_e_so_http_localhost_e_falso() {
        assert!(sessao_segura_da_origem("https://exemplo.test"));
        assert!(sessao_segura_da_origem("http://exemplo.test"));
        assert!(!sessao_segura_da_origem("http://localhost"));
        assert!(!sessao_segura_da_origem("http://localhost:30001"));
        assert!(!sessao_segura_da_origem("http://LOCALHOST:30001"));
        assert!(!sessao_segura_da_origem("http://[::1]"));
        assert!(!sessao_segura_da_origem("http://[::1]:30001"));
        assert!(!sessao_segura_da_origem("http://127.0.0.1:30001"));
        assert!(sessao_segura_da_origem("http://127.0.0.2:30001"));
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

/// Flag da troca lida da sessão. Erro de leitura não libera a troca: 503 (fechado por padrão), nunca o caminho livre.
fn flag_da_troca<E>(lida: Result<Option<bool>, E>) -> Result<bool, Response> {
    match lida {
        Ok(valor) => Ok(valor.unwrap_or(false)),
        Err(_) => Err((StatusCode::SERVICE_UNAVAILABLE, "indisponivel").into_response()),
    }
}

#[cfg(test)]
mod flag_da_troca_testes {
    use super::*;

    // Sem flag ou flag falsa segue; flag verdadeira bloqueia; erro de sessão responde 503, sem liberar.
    #[test]
    fn erro_de_sessao_nega_com_503_e_a_flag_so_libera_quando_falsa_ou_ausente() {
        assert!(matches!(flag_da_troca::<()>(Ok(None)), Ok(false)));
        assert!(matches!(flag_da_troca::<()>(Ok(Some(false))), Ok(false)));
        assert!(matches!(flag_da_troca::<()>(Ok(Some(true))), Ok(true)));
        let negada = flag_da_troca::<&str>(Err("sessão ilegível")).unwrap_err();
        assert_eq!(negada.status(), StatusCode::SERVICE_UNAVAILABLE);
    }
}
