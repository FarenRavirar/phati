//! Build estático do SvelteKit (`PHATI_WEB_ESTATICO`). Cada HTML do build leva a CSP que o próprio kit
//! gravou em `<meta http-equiv="content-security-policy">` (hashes do script de boot e do estilo do
//! anunciador). O axum lê essa meta na subida e envia a mesma política no cabeçalho, por arquivo. Sem
//! meta num HTML, a subida falha: nunca serve página sem política.
//!
//! As cascas que dependem de autorização (login em `/entrar`, mapa em `/empresa/…/fazenda/…`) saem por
//! `Estatico::html`, depois da checagem do servidor; o resto do build sai por `Estatico::servir`.

use axum::body::Body;
use axum::http::{HeaderValue, Request, header};
use axum::response::{IntoResponse, Response};
use std::collections::HashMap;
use std::convert::Infallible;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tower::ServiceExt;
use tower_http::services::ServeDir;

// Os hashes vêm da meta do kit; a meta ignora frame-ancestors e form-action, então o axum acrescenta.
const COMPLEMENTO_CABECALHO: &str = "; frame-ancestors 'none'; form-action 'self'";
// Arquivos que não são HTML (JS, CSS, imagens) não carregam nada; a política fechada vale para eles.
const POLITICA_SEM_HTML: &str = "default-src 'none'; frame-ancestors 'none'";
// Redes do axum para qualquer HTML do build: sem origem externa. O mapa acrescenta a do satélite (fazenda.rs).
pub const IMG_SRC_PADRAO: &str = "img-src 'self' data: blob:";
pub const CONNECT_SRC_PADRAO: &str = "connect-src 'self'";
const MARCA_META: &str = "http-equiv=\"content-security-policy\" content=\"";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PoliticaEstatica(pub String);

/// Build estático carregado na subida: diretório, política por HTML e o HTML da casca do mapa e do login.
#[derive(Clone, Debug)]
pub struct Estatico {
    dir: Arc<PathBuf>,
    politicas: Arc<HashMap<String, String>>,
}

impl Estatico {
    pub fn novo(dir: PathBuf) -> Self {
        let politicas = politicas(&dir);
        Self {
            dir: Arc::new(dir),
            politicas: Arc::new(politicas),
        }
    }

    /// Serve um arquivo do build (ServeDir) com a política do HTML, quando for HTML.
    pub async fn servir(&self, request: Request<Body>) -> Response {
        let mut caminho = request.uri().path().to_owned();
        if caminho.ends_with('/') {
            caminho.push_str("index.html");
        }
        let politica = self
            .politicas
            .get(&caminho)
            .cloned()
            .unwrap_or_else(|| POLITICA_SEM_HTML.to_owned());
        let mut resposta = ServeDir::new(self.dir.as_path())
            .oneshot(request)
            .await
            .unwrap_or_else(|infalivel: Infallible| match infalivel {})
            .map(Body::new);
        resposta.extensions_mut().insert(PoliticaEstatica(politica));
        // Cache privado do padrão do crate (cabeçalho e Vary: Cookie), como as demais respostas de uma pessoa.
        crate::marcar_resposta_privada(resposta)
    }

    /// Política do HTML `caminho` (a mesma que `html` envia), sem tocar no arquivo.
    pub fn politica(&self, caminho: &str) -> Option<&str> {
        self.politicas.get(caminho).map(String::as_str)
    }

    /// Casca HTML do build, ex. `/spa.html` ou `/entrar/index.html`, com a política dela. Chamada só pelo
    /// servidor, depois da autorização; o caminho vem do código, nunca da URL. Sem o arquivo: `None`.
    pub fn html(&self, caminho: &str) -> Option<Response> {
        let politica = self.politicas.get(caminho)?.clone();
        let corpo = std::fs::read(self.dir.join(caminho.trim_start_matches('/'))).ok()?;
        let resposta = (
            [(
                header::CONTENT_TYPE,
                HeaderValue::from_static("text/html; charset=utf-8"),
            )],
            corpo,
        )
            .into_response();
        let mut resposta = crate::marcar_resposta_privada(resposta);
        resposta.extensions_mut().insert(PoliticaEstatica(politica));
        Some(resposta)
    }
}

/// Política do cabeçalho de um HTML do build: a meta do kit sem `img-src` e `connect-src` (que o axum define), mais as
/// diretivas de rede do próprio axum. A meta do mapa leva `https:` (a origem do satélite vem do ambiente, não do build);
/// o cabeçalho fecha a rede em `'self'`, e `fazenda::politica_do_mapa` acrescenta a origem configurada.
pub fn politica_com_redes(meta: &str, img_src: &str, connect_src: &str) -> String {
    let mut partes: Vec<String> = meta
        .split(';')
        .map(|parte| parte.trim().to_owned())
        .filter(|parte| {
            let diretiva = parte.split_whitespace().next().unwrap_or("");
            !parte.is_empty() && diretiva != "img-src" && diretiva != "connect-src"
        })
        .collect();
    partes.push(img_src.to_owned());
    partes.push(connect_src.to_owned());
    partes.join("; ")
}

pub fn politica_do_meta(html: &str) -> Option<String> {
    let minusculo = html.to_ascii_lowercase();
    let inicio = minusculo.find(MARCA_META)? + MARCA_META.len();
    let fim = inicio + html[inicio..].find('"')?;
    Some(html[inicio..fim].to_owned())
}

/// Mapa `/caminho/arquivo.html` → política de cabeçalho. Falha na subida se algum HTML não tem meta CSP.
pub fn politicas(dir: &Path) -> HashMap<String, String> {
    let mut mapa = HashMap::new();
    recolher(dir, dir, &mut mapa);
    mapa
}

fn recolher(raiz: &Path, atual: &Path, mapa: &mut HashMap<String, String>) {
    let entradas = std::fs::read_dir(atual)
        .unwrap_or_else(|erro| panic!("build estático ilegível em {}: {erro}", atual.display()));
    for entrada in entradas {
        let caminho = entrada
            .unwrap_or_else(|erro| panic!("entrada do build estático ilegível: {erro}"))
            .path();
        if caminho.is_dir() {
            recolher(raiz, &caminho, mapa);
        } else if caminho
            .extension()
            .is_some_and(|extensao| extensao == "html")
        {
            let html = std::fs::read_to_string(&caminho)
                .unwrap_or_else(|erro| panic!("HTML do build ilegível: {erro}"));
            let politica = politica_do_meta(&html).unwrap_or_else(|| {
                panic!(
                    "build sem CSP de meta em {}: rode o build do kit com csp",
                    caminho.display()
                )
            });
            let relativo = caminho
                .strip_prefix(raiz)
                .expect("caminho do build dentro da raiz")
                .to_string_lossy()
                .replace('\\', "/");
            let cabecalho = politica_com_redes(&politica, IMG_SRC_PADRAO, CONNECT_SRC_PADRAO);
            mapa.insert(
                format!("/{relativo}"),
                format!("{cabecalho}{COMPLEMENTO_CABECALHO}"),
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extrai_a_politica_da_meta_do_kit() {
        let html = "<head><meta http-equiv=\"content-security-policy\" content=\"script-src 'self' 'sha256-abc='\"></head>";
        assert_eq!(
            politica_do_meta(html).as_deref(),
            Some("script-src 'self' 'sha256-abc='")
        );
    }

    #[test]
    fn html_sem_meta_devolve_none() {
        assert_eq!(politica_do_meta("<head></head>"), None);
    }

    #[test]
    fn meta_sem_aspas_de_fechamento_devolve_none() {
        let html = "<meta http-equiv=\"content-security-policy\" content=\"sem fim";
        assert_eq!(politica_do_meta(html), None);
    }

    #[test]
    fn html_do_build_sem_meta_derruba_a_subida() {
        let dir =
            std::env::temp_dir().join(format!("phati-estatico-sem-meta-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("index.html"), "<head></head>").unwrap();
        let resultado = std::panic::catch_unwind(|| politicas(&dir));
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(
            resultado.is_err(),
            "HTML sem meta CSP deve derrubar a subida"
        );
    }

    #[test]
    fn politicas_indexam_cada_html_pelo_caminho_com_complemento() {
        let dir =
            std::env::temp_dir().join(format!("phati-estatico-indice-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        let meta = "<meta http-equiv=\"content-security-policy\" content=\"default-src 'self'\">";
        std::fs::write(dir.join("index.html"), meta).unwrap();
        std::fs::write(dir.join("sub/entrar.html"), meta).unwrap();
        let mapa = politicas(&dir);
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(mapa.len(), 2);
        assert_eq!(
            mapa["/index.html"],
            "default-src 'self'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; form-action 'self'"
        );
        assert!(mapa.contains_key("/sub/entrar.html"));
    }

    #[test]
    fn html_serve_a_casca_com_a_politica_do_proprio_arquivo() {
        let dir = std::env::temp_dir().join(format!("phati-estatico-html-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("entrar")).unwrap();
        let meta = "<meta http-equiv=\"content-security-policy\" content=\"default-src 'self'\"><p>casca</p>";
        std::fs::write(dir.join("entrar/index.html"), meta).unwrap();
        let estatico = Estatico::novo(dir.clone());
        let resposta = estatico.html("/entrar/index.html").expect("casca presente");
        let cache = resposta.headers()[header::CACHE_CONTROL].to_owned();
        let politica = resposta.extensions().get::<PoliticaEstatica>().cloned();
        let ausente = estatico.html("/spa.html").is_none();
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(cache, "private, no-cache", "casca sem cache privado");
        assert_eq!(
            politica,
            Some(PoliticaEstatica(
                "default-src 'self'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; form-action 'self'".to_owned()
            ))
        );
        assert!(ausente, "casca fora do build não existe");
    }
}
