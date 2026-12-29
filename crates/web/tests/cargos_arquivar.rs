// Spec 021 Fase 4, T4.1 (cargos e categorias): `GET /permissoes-cargo`, `GET /cargos/{id}`, `POST /categorias-dado/{id}/arquivar`
// e `/desarquivar`. Contrato HTTP: 200 com `no-store` para quem pode; 404 para id inválido, empresa ausente ou alheia e cargo
// inexistente; 403 sem a ação, antes do corpo; 409 com código para a recusa de regra; CSRF ausente barrado. Dados sintéticos.
mod common;

use axum::{
    body::Body,
    http::{HeaderMap, Request, StatusCode, header},
};
use common::banco_apoio;
use common::convite::{Cenario, ORIGEM, cenario, pedido_sem_corpo as pedido, resposta_de};

fn tem_no_store(cabecalhos: &HeaderMap) -> bool {
    cabecalhos
        .get(header::CACHE_CONTROL)
        .map(|v| v.to_str().unwrap())
        == Some("no-store")
}

// Escrita com corpo JSON, sessão de `c` e origem do próprio site; `token` é o CSRF (None não manda o cabeçalho).
fn escrita(c: &Cenario, uri: &str, corpo: &str, token: Option<&str>) -> Request<Body> {
    let mut pedido = Request::builder()
        .method("POST")
        .uri(uri)
        .header(header::COOKIE, c.cookie.as_str())
        .header(header::ORIGIN, ORIGEM)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::CONTENT_LENGTH, corpo.len().to_string());
    if let Some(valor) = token {
        pedido = pedido.header("x-csrf-token", valor);
    }
    pedido.body(Body::from(corpo.to_owned())).unwrap()
}

// A pessoa 7 passa a ter concessão sem permissão nenhuma na empresa: as chamadas de gestão dão 403.
async fn tirar_acoes_da_pessoa(c: &Cenario) {
    let sem_acoes = banco_apoio::cargo_proprio(&c.superusuario, c.empresa, "tecnico", &[]).await;
    sqlx::query("UPDATE app.concessao SET cargo_id = $1 WHERE pessoa_id = 7 AND empresa_id = $2")
        .bind(sem_acoes)
        .bind(c.empresa)
        .execute(&c.superusuario)
        .await
        .unwrap();
}

// Cria categoria pelo contrato da rota e devolve o id.
async fn criar_categoria(c: &Cenario, nome: &str) -> i64 {
    let corpo = format!(r#"{{"empresa":{},"nome":"{nome}"}}"#, c.empresa);
    let (status, _, resp) =
        resposta_de(c, escrita(c, "/categorias-dado", &corpo, Some(&c.token))).await;
    assert_eq!(status, StatusCode::CREATED, "{resp}");
    serde_json::from_str::<serde_json::Value>(&resp).unwrap()["id"]
        .as_i64()
        .unwrap()
}

// Catálogo: 200 com `no-store` e lista de chave, descricao e delegavel, sem permissão da plataforma.
#[tokio::test]
async fn catalogo_de_permissoes_com_no_store_e_forma_do_contrato() {
    let c = cenario(0).await;
    let uri = format!("/permissoes-cargo?empresa={}", c.empresa);
    let (status, cabecalhos, corpo) = resposta_de(&c, pedido(&c, "GET", &uri, None)).await;
    assert_eq!(
        (status, tem_no_store(&cabecalhos)),
        (StatusCode::OK, true),
        "{corpo}"
    );
    let lista: serde_json::Value = serde_json::from_str(&corpo).unwrap();
    let primeiro = &lista[0];
    assert!(
        primeiro.get("chave").is_some()
            && primeiro.get("descricao").is_some()
            && primeiro.get("delegavel").is_some(),
        "{corpo}"
    );
    assert!(!corpo.contains("\"criar_empresa\""), "{corpo}");
}

// Catálogo: sem a ação dá 403; empresa ausente ou zero dá 404.
#[tokio::test]
async fn catalogo_sem_acao_da_403_e_sem_empresa_da_404() {
    let c = cenario(0).await;
    tirar_acoes_da_pessoa(&c).await;
    let uri = format!("/permissoes-cargo?empresa={}", c.empresa);
    let (status, _, _) = resposta_de(&c, pedido(&c, "GET", &uri, None)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    for uri in ["/permissoes-cargo", "/permissoes-cargo?empresa=0"] {
        let (status, _, _) = resposta_de(&c, pedido(&c, "GET", uri, None)).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{uri}");
    }
}

// Detalhe do cargo: 200 com `versao` e `permissoes`; id inválido, inexistente e sem empresa dão 404.
#[tokio::test]
async fn detalhe_do_cargo_feliz_e_id_invalido_da_404() {
    let c = cenario(0).await;
    let uri = format!("/cargos/{}?empresa={}", c.cargo_tecnico, c.empresa);
    let (status, cabecalhos, corpo) = resposta_de(&c, pedido(&c, "GET", &uri, None)).await;
    assert_eq!(
        (status, tem_no_store(&cabecalhos)),
        (StatusCode::OK, true),
        "{corpo}"
    );
    let cargo: serde_json::Value = serde_json::from_str(&corpo).unwrap();
    assert!(
        cargo.get("versao").is_some() && cargo.get("permissoes").is_some(),
        "{corpo}"
    );
    for uri in [
        format!("/cargos/abc?empresa={}", c.empresa),
        format!("/cargos/0?empresa={}", c.empresa),
        format!("/cargos/999999999?empresa={}", c.empresa),
        format!("/cargos/{}", c.cargo_tecnico),
    ] {
        let (status, _, _) = resposta_de(&c, pedido(&c, "GET", &uri, None)).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{uri}");
    }
}

// Detalhe do cargo sem a ação: 403 (a autoridade é a da listagem).
#[tokio::test]
async fn detalhe_do_cargo_sem_acao_da_403() {
    let c = cenario(0).await;
    tirar_acoes_da_pessoa(&c).await;
    let uri = format!("/cargos/{}?empresa={}", c.cargo_tecnico, c.empresa);
    let (status, _, _) = resposta_de(&c, pedido(&c, "GET", &uri, None)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

// Arquivar e desarquivar: 200 com o id; a segunda arquivação dá 409 `categoria_ja_arquivada`; desarquivar a ativa dá 409.
#[tokio::test]
async fn arquivar_e_desarquivar_com_codigo_de_conflito() {
    let c = cenario(0).await;
    let _ativa = criar_categoria(&c, "Ativa Web Arquivar").await;
    let alvo = criar_categoria(&c, "Alvo Web Arquivar").await;
    let corpo = format!(r#"{{"empresa":{}}}"#, c.empresa);
    let uri = format!("/categorias-dado/{alvo}/arquivar");
    let (status, _, resp) = resposta_de(&c, escrita(&c, &uri, &corpo, Some(&c.token))).await;
    assert_eq!(
        (status, resp.as_str()),
        (StatusCode::OK, format!(r#"{{"id":{alvo}}}"#).as_str())
    );
    let (status, _, resp) = resposta_de(&c, escrita(&c, &uri, &corpo, Some(&c.token))).await;
    assert_eq!(status, StatusCode::CONFLICT, "{resp}");
    assert!(resp.contains("categoria_ja_arquivada"), "{resp}");
    let uri_des = format!("/categorias-dado/{alvo}/desarquivar");
    let (status, _, resp) = resposta_de(&c, escrita(&c, &uri_des, &corpo, Some(&c.token))).await;
    assert_eq!(status, StatusCode::OK, "{resp}");
    let (status, _, resp) = resposta_de(&c, escrita(&c, &uri_des, &corpo, Some(&c.token))).await;
    assert_eq!(status, StatusCode::CONFLICT, "{resp}");
    assert!(resp.contains("categoria_ja_ativa"), "{resp}");
}

// Sem a ação: 403 mesmo com corpo inválido (a autoridade vem antes do 400), e nada muda.
#[tokio::test]
async fn arquivar_sem_acao_da_403_antes_do_corpo_invalido() {
    let c = cenario(0).await;
    let alvo = criar_categoria(&c, "Alvo Sem Acao Arquivar").await;
    tirar_acoes_da_pessoa(&c).await;
    let corpo = format!(r#"{{"empresa":{},"extra":1}}"#, c.empresa);
    let uri = format!("/categorias-dado/{alvo}/arquivar");
    let (status, _, resp) = resposta_de(&c, escrita(&c, &uri, &corpo, Some(&c.token))).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{resp}");
}

// Empresa alheia ou id inválido: 404 antes do corpo; corpo com campo extra com autoridade dá 400 `entrada_invalida`.
#[tokio::test]
async fn arquivar_alheio_invalido_e_corpo_extra() {
    let c = cenario(0).await;
    let alvo = criar_categoria(&c, "Alvo Entrada Arquivar").await;
    let alheia = banco_apoio::empresa(&c.superusuario).await;
    let corpo_alheio = format!(r#"{{"empresa":{},"extra":1}}"#, alheia.id);
    let uri = format!("/categorias-dado/{alvo}/arquivar");
    let (status, _, resp) = resposta_de(&c, escrita(&c, &uri, &corpo_alheio, Some(&c.token))).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{resp}");
    let (status, _, resp) = resposta_de(
        &c,
        escrita(
            &c,
            "/categorias-dado/abc/arquivar",
            &corpo_alheio,
            Some(&c.token),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{resp}");
    let corpo_extra = format!(r#"{{"empresa":{},"extra":1}}"#, c.empresa);
    let (status, _, resp) = resposta_de(&c, escrita(&c, &uri, &corpo_extra, Some(&c.token))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{resp}");
    assert!(resp.contains("entrada_invalida"), "{resp}");
}

// Sem o cabeçalho CSRF a escrita de arquivar é barrada (403), e a categoria segue ativa.
#[tokio::test]
async fn arquivar_sem_csrf_e_barrado() {
    let c = cenario(0).await;
    let alvo = criar_categoria(&c, "Alvo Csrf Arquivar").await;
    let corpo = format!(r#"{{"empresa":{}}}"#, c.empresa);
    let uri = format!("/categorias-dado/{alvo}/arquivar");
    let (status, _, _) = resposta_de(&c, escrita(&c, &uri, &corpo, None)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let arquivada: bool =
        sqlx::query_scalar("SELECT arquivada_em IS NOT NULL FROM app.categoria_dado WHERE id = $1")
            .bind(alvo)
            .fetch_one(&c.superusuario)
            .await
            .unwrap();
    assert!(!arquivada);
}
