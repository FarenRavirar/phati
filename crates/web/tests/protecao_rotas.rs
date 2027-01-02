// Spec 021 T2.4 e T2.5: tabela sobre TODA rota de identidade que muda estado (criar empresa, convidar, aceitar, recusar,
// cancelar e reenviar convite enviado). Para cada uma: sem token CSRF, origem estrangeira, sem sessão, corpo acima do teto,
// id hostil e id inexistente ou alheio, com as respostas conferidas (`no-store`, CSP sem `unsafe-inline`, `X-Frame-Options`).
// As regras de acesso ficam nos testes de cada rota; aqui é a camada de proteção comum. Dados sintéticos.
mod common;

use axum::{
    body::Body,
    http::{HeaderMap, Request, StatusCode, header},
};
use common::CPF_SINTETICO;
use common::convite::{Cenario, ORIGEM, cenario, convites_do_cpf, resposta_de};
use common::nova_pessoa;

const TETO_CORPO: usize = 64 * 1024;
const ID_INEXISTENTE: &str = "987654321";

// Rota de identidade de escrita com o corpo que o pedido leva (vazio quando a rota não lê corpo).
struct Rota {
    nome: &'static str,
    metodo: &'static str,
    uri: String,
    corpo: String,
}

fn rotas(c: &Cenario, convite: &str) -> Vec<Rota> {
    vec![
        Rota {
            nome: "POST /empresas",
            metodo: "POST",
            uri: "/empresas".to_owned(),
            corpo: "{}".to_owned(),
        },
        Rota {
            nome: "POST /convites",
            metodo: "POST",
            uri: "/convites".to_owned(),
            corpo: c.corpo(CPF_SINTETICO, "Nome", "x@exemplo.test"),
        },
        Rota {
            nome: "POST /convites/{id}/aceitar",
            metodo: "POST",
            uri: format!("/convites/{convite}/aceitar"),
            corpo: String::new(),
        },
        Rota {
            nome: "POST /convites/{id}/recusar",
            metodo: "POST",
            uri: format!("/convites/{convite}/recusar"),
            corpo: String::new(),
        },
        Rota {
            nome: "DELETE /convites-enviados/{id}",
            metodo: "DELETE",
            uri: format!("/convites-enviados/{convite}"),
            corpo: String::new(),
        },
        Rota {
            nome: "POST /convites-enviados/{id}/reenviar",
            metodo: "POST",
            uri: format!("/convites-enviados/{convite}/reenviar"),
            corpo: String::new(),
        },
    ]
}

// Pedido com a sessão, a origem e o token que o caller escolher. `Content-Length` vem do corpo, como no navegador.
fn pedido(
    rota: &Rota,
    cookie: Option<&str>,
    token: Option<&str>,
    origem: Option<&str>,
    corpo: String,
) -> Request<Body> {
    let mut pedido = Request::builder()
        .method(rota.metodo)
        .uri(rota.uri.as_str())
        .header(header::CONTENT_LENGTH, corpo.len().to_string());
    if !corpo.is_empty() {
        pedido = pedido.header(header::CONTENT_TYPE, "application/json");
    }
    if let Some(valor) = cookie {
        pedido = pedido.header(header::COOKIE, valor);
    }
    if let Some(valor) = token {
        pedido = pedido.header("x-csrf-token", valor);
    }
    if let Some(valor) = origem {
        pedido = pedido.header(header::ORIGIN, valor);
    }
    pedido.body(Body::from(corpo)).unwrap()
}

fn tem_no_store(cabecalhos: &HeaderMap) -> bool {
    cabecalhos
        .get(header::CACHE_CONTROL)
        .is_some_and(|valor| valor == "no-store")
}

// Toda resposta de rota de identidade tem CSP sem `unsafe-inline` e `X-Frame-Options: DENY`, inclusive as negativas.
fn conferir_cabecalhos_de_api(cabecalhos: &HeaderMap, quem: &str) {
    let csp = cabecalhos
        .get("content-security-policy")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    assert!(!csp.is_empty(), "{quem} sem CSP");
    assert!(
        !csp.contains("unsafe-inline"),
        "{quem} com unsafe-inline: {csp}"
    );
    assert_eq!(
        cabecalhos
            .get("x-frame-options")
            .map(|v| v.to_str().unwrap()),
        Some("DENY"),
        "{quem} sem X-Frame-Options DENY"
    );
}

// Convite de outra pessoa, de outra origem: a logada não é destinatária nem quem convidou.
async fn convite_alheio(c: &Cenario) -> i64 {
    let destinataria = nova_pessoa(&c.superusuario, false, None).await;
    let quem_convidou = nova_pessoa(&c.superusuario, false, None).await;
    sqlx::query_scalar(
        "INSERT INTO app.convite (pessoa_id, convidado_por_id, cargo_id, empresa_id, fazenda_id, \
         empresa_nome, cargo_nome, expira_em, enviado_em, envios) VALUES ($1, $2, $3, $4, $5, 'Empresa', 'Cargo', \
         now() + interval '7 days', now() - interval '2 minutes', 1) RETURNING id",
    )
    .bind(destinataria)
    .bind(quem_convidou)
    .bind(c.cargo_tecnico)
    .bind(c.empresa)
    .bind(c.fazenda)
    .fetch_one(&c.superusuario)
    .await
    .unwrap()
}

// Pedidos negados de uma rota: sem token, origem estrangeira, sem origem, sem sessão, sem sessão e sem token, e corpo
// acima do teto. Cada um com o status da própria negativa.
fn negados(
    c: &Cenario,
    rota: &Rota,
    grande: &str,
) -> Vec<(&'static str, Request<Body>, StatusCode)> {
    let com_sessao = Some(c.cookie.as_str());
    let token = Some(c.token.as_str());
    let proibido = StatusCode::FORBIDDEN;
    vec![
        (
            "sem token",
            pedido(rota, com_sessao, None, Some(ORIGEM), rota.corpo.clone()),
            proibido,
        ),
        (
            "origem estrangeira",
            pedido(
                rota,
                com_sessao,
                token,
                Some("https://estranho.test"),
                rota.corpo.clone(),
            ),
            proibido,
        ),
        (
            "sem origem",
            pedido(rota, com_sessao, token, None, rota.corpo.clone()),
            proibido,
        ),
        (
            "sem sessão",
            pedido(rota, None, token, Some(ORIGEM), rota.corpo.clone()),
            proibido,
        ),
        (
            "sem sessão e sem token",
            pedido(rota, None, None, Some(ORIGEM), rota.corpo.clone()),
            proibido,
        ),
        (
            "corpo acima do teto",
            pedido(rota, com_sessao, token, Some(ORIGEM), grande.to_owned()),
            StatusCode::PAYLOAD_TOO_LARGE,
        ),
    ]
}

// Cada negativa de CSRF, origem, sessão e corpo: nada executa, nenhum convite novo, e a resposta leva os cabeçalhos.
#[tokio::test]
async fn sem_token_origem_sessao_ou_com_corpo_grande_nao_executa_em_nenhuma_rota() {
    let c = cenario(1).await;
    let convite = convite_alheio(&c).await.to_string();
    let grande = "a".repeat(TETO_CORPO + 1);
    for rota in rotas(&c, &convite) {
        for (caso, pedido, esperado) in negados(&c, &rota, &grande) {
            let quem = format!("{} ({caso})", rota.nome);
            let (status, cabecalhos, _) = resposta_de(&c, pedido).await;
            assert_eq!(status, esperado, "{quem}");
            conferir_cabecalhos_de_api(&cabecalhos, &quem);
        }
    }
    // Nenhum dos pedidos negados criou convite para o CPF de teste.
    assert_eq!(convites_do_cpf(&c.superusuario, CPF_SINTETICO).await, 0);
    c.fechar().await;
}

// Ids que não são número positivo de i64: texto, zero, negativo, byte NUL codificado e 101 dígitos.
fn ids_hostis() -> Vec<String> {
    vec![
        "abc".to_owned(),
        "0".to_owned(),
        "-1".to_owned(),
        "%00".to_owned(),
        "9".repeat(101),
    ]
}

// Rota de id, pela forma `base` com `{}` no lugar do id.
fn rota_de_id(base: &'static str, metodo: &'static str, id: &str) -> Rota {
    Rota {
        nome: base,
        metodo,
        uri: base.replace("{}", id),
        corpo: String::new(),
    }
}

// Alheio e inexistente: mesmo status e mesmo corpo, com `no-store` e cabeçalhos da API.
async fn conferir_alheio_igual_a_inexistente(
    c: &Cenario,
    base: &'static str,
    metodo: &'static str,
    alheio: &str,
) {
    let inexistente = resposta_de(
        c,
        pedido(
            &rota_de_id(base, metodo, ID_INEXISTENTE),
            Some(&c.cookie),
            Some(&c.token),
            Some(ORIGEM),
            String::new(),
        ),
    )
    .await;
    let outro = resposta_de(
        c,
        pedido(
            &rota_de_id(base, metodo, alheio),
            Some(&c.cookie),
            Some(&c.token),
            Some(ORIGEM),
            String::new(),
        ),
    )
    .await;
    assert_eq!(inexistente.0, StatusCode::NOT_FOUND, "{base} inexistente");
    assert_eq!(
        outro.0, inexistente.0,
        "{base}: alheio e inexistente diferem no status"
    );
    assert_eq!(
        outro.2, inexistente.2,
        "{base}: alheio e inexistente diferem no corpo"
    );
    assert!(
        tem_no_store(&outro.1) && tem_no_store(&inexistente.1),
        "{base} sem no-store"
    );
    conferir_cabecalhos_de_api(&outro.1, base);
}

// Id hostil: 404 sem 500 e com `no-store`.
async fn conferir_ids_hostis(c: &Cenario, base: &'static str, metodo: &'static str) {
    for id in ids_hostis() {
        let (status, cabecalhos, _) = resposta_de(
            c,
            pedido(
                &rota_de_id(base, metodo, &id),
                Some(&c.cookie),
                Some(&c.token),
                Some(ORIGEM),
                String::new(),
            ),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::NOT_FOUND,
            "{base} id hostil de {} bytes",
            id.len()
        );
        assert!(tem_no_store(&cabecalhos), "{base} id hostil sem no-store");
    }
}

// Ids hostis e ids que não existem ou são de outra pessoa: 404 sem 500, e o alheio responde igual ao inexistente.
#[tokio::test]
async fn id_hostil_inexistente_e_alheio_respondem_igual_e_sem_500() {
    let c = cenario(1).await;
    let alheio = convite_alheio(&c).await.to_string();
    for (base, metodo) in [
        ("/convites/{}/aceitar", "POST"),
        ("/convites/{}/recusar", "POST"),
        ("/convites-enviados/{}", "DELETE"),
        ("/convites-enviados/{}/reenviar", "POST"),
    ] {
        conferir_alheio_igual_a_inexistente(&c, base, metodo, &alheio).await;
        conferir_ids_hostis(&c, base, metodo).await;
    }
    c.fechar().await;
}

// As duas listas de convite saem com `no-store` e com os cabeçalhos da API.
#[tokio::test]
async fn listas_de_convite_saem_com_no_store() {
    let c = cenario(1).await;
    for uri in ["/convites", "/convites-enviados"] {
        let pedido = Request::builder()
            .method("GET")
            .uri(uri)
            .header(header::COOKIE, c.cookie.as_str())
            .body(Body::empty())
            .unwrap();
        let (status, cabecalhos, _) = resposta_de(&c, pedido).await;
        assert_eq!(status, StatusCode::OK, "GET {uri}");
        assert!(tem_no_store(&cabecalhos), "GET {uri} sem no-store");
        conferir_cabecalhos_de_api(&cabecalhos, uri);
    }
    c.fechar().await;
}

// Resposta gerada pela própria rota (não pela negativa de CSRF): a pessoa sem permissão de plataforma recebe 404 de
// `POST /empresas`, com `no-store` da rota de identidade. Tirar `/empresas` de `ROTAS_IDENTIDADE` faz este teste falhar.
#[tokio::test]
async fn post_empresas_sem_plataforma_responde_404_com_no_store() {
    let c = cenario(1).await;
    let rota = Rota {
        nome: "POST /empresas",
        metodo: "POST",
        uri: "/empresas".to_owned(),
        corpo: "{}".to_owned(),
    };
    let (status, cabecalhos, _) = resposta_de(
        &c,
        pedido(
            &rota,
            Some(&c.cookie),
            Some(&c.token),
            Some(ORIGEM),
            rota.corpo.clone(),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(tem_no_store(&cabecalhos), "POST /empresas sem no-store");
    conferir_cabecalhos_de_api(&cabecalhos, "POST /empresas");
    c.fechar().await;
}
