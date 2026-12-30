mod common;

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
    response::Response,
};
use std::path::PathBuf;
use tower::ServiceExt;

// Build mínimo: só a casca do SvelteKit (spa.html com a meta CSP que o axum lê). Sem o arquivo, a casca não sai.
const CASCA: &str = "<!doctype html><html><head><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self'\"><title>GeoPortal</title><link href=\"/_app/immutable/assets/0.css\" rel=\"stylesheet\"></head><body>CASCA-SPA</body></html>";
// Páginas SPA que o axum serve depois de conferir a sessão (gestão e território); a mesma lista para o caminho feliz e o negativo.
const PAGINAS_DE_GESTAO: [&str; 12] = [
    "/empresa/3/cargos",
    "/empresa/3/categorias-de-dado",
    "/lista-fazendas",
    "/empresa/3/editar",
    "/empresa/3/nova-fazenda",
    "/empresa/3/novo-cartorio",
    "/empresa/3/fazenda/4/renomear",
    "/empresa/3/fazenda/4/nova-sub-area",
    "/empresa/3/fazenda/4/lancar-matricula",
    "/empresa/3/fazenda/4/sub-area/5/renomear",
    "/matricula/6/ajustar",
    "/matricula/6/tornar-vigente",
];

fn build_com_casca(nome: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("phati-casca-{nome}-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("spa.html"), CASCA).unwrap();
    dir
}

async fn app_com_casca(pool: &sqlx::PgPool, dir: PathBuf) -> Router {
    let segredo = common::banco_apoio::segredo(pool).await;
    web::roteador_com_camadas(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        false,
        segredo,
        None,
        Some(dir),
    )
}

async fn requisitar(
    app: &Router,
    cookie: Option<&str>,
    accept: Option<&str>,
    uri: &str,
) -> Response {
    let mut pedido = Request::builder().method("GET").uri(uri);
    if let Some(cookie) = cookie {
        pedido = pedido.header(header::COOKIE, cookie);
    }
    if let Some(accept) = accept {
        pedido = pedido.header(header::ACCEPT, accept);
    }
    app.clone()
        .oneshot(pedido.body(Body::empty()).unwrap())
        .await
        .unwrap()
}

async fn status_e_corpo(resposta: Response) -> (StatusCode, Vec<u8>) {
    let status = resposta.status();
    let corpo = to_bytes(resposta.into_body(), 256 * 1024).await.unwrap();
    (status, corpo.to_vec())
}

// Navegador recebe a página 404 própria (sem casca), com o status real.
#[tokio::test]
async fn navegador_em_rota_inexistente_recebe_a_pagina_404_sem_casca() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = app_com_casca(&pool, build_com_casca("inexistente")).await;
    let cookie = common::sessao_para(&pool, 30).await;

    let (status, corpo) = status_e_corpo(
        requisitar(
            &app,
            Some(&cookie),
            Some("text/html"),
            "/rota-que-nao-existe",
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let texto = String::from_utf8(corpo).unwrap();
    assert!(texto.contains("<h1>Página não encontrada</h1>"), "{texto}");
    assert!(!texto.contains("CASCA-SPA"), "{texto}");
    // Identidade do Django (publica.html): o molde público e o CSS do build, com o título "· AgriOn".
    assert!(texto.contains("<div class=\"ag-publica\">"), "{texto}");
    assert!(
        texto.contains("<title>Página não encontrada · AgriOn</title>"),
        "{texto}"
    );
    assert!(texto.contains("/_app/immutable/assets/0.css"), "{texto}");

    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Sub-área inexistente ou fora do alcance sai com a casca do SvelteKit em 404 (o texto do 404 é dela), não com a
// página fixa. Mesmo corpo para as duas causas (D063), e privada como o 404 fixo.
#[tokio::test]
async fn sub_area_nao_encontrada_sai_com_a_casca_em_404_privada() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = app_com_casca(&pool, build_com_casca("subarea-404")).await;
    let cookie = common::sessao_para(&pool, 30).await;

    for caminho in [
        "/empresa/11/fazenda/22/sub-area/999999",
        "/empresa/99/fazenda/99/sub-area/1",
    ] {
        let resposta = requisitar(&app, Some(&cookie), Some("text/html"), caminho).await;
        assert_eq!(resposta.status(), StatusCode::NOT_FOUND, "{caminho}");
        assert_eq!(
            resposta.headers().get(header::CACHE_CONTROL).unwrap(),
            "private, no-cache",
            "{caminho}"
        );
        let (_, corpo) = status_e_corpo(resposta).await;
        let texto = String::from_utf8(corpo).unwrap();
        assert!(texto.contains("CASCA-SPA"), "{caminho}: {texto}");
        assert!(
            !texto.contains("Página não encontrada"),
            "{caminho}: {texto}"
        );
    }

    common::limpar(&base, &nome).await;
    pool.close().await;
}

// O 404 de navegador é resposta privada: cache compartilhado não serve a negativa de uma pessoa a outra.
#[tokio::test]
async fn pagina_404_do_navegador_sai_como_resposta_privada() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = app_com_casca(&pool, build_com_casca("cache-404")).await;
    let cookie = common::sessao_para(&pool, 30).await;

    let resposta = requisitar(
        &app,
        Some(&cookie),
        Some("text/html"),
        "/rota-que-nao-existe",
    )
    .await;
    assert_eq!(resposta.status(), StatusCode::NOT_FOUND);
    assert_eq!(
        resposta.headers().get(header::CACHE_CONTROL).unwrap(),
        "private, no-cache"
    );
    assert_eq!(resposta.headers().get(header::VARY).unwrap(), "Cookie");

    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Raiz sem sessão leva ao login com destino `/`, não ao painel.
#[tokio::test]
async fn raiz_sem_sessao_vai_ao_login_com_destino_inicio() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = app_com_casca(&pool, build_com_casca("raiz")).await;

    let resposta = requisitar(&app, None, Some("text/html"), "/").await;
    assert!(
        resposta.status().is_redirection(),
        "status {}",
        resposta.status()
    );
    assert_eq!(
        resposta.headers().get(header::LOCATION).unwrap(),
        "/entrar?proximo=/"
    );

    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Inexistente e fora do escopo: mesmo status e mesmo corpo, para não revelar que a fazenda existe.
#[tokio::test]
async fn inexistente_e_fora_do_escopo_saem_iguais_para_o_navegador() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = app_com_casca(&pool, build_com_casca("igualdade")).await;
    let cookie = common::sessao_para(&pool, 30).await;

    let (status_fora, corpo_fora) = status_e_corpo(
        requisitar(
            &app,
            Some(&cookie),
            Some("text/html"),
            "/empresa/11/fazenda/22",
        )
        .await,
    )
    .await;
    let (status_nao_existe, corpo_nao_existe) = status_e_corpo(
        requisitar(
            &app,
            Some(&cookie),
            Some("text/html"),
            "/empresa/99/fazenda/99",
        )
        .await,
    )
    .await;
    assert_eq!(status_fora, StatusCode::NOT_FOUND);
    assert_eq!(status_fora, status_nao_existe);
    assert_eq!(corpo_fora, corpo_nao_existe);

    common::limpar(&base, &nome).await;
    pool.close().await;
}

// A página "Formulário vencido" é resposta de navegador como as outras: sai com CSP, XFO, nosniff e Referrer-Policy.
// Antes, `proteger_mutacao` ficava por fora de `cabecalhos` e o 403 de CSRF saía sem esses cabeçalhos.
#[tokio::test]
async fn formulario_vencido_sai_com_cabecalhos_de_seguranca() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = app_com_casca(&pool, build_com_casca("csrf-cabecalhos")).await;
    let cookie = common::sessao_para(&pool, 30).await;

    let resposta = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri("/esqueci-senha")
                .header(header::COOKIE, cookie.clone())
                .header(header::ORIGIN, "https://exemplo.test")
                .header(header::CONTENT_LENGTH, "0")
                .header(header::ACCEPT, "text/html")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::FORBIDDEN);
    let cabecalhos = resposta.headers();
    assert!(
        cabecalhos.get(header::CONTENT_SECURITY_POLICY).is_some(),
        "CSP ausente na página de formulário vencido"
    );
    assert_eq!(cabecalhos.get("x-frame-options").unwrap(), "DENY");
    assert_eq!(cabecalhos.get("x-content-type-options").unwrap(), "nosniff");
    assert!(cabecalhos.get("referrer-policy").is_some());

    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Pedido JSON mantém o corpo de antes (o texto curto), mesmo com o status de erro.
#[tokio::test]
async fn pedido_json_continua_com_o_corpo_de_antes() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = app_com_casca(&pool, build_com_casca("json")).await;
    let cookie = common::sessao_para(&pool, 30).await;

    let (status, corpo) = status_e_corpo(
        requisitar(
            &app,
            Some(&cookie),
            Some("application/json"),
            "/empresa/11/fazenda/22",
        )
        .await,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(corpo, b"nao encontrado");

    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Sem Accept (cliente que não é navegador) o corpo também fica como estava.
#[tokio::test]
async fn sem_accept_html_o_corpo_continua_o_texto_curto() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = app_com_casca(&pool, build_com_casca("sem-accept")).await;
    let cookie = common::sessao_para(&pool, 30).await;

    let (status, corpo) =
        status_e_corpo(requisitar(&app, Some(&cookie), None, "/empresa/11/fazenda/22").await).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(corpo, b"nao encontrado");

    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Id que não é inteiro (letra, sinal, espaço, decimal) não tem fazenda: o navegador recebe a página 404, igual ao inexistente.
#[tokio::test]
async fn id_nao_inteiro_recebe_a_pagina_404() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = app_com_casca(&pool, build_com_casca("id-nao-inteiro")).await;
    let cookie = common::sessao_para(&pool, 30).await;

    for uri in [
        "/empresa/abc/fazenda/22",
        "/empresa/11/fazenda/-1",
        "/empresa/11/fazenda/2.5",
        "/empresa/11/fazenda/%20",
    ] {
        let (status, corpo) =
            status_e_corpo(requisitar(&app, Some(&cookie), Some("text/html"), uri).await).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "status de {uri}");
        let texto = String::from_utf8(corpo).unwrap();
        assert!(
            texto.contains("<h1>Página não encontrada</h1>"),
            "página de {uri}: {texto}"
        );
    }

    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Saturação de leitura pedida pelo navegador: 503 com Retry-After sai como página própria, sem a casca do SvelteKit
// (a casca abriria a página normal e os dados chegariam depois).
#[tokio::test]
async fn saturacao_pedida_pelo_navegador_sai_como_pagina_de_erro_com_retry_after() {
    let (pool, base, nome, raiz) = common::raster::banco_raster_isolado().await;
    let casca = build_com_casca("saturacao");
    let segredo = common::banco_apoio::segredo(&pool).await;
    // Limite 0: a leitura do tile é recusada na hora com 503 `ocupado` e Retry-After.
    let app = web::roteador_com_leituras(
        pool.clone(),
        common::chave_teste(),
        "https://exemplo.test",
        false,
        segredo,
        Some(raiz.path().to_path_buf()),
        0,
        Some(casca),
    );
    let cookie = common::sessao_para(&pool, 30).await;
    let (x, y) = common::raster::tile_do_centro();
    let uri = format!(
        "/empresa/10/fazenda/20/raster/{}/tile/6/{x}/{y}",
        common::raster::RASTER_OK
    );
    let resposta = app
        .clone()
        .oneshot(
            Request::builder()
                .method("GET")
                .uri(uri)
                .header(header::COOKIE, cookie)
                .header(header::ACCEPT, "text/html,application/xhtml+xml")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(resposta.headers()[header::RETRY_AFTER], "1");
    let corpo = to_bytes(resposta.into_body(), 64 * 1024).await.unwrap();
    let texto = String::from_utf8_lossy(&corpo);
    assert!(texto.contains("<h1>Erro no servidor</h1>"), "{texto}");
    assert!(texto.contains("<div class=\"ag-publica\">"), "{texto}");
    assert!(
        !texto.contains("CASCA-SPA"),
        "a casca do SvelteKit não entra no erro do servidor: {texto}"
    );
    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Form de navegador com token vencido (sem X-CSRF-Token): 403 com a página "Formulário vencido" do Django (403_csrf.html),
// não "Acesso negado" nem a casca. Sem Accept de navegador, o 403 segue vazio (cliente de API).
#[tokio::test]
async fn form_de_navegador_sem_token_csrf_recebe_formulario_vencido() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = app_com_casca(&pool, build_com_casca("csrf-vencido")).await;
    let cookie = common::sessao_para(&pool, 30).await;

    let pedido = |accept: &str| {
        Request::builder()
            .method("POST")
            .uri("/esqueci-senha")
            .header(header::COOKIE, cookie.clone())
            .header(header::ORIGIN, "https://exemplo.test")
            .header(header::CONTENT_LENGTH, "0")
            .header(header::ACCEPT, accept)
            .body(Body::empty())
            .unwrap()
    };

    let resposta = app.clone().oneshot(pedido("text/html")).await.unwrap();
    assert_eq!(resposta.status(), StatusCode::FORBIDDEN);
    assert_eq!(
        resposta.headers().get(header::CACHE_CONTROL).unwrap(),
        "private, no-cache"
    );
    let (_, corpo) = status_e_corpo(resposta).await;
    let texto = String::from_utf8(corpo).unwrap();
    assert!(texto.contains("<h1>Formulário vencido</h1>"), "{texto}");
    assert!(
        texto.contains("<title>Formulário vencido · AgriOn</title>"),
        "{texto}"
    );
    assert!(!texto.contains("Acesso negado"), "{texto}");
    assert!(!texto.contains("CASCA-SPA"), "{texto}");

    // Caso infeliz: quem pede JSON segue com o 403 vazio de antes (o front mostra a mensagem própria).
    let resposta_json = app
        .clone()
        .oneshot(pedido("application/json"))
        .await
        .unwrap();
    assert_eq!(resposta_json.status(), StatusCode::FORBIDDEN);
    let (_, corpo_json) = status_e_corpo(resposta_json).await;
    assert!(
        corpo_json.is_empty(),
        "{}",
        String::from_utf8_lossy(&corpo_json)
    );

    common::limpar(&base, &nome).await;
    pool.close().await;
}

const META_CSP: &str =
    "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self'\">";

fn build_spa_com_paginas(nome: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("phati-spa-{nome}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let arquivos = [
        ("spa.html", "CASCA-SPA"),
        ("trocar-senha/index.html", "CASCA-TROCAR-SENHA"),
        ("pessoas/index.html", "CASCA-PESSOAS"),
        ("pessoas/convidar/index.html", "CASCA-CONVIDAR"),
        ("pessoas/convites/index.html", "CASCA-CONVITES"),
        ("empresas/nova/index.html", "CASCA-EMPRESA-NOVA"),
    ];
    for (caminho, marca) in arquivos {
        let arquivo = dir.join(caminho);
        std::fs::create_dir_all(arquivo.parent().unwrap()).unwrap();
        std::fs::write(
            arquivo,
            format!("<!doctype html><html><head>{META_CSP}<title>{marca}</title></head><body>{marca}</body></html>"),
        )
        .unwrap();
    }
    dir
}

const CASOS_SPA: [(&str, &str); 14] = [
    ("/trocar-senha", "CASCA-TROCAR-SENHA"),
    ("/trocar-senha/", "CASCA-TROCAR-SENHA"),
    ("/pessoas", "CASCA-PESSOAS"),
    ("/pessoas/", "CASCA-PESSOAS"),
    ("/pessoas/convidar", "CASCA-CONVIDAR"),
    ("/pessoas/convidar/", "CASCA-CONVIDAR"),
    ("/pessoas/convites", "CASCA-CONVITES"),
    ("/pessoas/convites/", "CASCA-CONVITES"),
    ("/empresas/nova", "CASCA-EMPRESA-NOVA"),
    ("/empresas/nova/", "CASCA-EMPRESA-NOVA"),
    ("/empresa/3/cargos", "CASCA-SPA"),
    ("/empresa/3/cargos/", "CASCA-SPA"),
    ("/empresa/3/categorias-de-dado", "CASCA-SPA"),
    ("/empresa/3/categorias-de-dado/", "CASCA-SPA"),
];

const ARQUIVOS_CRUS_SPA: [&str; 6] = [
    "/spa.html",
    "/trocar-senha/index.html",
    "/pessoas/index.html",
    "/pessoas/convidar/index.html",
    "/pessoas/convites/index.html",
    "/empresas/nova/index.html",
];

// Todas as páginas SPA autenticadas: com e sem barra final (o kit usa `trailingSlash = always`) entregam a casca só com
// sessão; sem sessão redirecionam ao login; o HTML cru do build não sai pelo `servir`.
#[tokio::test]
async fn paginas_spa_respondem_com_e_sem_barra_e_bloqueiam_o_html_cru() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let dir = build_spa_com_paginas("todas");
    let app = app_com_casca(&pool, dir.clone()).await;
    let cookie = common::sessao_para(&pool, 30).await;

    for (caminho, marca) in CASOS_SPA {
        let com_sessao = requisitar(&app, Some(&cookie), Some("text/html"), caminho).await;
        assert_eq!(com_sessao.status(), StatusCode::OK, "{caminho}");
        let (_, corpo) = status_e_corpo(com_sessao).await;
        let texto = String::from_utf8(corpo).unwrap();
        assert!(texto.contains(marca), "{caminho}: {texto}");

        let sem_sessao = requisitar(&app, None, Some("text/html"), caminho).await;
        assert!(
            sem_sessao.status().is_redirection(),
            "{caminho} sem sessão: {}",
            sem_sessao.status()
        );
        assert!(
            sem_sessao
                .headers()
                .get(header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .is_some_and(|v| v.starts_with("/entrar")),
            "{caminho} sem sessão sem destino de login"
        );
        let (_, corpo) = status_e_corpo(sem_sessao).await;
        assert!(
            !String::from_utf8(corpo).unwrap().contains(marca),
            "{caminho} entregou a casca sem sessão"
        );
    }

    for caminho in ARQUIVOS_CRUS_SPA {
        let resposta = requisitar(&app, Some(&cookie), Some("text/html"), caminho).await;
        assert_eq!(resposta.status(), StatusCode::NOT_FOUND, "{caminho}");
        let (_, corpo) = status_e_corpo(resposta).await;
        assert!(
            !String::from_utf8(corpo).unwrap().contains("CASCA-"),
            "{caminho} entregou HTML cru do build"
        );
    }

    std::fs::remove_dir_all(dir).unwrap();
    common::limpar(&base, &nome).await;
    pool.close().await;
}

// Rotas SvelteKit com ssr=false não podem cair no fallback estático: o axum entrega spa.html só com sessão.
#[tokio::test]
async fn paginas_de_gestao_entregam_casca_spa_com_sessao_e_redirecionam_sem_sessao() {
    let (pool, base, nome) = common::banco_catalogo_isolado().await;
    let app = app_com_casca(&pool, build_com_casca("gestao")).await;
    let cookie = common::sessao_para(&pool, 30).await;

    for caminho in PAGINAS_DE_GESTAO {
        let resposta = requisitar(&app, Some(&cookie), Some("text/html"), caminho).await;
        assert_eq!(resposta.status(), StatusCode::OK, "{caminho}");
        assert_eq!(
            resposta.headers().get(header::CACHE_CONTROL).unwrap(),
            "private, no-cache"
        );
        let (_, corpo) = status_e_corpo(resposta).await;
        assert!(
            String::from_utf8(corpo).unwrap().contains("CASCA-SPA"),
            "{caminho}"
        );

        let uri = format!("{caminho}?aba=permissoes");
        let sem_sessao = requisitar(&app, None, Some("text/html"), &uri).await;
        assert_eq!(sem_sessao.status(), StatusCode::SEE_OTHER, "{caminho}");
        assert_eq!(
            sem_sessao
                .headers()
                .get(header::LOCATION)
                .unwrap()
                .to_str()
                .unwrap(),
            format!("/entrar?aviso=sessao_expirada&proximo={caminho}?aba=permissoes"),
            "{caminho}"
        );
    }

    let externo = requisitar(
        &app,
        None,
        Some("text/html"),
        "/empresa/3/cargos?proximo=%2F%2Fevil.test",
    )
    .await;
    assert_eq!(
        externo
            .headers()
            .get(header::LOCATION)
            .unwrap()
            .to_str()
            .unwrap(),
        "/entrar?aviso=sessao_expirada&proximo=/empresa/3/cargos?proximo=%252F%252Fevil.test"
    );

    common::limpar(&base, &nome).await;
    pool.close().await;
}
