//! Build estático do SvelteKit (`PHATI_WEB_ESTATICO`). Cada HTML do build leva a CSP que o próprio kit
//! gravou em `<meta http-equiv="content-security-policy">` (hashes do script de boot e do estilo do
//! anunciador). O axum lê essa meta na subida e envia a mesma política no cabeçalho, por arquivo. Sem
//! meta num HTML, a subida falha: nunca serve página sem política.
//!
//! As cascas que dependem de autorização (login em `/entrar`, mapa em `/empresa/…/fazenda/…`) saem por
//! `Estatico::html`, depois da checagem do servidor; o resto do build sai por `Estatico::servir`.

use axum::body::Body;
use axum::http::{HeaderValue, Request, StatusCode, header};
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
// Cascas que só saem por `html`, depois da checagem do servidor. Pedidas direto pelo `servir` dariam a casca sem sessão.
// Cada uma sai só pelo handler da rota (login, início, mapa); pedida direto pelo `servir` dá 404. A tela de esqueci a senha
// não tem dado nem sessão: sai pelo `servir` (também em `/esqueci-senha/`, que o roteador do SvelteKit usa ao navegar).
const CASCAS_AUTORIZADAS: [&str; 3] = ["/spa.html", "/entrar/index.html", "/inicio/index.html"];
// Teto da leitura do corpo HTML para comparar com as cascas: cascas do build são pequenas.
const LIMITE_HTML: usize = 16 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PoliticaEstatica(pub String);

/// Build estático carregado na subida: diretório, política por HTML e o HTML da casca do mapa e do login.
#[derive(Clone, Debug)]
pub struct Estatico {
    dir: Arc<PathBuf>,
    politicas: Arc<HashMap<String, String>>,
    cascas: Arc<Vec<Vec<u8>>>,
}

impl Estatico {
    pub fn novo(dir: PathBuf) -> Self {
        let politicas = politicas(&dir);
        let cascas = CASCAS_AUTORIZADAS
            .iter()
            .filter_map(|casca| std::fs::read(dir.join(casca.trim_start_matches('/'))).ok())
            .collect();
        Self {
            dir: Arc::new(dir),
            politicas: Arc::new(politicas),
            cascas: Arc::new(cascas),
        }
    }

    /// Serve um arquivo do build (ServeDir) com a política do HTML, quando for HTML.
    pub async fn servir(&self, request: Request<Body>) -> Response {
        let mut caminho = request.uri().path().to_owned();
        if caminho.ends_with('/') {
            caminho.push_str("index.html");
        }
        // Mesma resposta de arquivo inexistente: a casca não se distingue de um caminho que não existe.
        if CASCAS_AUTORIZADAS.contains(&caminho.as_str()) {
            return StatusCode::NOT_FOUND.into_response();
        }
        let politica = self
            .politicas
            .get(&caminho)
            .cloned()
            .unwrap_or_else(|| POLITICA_SEM_HTML.to_owned());
        // Range e If-Range saem do pedido: com eles o ServeDir devolve 206 com trecho da casca, fora do corpo inteiro checado.
        let (mut partes, corpo) = request.into_parts();
        partes.headers.remove(header::RANGE);
        partes.headers.remove(header::IF_RANGE);
        let resposta = ServeDir::new(self.dir.as_path())
            .oneshot(Request::from_parts(partes, corpo))
            .await
            .unwrap_or_else(|infalivel: Infallible| match infalivel {})
            .map(Body::new);
        // O ServeDir decodifica e normaliza o caminho (%73pa, //, /./): a decisão é pelo corpo que ele devolveu.
        let mut resposta = match self.sem_casca(resposta).await {
            Ok(resposta) => resposta,
            Err(status) => return status.into_response(),
        };
        resposta.extensions_mut().insert(PoliticaEstatica(politica));
        // Cache privado do padrão do crate (cabeçalho e Vary: Cookie), como as demais respostas de uma pessoa.
        crate::marcar_resposta_privada(resposta)
    }

    /// HTML igual a uma casca autorizada não sai por `servir`, qualquer que seja o caminho que a pediu.
    async fn sem_casca(&self, resposta: Response) -> Result<Response, StatusCode> {
        let html = resposta.status() == StatusCode::OK
            && resposta
                .headers()
                .get(header::CONTENT_TYPE)
                .is_some_and(|tipo| tipo.as_bytes().starts_with(b"text/html"));
        if !html {
            return Ok(resposta);
        }
        let (partes, corpo) = resposta.into_parts();
        let bytes = axum::body::to_bytes(corpo, LIMITE_HTML)
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        if self
            .cascas
            .iter()
            .any(|casca| casca.as_slice() == bytes.as_ref())
        {
            return Err(StatusCode::NOT_FOUND);
        }
        Ok(Response::from_parts(partes, Body::from(bytes)))
    }

    /// Política do HTML `caminho` (a mesma que `html` envia), sem tocar no arquivo.
    pub fn politica(&self, caminho: &str) -> Option<&str> {
        self.politicas.get(caminho).map(String::as_str)
    }

    /// Casca HTML do build, ex. `/spa.html` ou `/entrar/index.html`, com a política dela. Chamada só pelo
    /// servidor, depois da autorização; o caminho vem do código, nunca da URL. Sem o arquivo: `None`.
    pub async fn html(&self, caminho: &str) -> Option<Response> {
        let politica = self.politicas.get(caminho)?.clone();
        let corpo = tokio::fs::read(self.dir.join(caminho.trim_start_matches('/')))
            .await
            .ok()?;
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

    #[tokio::test]
    async fn html_serve_a_casca_com_a_politica_do_proprio_arquivo() {
        let dir = std::env::temp_dir().join(format!("phati-estatico-html-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("entrar")).unwrap();
        let meta = "<meta http-equiv=\"content-security-policy\" content=\"default-src 'self'\"><p>casca</p>";
        std::fs::write(dir.join("entrar/index.html"), meta).unwrap();
        let estatico = Estatico::novo(dir.clone());
        let resposta = estatico
            .html("/entrar/index.html")
            .await
            .expect("casca presente");
        let cache = resposta.headers()[header::CACHE_CONTROL].to_owned();
        let politica = resposta.extensions().get::<PoliticaEstatica>().cloned();
        let ausente = estatico.html("/spa.html").await.is_none();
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

    fn build_com_casca_e_asset(sufixo: &str) -> PathBuf {
        let dir =
            std::env::temp_dir().join(format!("phati-estatico-{sufixo}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("entrar")).unwrap();
        std::fs::create_dir_all(dir.join("_app")).unwrap();
        let meta = "<meta http-equiv=\"content-security-policy\" content=\"default-src 'self'\"><p>casca</p>";
        std::fs::write(dir.join("spa.html"), meta).unwrap();
        std::fs::write(dir.join("entrar/index.html"), meta).unwrap();
        std::fs::write(dir.join("_app/app.js"), "console.log(1)").unwrap();
        dir
    }

    async fn status_de(estatico: &Estatico, caminho: &str) -> StatusCode {
        let pedido = Request::builder().uri(caminho).body(Body::empty()).unwrap();
        estatico.servir(pedido).await.status()
    }

    #[tokio::test]
    async fn casca_que_depende_de_autorizacao_nao_sai_pelo_servir() {
        let dir = build_com_casca_e_asset("cascas-negadas");
        let estatico = Estatico::novo(dir.clone());
        let mapa = status_de(&estatico, "/spa.html").await;
        let entrar = status_de(&estatico, "/entrar/index.html").await;
        let entrar_barra = status_de(&estatico, "/entrar/").await;
        let controle = status_de(&estatico, "/_app/app.js").await;
        std::fs::remove_dir_all(&dir).unwrap();
        // Caso infeliz: a casca do mapa e a do login existem no disco, mas só saem por `html` depois da checagem.
        assert_eq!(mapa, StatusCode::NOT_FOUND, "casca do mapa sem sessão");
        assert_eq!(
            entrar,
            StatusCode::NOT_FOUND,
            "casca do login por URL direta"
        );
        assert_eq!(
            entrar_barra,
            StatusCode::NOT_FOUND,
            "casca do login com barra final"
        );
        // Caminho feliz: asset do build segue servido sem sessão, então o controle não foi quebrado.
        assert_eq!(controle, StatusCode::OK, "asset do build segue servido");
    }

    #[tokio::test]
    async fn variantes_codificadas_e_com_segmentos_extras_nao_entregam_a_casca() {
        let dir = build_com_casca_e_asset("cascas-variantes");
        let estatico = Estatico::novo(dir.clone());
        let mut resultados = Vec::new();
        for caminho in [
            "/spa%2Ehtml",
            "/%73pa.html",
            "//spa.html",
            "/./spa.html",
            "/spa.html/",
            "/entrar%2Findex.html",
            "/entrar//index.html",
            "/entrar/./index.html",
            "/entrar/%69ndex.html",
        ] {
            resultados.push((caminho, status_de(&estatico, caminho).await));
        }
        std::fs::remove_dir_all(&dir).unwrap();
        for (caminho, status) in resultados {
            assert_eq!(
                status,
                StatusCode::NOT_FOUND,
                "variante {caminho} entregou a casca"
            );
        }
    }

    async fn status_com_cabecalhos(
        estatico: &Estatico,
        caminho: &str,
        cabecalhos: &[(header::HeaderName, &str)],
    ) -> StatusCode {
        let mut construtor = Request::builder().uri(caminho);
        for (nome, valor) in cabecalhos {
            construtor = construtor.header(nome, *valor);
        }
        estatico
            .servir(construtor.body(Body::empty()).unwrap())
            .await
            .status()
    }

    #[tokio::test]
    async fn range_nao_entrega_parte_da_casca_em_nenhuma_variante() {
        let dir = build_com_casca_e_asset("cascas-range");
        let estatico = Estatico::novo(dir.clone());
        let mut resultados = Vec::new();
        for caminho in [
            "/spa.html",
            "/%73pa.html",
            "//spa.html",
            "/entrar%2Findex.html",
        ] {
            for range in ["bytes=0-", "bytes=1-"] {
                let status =
                    status_com_cabecalhos(&estatico, caminho, &[(header::RANGE, range)]).await;
                resultados.push((caminho, range, status));
            }
        }
        std::fs::remove_dir_all(&dir).unwrap();
        for (caminho, range, status) in resultados {
            assert_eq!(
                status,
                StatusCode::NOT_FOUND,
                "{caminho} com Range {range} entregou parte da casca"
            );
        }
    }

    #[tokio::test]
    async fn if_range_nao_entrega_parte_da_casca() {
        let dir = build_com_casca_e_asset("cascas-if-range");
        let estatico = Estatico::novo(dir.clone());
        let cabecalhos = [
            (header::RANGE, "bytes=0-"),
            (header::IF_RANGE, "\"qualquer\""),
        ];
        let status = status_com_cabecalhos(&estatico, "/%73pa.html", &cabecalhos).await;
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(status, StatusCode::NOT_FOUND, "If-Range com casca");
    }

    #[tokio::test]
    async fn casca_autorizada_sai_pelo_html_mesmo_com_o_servir_bloqueado() {
        let dir = build_com_casca_e_asset("cascas-html");
        let estatico = Estatico::novo(dir.clone());
        let resposta = estatico.html("/spa.html").await;
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(resposta.map(|r| r.status()), Some(StatusCode::OK));
    }
}
