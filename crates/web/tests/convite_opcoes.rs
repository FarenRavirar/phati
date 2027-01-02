// Spec 021 Fase 4: `GET /convites/opcoes?empresa=<id>` (opções de convite de quem chama). Contrato HTTP: 200 com
// `no-store` para quem convida; 403 sem corpo para quem tem concessão mas nenhum convite possível; 404 para empresa
// ausente, zero, não numérica ou sem concessão; sem sessão, sem lista. A regra fica no banco
// (`crates/banco/tests/convite_opcoes.rs`). Dados sintéticos (common::convite).
mod common;

use axum::http::{HeaderMap, Request, StatusCode, header};
use common::convite::{Cenario, cenario, pedido_sem_corpo as pedido, resposta_de};

fn tem_no_store(cabecalhos: &HeaderMap) -> bool {
    cabecalhos
        .get(header::CACHE_CONTROL)
        .map(|v| v.to_str().unwrap())
        == Some("no-store")
}

// A pessoa 7 (a do login do cenário) passa a ter concessão de Técnico sem permissão de convite na empresa.
async fn tirar_convite_da_pessoa(c: &Cenario) {
    let sem_acoes: i64 = sqlx::query_scalar(
        "INSERT INTO app.cargo (empresa_id, nome, nivel, base, de_base, versao) \
         VALUES ($1, 'Sem convite', 3, 'tecnico', false, 1) RETURNING id",
    )
    .bind(c.empresa)
    .fetch_one(&c.superusuario)
    .await
    .unwrap();
    sqlx::query("UPDATE app.concessao SET cargo_id = $1 WHERE pessoa_id = 7 AND empresa_id = $2")
        .bind(sem_acoes)
        .bind(c.empresa)
        .execute(&c.superusuario)
        .await
        .unwrap();
}

// Administrador do cenário: 200, `no-store`, cargos e lugares na forma do contrato, sem dado de pessoa.
#[tokio::test]
async fn opcoes_de_quem_convida_com_no_store_e_forma_do_contrato() {
    let c = cenario(0).await;
    let uri = format!("/convites/opcoes?empresa={}", c.empresa);
    let (status, cabecalhos, corpo) = resposta_de(&c, pedido(&c, "GET", &uri, None)).await;
    assert_eq!(
        (status, tem_no_store(&cabecalhos)),
        (StatusCode::OK, true),
        "{corpo}"
    );
    let opcoes: serde_json::Value = serde_json::from_str(&corpo).unwrap();
    assert!(
        opcoes["cargos"].as_array().is_some_and(|v| !v.is_empty()),
        "{corpo}"
    );
    assert!(opcoes["categorias"].is_array(), "{corpo}");
    let lugares = opcoes["lugares"].as_array().unwrap();
    assert!(
        lugares
            .iter()
            .any(|l| l["onde"] == "Empresa inteira" && l["fazenda_id"].is_null()),
        "{corpo}"
    );
    assert!(
        !corpo.contains("cpf") && !corpo.contains("senha_hash"),
        "{corpo}"
    );
}

// Convidante com concessão temporária continua recebendo 200, e a combinação traz o limite de fim para a tela.
#[tokio::test]
async fn convidante_temporario_recebe_200_com_limite_na_combinacao() {
    let c = cenario(0).await;
    let cargo: i64 = sqlx::query_scalar(
        "INSERT INTO app.cargo (empresa_id, nome, nivel, base, de_base, versao) \
         VALUES ($1, 'Curador temporario', 3, 'curador', false, 1) RETURNING id",
    )
    .bind(c.empresa)
    .fetch_one(&c.superusuario)
    .await
    .unwrap();
    let alvo: i64 = sqlx::query_scalar(
        "INSERT INTO app.cargo (empresa_id, nome, nivel, base, de_base, versao) \
         VALUES ($1, 'Usuario sem permissao', 1, 'usuario', false, 1) RETURNING id",
    )
    .bind(c.empresa)
    .fetch_one(&c.superusuario)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE app.concessao SET cargo_id = $1, fim = '2999-06-01T00:00:00Z' \
          WHERE pessoa_id = 7 AND empresa_id = $2",
    )
    .bind(cargo)
    .bind(c.empresa)
    .execute(&c.superusuario)
    .await
    .unwrap();
    let uri = format!("/convites/opcoes?empresa={}", c.empresa);
    let (status, _, corpo) = resposta_de(&c, pedido(&c, "GET", &uri, None)).await;
    assert_eq!(status, StatusCode::OK, "{corpo}");
    let opcoes: serde_json::Value = serde_json::from_str(&corpo).unwrap();
    let combinacoes = opcoes["combinacoes"].as_array().unwrap();
    assert!(
        combinacoes.iter().any(|k| {
            k["cargo_id"].as_i64() == Some(alvo)
                && k["fazenda_id"].as_i64() == Some(c.fazenda)
                && k["fim_limite"] == "2999-06-01T00:00:00Z"
        }),
        "limite de fim na combinação da fazenda: {corpo}"
    );
    c.fechar().await;
}

// Quem tem concessão mas nenhum convite possível: 403 sem corpo, com `no-store`.
#[tokio::test]
async fn sem_permissao_de_convite_recebe_403() {
    let c = cenario(0).await;
    tirar_convite_da_pessoa(&c).await;
    let uri = format!("/convites/opcoes?empresa={}", c.empresa);
    let (status, cabecalhos, corpo) = resposta_de(&c, pedido(&c, "GET", &uri, None)).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{corpo}");
    assert!(corpo.is_empty(), "{corpo}");
    assert!(tem_no_store(&cabecalhos));
}

// Empresa ausente, zero, não numérica ou alheia dá 404 sem corpo.
#[tokio::test]
async fn empresa_ausente_invalida_ou_alheia_da_404() {
    let c = cenario(0).await;
    for uri in [
        "/convites/opcoes".to_owned(),
        "/convites/opcoes?empresa=abc".to_owned(),
        "/convites/opcoes?empresa=0".to_owned(),
        "/convites/opcoes?empresa=999999999".to_owned(),
    ] {
        let (status, _, corpo) = resposta_de(&c, pedido(&c, "GET", &uri, None)).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{uri}: {corpo}");
    }
}

// Sem sessão, nenhuma lista de opções: redireciona para o login.
#[tokio::test]
async fn sem_sessao_nao_lista_opcoes() {
    let c = cenario(0).await;
    let uri = format!("/convites/opcoes?empresa={}", c.empresa);
    let sem_cookie = Request::builder()
        .method("GET")
        .uri(&uri)
        .body(axum::body::Body::empty())
        .unwrap();
    let (status, _, corpo) = resposta_de(&c, sem_cookie).await;
    assert_ne!(status, StatusCode::OK, "{corpo}");
    assert!(!corpo.contains("\"lugares\""), "{corpo}");
}
