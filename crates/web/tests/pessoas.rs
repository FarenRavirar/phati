// Spec 021 Fase 4, fatia 2 (`GET /pessoas`): contrato HTTP, limite 0/101, página inválida, empresa ausente, no-store e
// ausência de CPF e hash na resposta. As regras de alcance estão no banco (`crates/banco/tests/pessoas_lista.rs`).
// Dados sintéticos (common::convite, pessoa 7 Administradora da empresa de teste).
mod common;

use axum::{
    body::Body,
    http::{HeaderMap, Request, StatusCode, header},
};
use common::convite::{Cenario, cenario, pedido_sem_corpo, resposta_de};

// Pedido da API de pessoas: com `Accept: application/json`, como a tela manda. Sem ele a rota entrega a casca.
fn pedido(c: &Cenario, metodo: &str, uri: &str, token: Option<&str>) -> Request<Body> {
    let mut pedido = pedido_sem_corpo(c, metodo, uri, token);
    pedido
        .headers_mut()
        .insert(header::ACCEPT, "application/json".parse().unwrap());
    pedido
}

const CASCA_PESSOAS: &str = "<!doctype html><html><head><meta http-equiv=\"content-security-policy\" content=\"default-src 'self'\"><title>Pessoas</title></head><body>casca</body></html>";

fn dir_com_casca_pessoas(nome: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("phati-{nome}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(dir.join("pessoas")).unwrap();
    std::fs::write(dir.join("pessoas/index.html"), CASCA_PESSOAS).unwrap();
    dir
}

fn tem_no_store(cabecalhos: &HeaderMap) -> bool {
    cabecalhos
        .get(header::CACHE_CONTROL)
        .map(|v| v.to_str().unwrap())
        == Some("no-store")
}

// Lista feliz: 200, `no-store`, a Administradora aparece com `ultimo_acesso` (ela pode ver), e a resposta não traz CPF
// nem hash de senha.
#[tokio::test]
async fn lista_da_empresa_com_no_store_sem_cpf_nem_hash() {
    let c: Cenario = cenario(0).await;
    let uri = format!("/pessoas?empresa={}", c.empresa);
    let (status, cabecalhos, corpo) = resposta_de(&c, pedido(&c, "GET", &uri, None)).await;
    assert_eq!(status, StatusCode::OK, "{corpo}");
    assert!(tem_no_store(&cabecalhos));
    let valor: serde_json::Value = serde_json::from_str(&corpo).unwrap();
    assert_eq!(valor["pagina"], 1);
    assert_eq!(valor["limite"], 30, "sem `limite` a API usa 30 (T4.7)");
    assert!(valor["total"].as_i64().unwrap() >= 1, "{corpo}");
    let primeiro = &valor["itens"][0];
    assert!(
        primeiro.get("ultimo_acesso").is_some(),
        "administrador vê o último acesso: {corpo}"
    );
    assert!(!corpo.contains("cpf"), "sem CPF: {corpo}");
    assert!(!corpo.contains("senha_hash"), "sem hash: {corpo}");
}

// Limite fora da faixa (0 e 101) é recusado com 400; o teto 100 passa.
#[tokio::test]
async fn limite_zero_e_cento_e_um_sao_recusados_e_cem_passa() {
    let c = cenario(0).await;
    for limite in ["0", "101", "abc"] {
        let uri = format!("/pessoas?empresa={}&limite={limite}", c.empresa);
        let (status, _, corpo) = resposta_de(&c, pedido(&c, "GET", &uri, None)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "limite {limite}: {corpo}");
        assert!(corpo.contains("limite_invalido"), "{corpo}");
    }
    let uri = format!("/pessoas?empresa={}&limite=100", c.empresa);
    let (status, _, _) = resposta_de(&c, pedido(&c, "GET", &uri, None)).await;
    assert_eq!(status, StatusCode::OK);
}

// Página inválida (texto ou zero) vira a primeira; página acima da última vira a última (`get_page`).
#[tokio::test]
async fn pagina_invalida_vira_primeira_e_alem_da_ultima_vira_a_ultima() {
    let c = cenario(0).await;
    let uri = format!("/pessoas?empresa={}&pagina=abc", c.empresa);
    let (_, _, corpo) = resposta_de(&c, pedido(&c, "GET", &uri, None)).await;
    let valor: serde_json::Value = serde_json::from_str(&corpo).unwrap();
    assert_eq!(valor["pagina"], 1);
    let uri = format!("/pessoas?empresa={}&pagina=9999", c.empresa);
    let (_, _, corpo) = resposta_de(&c, pedido(&c, "GET", &uri, None)).await;
    let valor: serde_json::Value = serde_json::from_str(&corpo).unwrap();
    let total = valor["total"].as_i64().unwrap();
    let ultima = ((total + 24) / 25).max(1);
    assert_eq!(
        valor["pagina"], ultima,
        "página acima da última vira a última: {corpo}"
    );
}

// Empresa ausente, não numérica ou sem concessão da pessoa: 404 sem corpo.
#[tokio::test]
async fn empresa_ausente_invalida_ou_alheia_da_404() {
    let c = cenario(0).await;
    for uri in [
        "/pessoas".to_owned(),
        "/pessoas?empresa=abc".to_owned(),
        "/pessoas?empresa=0".to_owned(),
        "/pessoas?empresa=999999999".to_owned(),
    ] {
        let (status, _, corpo) = resposta_de(&c, pedido(&c, "GET", &uri, None)).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{uri}: {corpo}");
    }
}

// Sem sessão: a rota não responde a lista; redireciona para o login, com `no-store`.
#[tokio::test]
async fn sem_sessao_nao_lista_e_redireciona_para_login() {
    let c = cenario(0).await;
    let uri = format!("/pessoas?empresa={}", c.empresa);
    let sem_cookie = Request::builder()
        .method("GET")
        .uri(&uri)
        .body(Body::empty())
        .unwrap();
    let (status, cabecalhos, corpo) = resposta_de(&c, sem_cookie).await;
    assert!(status.is_redirection(), "{status}: {corpo}");
    assert!(!corpo.contains("itens"), "{corpo}");
    assert!(tem_no_store(&cabecalhos));
}

// Navegação HTML (sem JSON) não devolve a lista: pede a casca do build. Sem build no teste, a casca é 503 `indisponivel`.
#[tokio::test]
async fn navegacao_html_nao_devolve_a_lista_e_pede_a_casca() {
    let c = cenario(0).await;
    let uri = format!("/pessoas?empresa={}", c.empresa);
    let (status, _, corpo) = resposta_de(&c, pedido_sem_corpo(&c, "GET", &uri, None)).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{corpo}");
    assert_eq!(corpo, "indisponivel");
}

// Navegação da tela (sem `Accept: application/json`) com sessão: a casca do build, com `no-store` (lista de identidade).
#[tokio::test]
async fn navegacao_sem_json_entrega_a_casca_com_sessao() {
    let dir = dir_com_casca_pessoas("pessoas-casca");
    let c = common::convite::cenario_com_build(0, Some(dir.clone())).await;
    let uri = format!("/pessoas?empresa={}", c.empresa);
    let sem_json = Request::builder()
        .method("GET")
        .uri(&uri)
        .header(header::COOKIE, c.cookie.as_str())
        .body(Body::empty())
        .unwrap();
    let (status, cabecalhos, corpo) = resposta_de(&c, sem_json).await;
    assert_eq!(status, StatusCode::OK, "{corpo}");
    assert_eq!(corpo, CASCA_PESSOAS);
    assert!(tem_no_store(&cabecalhos));
    std::fs::remove_dir_all(dir).unwrap();
}

// Sem sessão, a navegação também não recebe a casca: vai ao login (a casca não sai antes da checagem).
#[tokio::test]
async fn navegacao_sem_sessao_nao_recebe_a_casca() {
    let dir = dir_com_casca_pessoas("pessoas-casca-sem-sessao");
    let c = common::convite::cenario_com_build(0, Some(dir.clone())).await;
    let uri = format!("/pessoas?empresa={}", c.empresa);
    let sem_cookie = Request::builder()
        .method("GET")
        .uri(&uri)
        .body(Body::empty())
        .unwrap();
    let (status, _, corpo) = resposta_de(&c, sem_cookie).await;
    assert!(status.is_redirection(), "{status}: {corpo}");
    assert!(!corpo.contains("casca"), "{corpo}");
    std::fs::remove_dir_all(dir).unwrap();
}

// A casca de pessoas não sai pelo `servir` direto: `/pessoas/index.html` sem o handler dá 404.
#[tokio::test]
async fn casca_de_pessoas_nao_sai_pelo_servir_direto() {
    let dir = dir_com_casca_pessoas("pessoas-casca-servir");
    let c = common::convite::cenario_com_build(0, Some(dir.clone())).await;
    let pedido_direto = Request::builder()
        .method("GET")
        .uri("/pessoas/index.html")
        .header(header::COOKIE, c.cookie.as_str())
        .body(Body::empty())
        .unwrap();
    let (status, _, corpo) = resposta_de(&c, pedido_direto).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{corpo}");
    assert!(!corpo.contains("casca"), "{corpo}");
    std::fs::remove_dir_all(dir).unwrap();
}

// A resposta JSON traz `pode_convidar` (quem é Administradora pode) e o nome da empresa, para o cabeçalho.
#[tokio::test]
async fn lista_json_traz_pode_convidar_e_nome_da_empresa() {
    let c = cenario(0).await;
    let uri = format!("/pessoas?empresa={}", c.empresa);
    let (status, _, corpo) = resposta_de(&c, pedido(&c, "GET", &uri, None)).await;
    assert_eq!(status, StatusCode::OK, "{corpo}");
    let valor: serde_json::Value = serde_json::from_str(&corpo).unwrap();
    assert_eq!(valor["pode_convidar"], true, "{corpo}");
    assert!(
        valor["empresa_nome"]
            .as_str()
            .is_some_and(|nome| !nome.is_empty()),
        "{corpo}"
    );
}

// Negativo: com alcance de pessoas (`revogar_acesso` na empresa) mas sem `convidar_pessoa`, a lista responde 200 e
// `pode_convidar` vem `false`. A pessoa 7 troca de cargo para um só com `revogar_acesso`; a lista não some.
#[tokio::test]
async fn lista_json_pode_convidar_false_sem_convidar_pessoa() {
    let c = cenario(0).await;
    let cargo: i64 = sqlx::query_scalar(
        "INSERT INTO app.cargo (empresa_id, nome, nivel, base) VALUES ($1, 'Revoga Sintetico', 2, 'tecnico') RETURNING id",
    )
    .bind(c.empresa)
    .fetch_one(&c.superusuario)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app.cargo_permissao (cargo_id, permissao_id) SELECT $1, id FROM app.permissao WHERE chave IN ('revogar_acesso', 'ver')",
    )
    .bind(cargo)
    .execute(&c.superusuario)
    .await
    .unwrap();
    sqlx::query("UPDATE app.concessao SET cargo_id = $1 WHERE pessoa_id = 7")
        .bind(cargo)
        .execute(&c.superusuario)
        .await
        .unwrap();
    let uri = format!("/pessoas?empresa={}", c.empresa);
    let (status, _, corpo) = resposta_de(&c, pedido(&c, "GET", &uri, None)).await;
    assert_eq!(status, StatusCode::OK, "{corpo}");
    let valor: serde_json::Value = serde_json::from_str(&corpo).unwrap();
    assert_eq!(valor["pode_convidar"], false, "{corpo}");
    c.fechar().await;
}
