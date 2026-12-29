// Spec 021 Fase 4, fatia 2 (`GET /pessoas`): contrato HTTP, limite 0/101, página inválida, empresa ausente, no-store e
// ausência de CPF e hash na resposta. As regras de alcance estão no banco (`crates/banco/tests/pessoas_lista.rs`).
// Dados sintéticos (common::convite, pessoa 7 Administradora da empresa de teste).
mod common;

use axum::{
    body::Body,
    http::{HeaderMap, HeaderValue, Request, StatusCode, header},
};
use common::convite::{Cenario, cenario, pedido_sem_corpo as pedido, resposta_de};

fn tem_no_store(cabecalhos: &HeaderMap) -> bool {
    cabecalhos
        .get(header::CACHE_CONTROL)
        .map(|v| v.to_str().unwrap())
        == Some("no-store")
}

// Pedido da API: a lista só sai em JSON (`Accept: application/json`), como o cliente da tela.
fn pedido_json(c: &Cenario, uri: &str) -> Request<Body> {
    let mut pedido = pedido(c, "GET", uri, None);
    pedido
        .headers_mut()
        .insert(header::ACCEPT, HeaderValue::from_static("application/json"));
    pedido
}

// Navegação HTML (sem JSON) não devolve a lista: pede a casca do build. Sem build no teste, a casca é 503 `indisponivel`.
#[tokio::test]
async fn navegacao_html_nao_devolve_a_lista_e_pede_a_casca() {
    let c = cenario(0).await;
    let uri = format!("/pessoas?empresa={}", c.empresa);
    let (status, _, corpo) = resposta_de(&c, pedido(&c, "GET", &uri, None)).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{corpo}");
    assert_eq!(corpo, "indisponivel");
}

// Lista feliz: 200, `no-store`, a Administradora aparece com `ultimo_acesso` (ela pode ver), e a resposta não traz CPF
// nem hash de senha.
#[tokio::test]
async fn lista_da_empresa_com_no_store_sem_cpf_nem_hash() {
    let c: Cenario = cenario(0).await;
    let uri = format!("/pessoas?empresa={}", c.empresa);
    let (status, cabecalhos, corpo) = resposta_de(&c, pedido_json(&c, &uri)).await;
    assert_eq!(status, StatusCode::OK, "{corpo}");
    assert!(tem_no_store(&cabecalhos));
    let valor: serde_json::Value = serde_json::from_str(&corpo).unwrap();
    assert_eq!(valor["pagina"], 1);
    assert_eq!(valor["limite"], 25);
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
        let (status, _, corpo) = resposta_de(&c, pedido_json(&c, &uri)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "limite {limite}: {corpo}");
        assert!(corpo.contains("limite_invalido"), "{corpo}");
    }
    let uri = format!("/pessoas?empresa={}&limite=100", c.empresa);
    let (status, _, _) = resposta_de(&c, pedido_json(&c, &uri)).await;
    assert_eq!(status, StatusCode::OK);
}

// Página inválida (texto ou zero) vira a primeira; página acima da última vira a última (`get_page`).
#[tokio::test]
async fn pagina_invalida_vira_primeira_e_alem_da_ultima_vira_a_ultima() {
    let c = cenario(0).await;
    let uri = format!("/pessoas?empresa={}&pagina=abc", c.empresa);
    let (_, _, corpo) = resposta_de(&c, pedido_json(&c, &uri)).await;
    let valor: serde_json::Value = serde_json::from_str(&corpo).unwrap();
    assert_eq!(valor["pagina"], 1);
    let uri = format!("/pessoas?empresa={}&pagina=9999", c.empresa);
    let (_, _, corpo) = resposta_de(&c, pedido_json(&c, &uri)).await;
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
        let (status, _, corpo) = resposta_de(&c, pedido_json(&c, &uri)).await;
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
