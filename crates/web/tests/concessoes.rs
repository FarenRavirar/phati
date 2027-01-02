// Spec 021 Fase 4, T4.2 e T4.3 pela web (`POST /pessoas/{id}/concessoes`, `GET` e `POST .../revogar`): contrato HTTP, CSRF,
// formato tipado, 404 para o que não é da pessoa ou não existe, 400 para entrada e regra de categoria e período, 409 para
// concessão já revogada, e a confirmação com `no-store`. A autoridade e a atomicidade estão em
// `crates/banco/tests/concessoes_conceder_revogar.rs`. Dados sintéticos (common::convite).
mod common;

use axum::{
    body::Body,
    http::{HeaderMap, Request, StatusCode, header},
};
use common::convite::{Cenario, ORIGEM, cenario, resposta_de};
use serde_json::{Value, json};

// Pessoa 7 é a sessão do cenário (Administradora da empresa de teste).
const PESSOA: i64 = 7;

fn escrita(
    c: &Cenario,
    metodo: &str,
    uri: &str,
    corpo: &str,
    token: Option<&str>,
) -> Request<Body> {
    let mut pedido = Request::builder()
        .method(metodo)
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

fn sem_corpo(c: &Cenario, metodo: &str, uri: &str) -> Request<Body> {
    Request::builder()
        .method(metodo)
        .uri(uri)
        .header(header::COOKIE, c.cookie.as_str())
        .header(header::ORIGIN, ORIGEM)
        .header("x-csrf-token", c.token.as_str())
        .body(Body::empty())
        .unwrap()
}

fn tem_no_store(cabecalhos: &HeaderMap) -> bool {
    cabecalhos
        .get(header::CACHE_CONTROL)
        .map(|v| v.to_str().unwrap())
        == Some("no-store")
}

fn corpo_concessao(c: &Cenario, cargo: i64) -> String {
    json!({"cargo_id": cargo, "empresa_id": c.empresa, "fazenda_id": c.fazenda}).to_string()
}

async fn concessoes_de(c: &Cenario, cargo: i64) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM app.concessao WHERE pessoa_id = $1 AND cargo_id = $2 AND revogada_em IS NULL",
    )
    .bind(PESSOA)
    .bind(cargo)
    .fetch_one(&c.superusuario)
    .await
    .unwrap()
}

async fn concessao_nova(c: &Cenario, cargo: i64) -> i64 {
    sqlx::query_scalar(
        "SELECT id FROM app.concessao WHERE pessoa_id = $1 AND cargo_id = $2 AND revogada_em IS NULL ORDER BY id DESC LIMIT 1",
    )
    .bind(PESSOA)
    .bind(cargo)
    .fetch_one(&c.superusuario)
    .await
    .unwrap()
}

async fn cargo_curador(c: &Cenario) -> i64 {
    sqlx::query_scalar(
        "SELECT id FROM app.cargo WHERE empresa_id = $1 AND base = 'curador' ORDER BY id LIMIT 1",
    )
    .bind(c.empresa)
    .fetch_one(&c.superusuario)
    .await
    .unwrap()
}

// Feliz: Administradora concede Técnico na fazenda a si mesma: 201 e a concessão grava; de novo, 200 e nada novo.
#[tokio::test]
async fn conceder_cria_depois_reaproveita_a_vigente() {
    let c = cenario(0).await;
    let uri = format!("/pessoas/{PESSOA}/concessoes");
    let corpo = corpo_concessao(&c, c.cargo_tecnico);
    let (status, _, texto) =
        resposta_de(&c, escrita(&c, "POST", &uri, &corpo, Some(&c.token))).await;
    assert_eq!(status, StatusCode::CREATED, "{texto}");
    let criada: Value = serde_json::from_str(&texto).unwrap();
    assert_eq!(criada["criada"], true);
    assert_eq!(concessoes_de(&c, c.cargo_tecnico).await, 1);

    let (status, _, texto) =
        resposta_de(&c, escrita(&c, "POST", &uri, &corpo, Some(&c.token))).await;
    assert_eq!(status, StatusCode::OK, "{texto}");
    assert_eq!(
        concessoes_de(&c, c.cargo_tecnico).await,
        1,
        "a vigente não se duplica"
    );
}

// Infeliz: sem o token CSRF a gravação não acontece.
#[tokio::test]
async fn conceder_sem_csrf_nao_grava() {
    let c = cenario(0).await;
    let uri = format!("/pessoas/{PESSOA}/concessoes");
    let corpo = corpo_concessao(&c, c.cargo_tecnico);
    let (status, _, _) = resposta_de(&c, escrita(&c, "POST", &uri, &corpo, None)).await;
    assert_ne!(status, StatusCode::CREATED);
    assert_eq!(concessoes_de(&c, c.cargo_tecnico).await, 0);
}

// Infeliz: id de pessoa zero, negativo ou não numérico é 404 sem corpo.
#[tokio::test]
async fn conceder_pessoa_com_id_invalido_e_404() {
    let c = cenario(0).await;
    for trecho in ["0", "-3", "abc"] {
        let uri = format!("/pessoas/{trecho}/concessoes");
        let corpo = corpo_concessao(&c, c.cargo_tecnico);
        let (status, _, texto) =
            resposta_de(&c, escrita(&c, "POST", &uri, &corpo, Some(&c.token))).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{trecho}: {texto}");
        assert!(texto.is_empty(), "{trecho}: {texto}");
    }
}

// Infeliz: campo fora do formato é entrada inválida (400), antes de qualquer gravação.
#[tokio::test]
async fn conceder_campo_desconhecido_e_400() {
    let c = cenario(0).await;
    let uri = format!("/pessoas/{PESSOA}/concessoes");
    let corpo =
        json!({"cargo_id": c.cargo_tecnico, "empresa_id": c.empresa, "papel": "x"}).to_string();
    let (status, _, texto) =
        resposta_de(&c, escrita(&c, "POST", &uri, &corpo, Some(&c.token))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{texto}");
    assert!(texto.contains("entrada_invalida"), "{texto}");
}

// Hostil: lista de categorias acima do teto, tipo errado no id e corpo acima de 64 KiB são entrada inválida/recusa, sem gravar.
#[tokio::test]
async fn conceder_entrada_hostil_e_recusada_sem_gravar() {
    let c = cenario(0).await;
    let uri = format!("/pessoas/{PESSOA}/concessoes");
    let acima = json!({
        "cargo_id": c.cargo_tecnico,
        "empresa_id": c.empresa,
        "categorias": vec![1_i64; 101],
    })
    .to_string();
    let (status, _, texto) =
        resposta_de(&c, escrita(&c, "POST", &uri, &acima, Some(&c.token))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{texto}");
    assert!(texto.contains("entrada_invalida"), "{texto}");

    let tipo_errado = json!({"cargo_id": "tecnico", "empresa_id": c.empresa}).to_string();
    let (status, _, texto) =
        resposta_de(&c, escrita(&c, "POST", &uri, &tipo_errado, Some(&c.token))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{texto}");
    assert!(texto.contains("entrada_invalida"), "{texto}");

    let grande = format!(
        r#"{{"cargo_id":{},"empresa_id":{},"lixo":"{}"}}"#,
        c.cargo_tecnico,
        c.empresa,
        "a".repeat(64 * 1024)
    );
    let (status, _, texto) =
        resposta_de(&c, escrita(&c, "POST", &uri, &grande, Some(&c.token))).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE, "{texto}");
    assert_eq!(concessoes_de(&c, c.cargo_tecnico).await, 0);
}

// Infeliz: categoria em cargo de base Curador é recusada pelo banco e volta como 400 com código.
#[tokio::test]
async fn conceder_categoria_em_curador_e_400() {
    let c = cenario(0).await;
    let uri = format!("/pessoas/{PESSOA}/concessoes");
    let curador = cargo_curador(&c).await;
    let categoria: i64 = sqlx::query_scalar(
        "INSERT INTO app.categoria_dado (empresa_id, nome) VALUES ($1, 'Categoria de teste') RETURNING id",
    )
    .bind(c.empresa)
    .fetch_one(&c.superusuario)
    .await
    .unwrap();
    let corpo = json!({"cargo_id": curador, "empresa_id": c.empresa, "fazenda_id": c.fazenda, "categorias": [categoria]}).to_string();
    let (status, _, texto) =
        resposta_de(&c, escrita(&c, "POST", &uri, &corpo, Some(&c.token))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{texto}");
    assert!(texto.contains("categoria_incompativel"), "{texto}");
}

// Feliz: a confirmação descreve o cargo e o escopo, e sai com `no-store`.
#[tokio::test]
async fn confirmacao_descreve_o_cargo_com_no_store() {
    let c = cenario(0).await;
    let uri = format!("/pessoas/{PESSOA}/concessoes");
    let corpo = corpo_concessao(&c, c.cargo_tecnico);
    resposta_de(&c, escrita(&c, "POST", &uri, &corpo, Some(&c.token))).await;
    let concessao = concessao_nova(&c, c.cargo_tecnico).await;
    let caminho = format!("/pessoas/{PESSOA}/concessoes/{concessao}/revogar");
    let (status, cabecalhos, texto) = resposta_de(&c, sem_corpo(&c, "GET", &caminho)).await;
    assert_eq!(status, StatusCode::OK, "{texto}");
    assert!(tem_no_store(&cabecalhos), "{cabecalhos:?}");
    let lido: Value = serde_json::from_str(&texto).unwrap();
    assert_eq!(lido["cargo_base"], "tecnico");
    assert_eq!(lido["fazenda_id"], c.fazenda);
    assert_eq!(lido["titular_protegido"], false);
}

// Infeliz: a confirmação de concessão que não é da pessoa do caminho é 404, e a de id inexistente também.
#[tokio::test]
async fn confirmacao_de_outra_pessoa_ou_inexistente_e_404() {
    let c = cenario(0).await;
    let uri = format!("/pessoas/{PESSOA}/concessoes");
    let corpo = corpo_concessao(&c, c.cargo_tecnico);
    resposta_de(&c, escrita(&c, "POST", &uri, &corpo, Some(&c.token))).await;
    let concessao = concessao_nova(&c, c.cargo_tecnico).await;
    let de_outra = format!("/pessoas/999999/concessoes/{concessao}/revogar");
    let (status, _, _) = resposta_de(&c, sem_corpo(&c, "GET", &de_outra)).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let inexistente = format!("/pessoas/{PESSOA}/concessoes/987654321/revogar");
    let (status, _, _) = resposta_de(&c, sem_corpo(&c, "GET", &inexistente)).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

// Feliz: revogar com motivo responde 204 e a concessão sai do vigente; a linha continua no banco.
#[tokio::test]
async fn revogar_com_motivo_responde_204_e_nao_apaga() {
    let c = cenario(0).await;
    let uri = format!("/pessoas/{PESSOA}/concessoes");
    let corpo = corpo_concessao(&c, c.cargo_tecnico);
    resposta_de(&c, escrita(&c, "POST", &uri, &corpo, Some(&c.token))).await;
    let concessao = concessao_nova(&c, c.cargo_tecnico).await;
    let caminho = format!("/pessoas/{PESSOA}/concessoes/{concessao}/revogar");
    let motivo = json!({"motivo": "Saiu da equipe"}).to_string();
    let (status, _, texto) =
        resposta_de(&c, escrita(&c, "POST", &caminho, &motivo, Some(&c.token))).await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{texto}");
    assert_eq!(concessoes_de(&c, c.cargo_tecnico).await, 0);
    let ainda_existe: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM app.concessao WHERE id = $1 AND revogada_em IS NOT NULL",
    )
    .bind(concessao)
    .fetch_one(&c.superusuario)
    .await
    .unwrap();
    assert_eq!(ainda_existe, 1);
}

// Infeliz: motivo acima do limite é entrada inválida; revogar de novo é 409 com código.
#[tokio::test]
async fn revogar_motivo_longo_e_400_e_revogar_de_novo_e_409() {
    let c = cenario(0).await;
    let uri = format!("/pessoas/{PESSOA}/concessoes");
    let corpo = corpo_concessao(&c, c.cargo_tecnico);
    resposta_de(&c, escrita(&c, "POST", &uri, &corpo, Some(&c.token))).await;
    let concessao = concessao_nova(&c, c.cargo_tecnico).await;
    let caminho = format!("/pessoas/{PESSOA}/concessoes/{concessao}/revogar");
    let longo = json!({"motivo": "a".repeat(1001)}).to_string();
    let (status, _, texto) =
        resposta_de(&c, escrita(&c, "POST", &caminho, &longo, Some(&c.token))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{texto}");
    assert_eq!(
        concessoes_de(&c, c.cargo_tecnico).await,
        1,
        "motivo longo não revoga"
    );

    let (status, _, _) = resposta_de(&c, escrita(&c, "POST", &caminho, "", Some(&c.token))).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _, texto) =
        resposta_de(&c, escrita(&c, "POST", &caminho, "", Some(&c.token))).await;
    assert_eq!(status, StatusCode::CONFLICT, "{texto}");
    assert!(texto.contains("concessao_ja_revogada"), "{texto}");
}

// Infeliz: revogar sem o token CSRF não revoga.
#[tokio::test]
async fn revogar_sem_csrf_nao_revoga() {
    let c = cenario(0).await;
    let uri = format!("/pessoas/{PESSOA}/concessoes");
    let corpo = corpo_concessao(&c, c.cargo_tecnico);
    resposta_de(&c, escrita(&c, "POST", &uri, &corpo, Some(&c.token))).await;
    let concessao = concessao_nova(&c, c.cargo_tecnico).await;
    let caminho = format!("/pessoas/{PESSOA}/concessoes/{concessao}/revogar");
    let (status, _, _) = resposta_de(&c, escrita(&c, "POST", &caminho, "", None)).await;
    assert_ne!(status, StatusCode::NO_CONTENT);
    assert_eq!(concessoes_de(&c, c.cargo_tecnico).await, 1);
}

// Infeliz: pessoa de outra empresa, sem concessão coberta nem origem na empresa do cenário, é 404 sem corpo; nada é
// gravado e nada é auditado (o alcance é o do `conceder` da lista de pessoas).
#[tokio::test]
async fn conceder_pessoa_de_outra_empresa_e_404_sem_gravar() {
    let c = cenario(0).await;
    let outra = common::banco_apoio::empresa(&c.superusuario).await;
    let alheia = common::banco_apoio::nova_pessoa(&c.superusuario, false, None).await;
    let cargo_outra = common::banco_apoio::cargo_base(&c.superusuario, outra.id, "tecnico").await;
    common::banco_apoio::conceder(
        &c.superusuario,
        alheia,
        cargo_outra,
        outra.id,
        Some(outra.fazenda_a),
        &[],
    )
    .await;
    let uri = format!("/pessoas/{alheia}/concessoes");
    let corpo = corpo_concessao(&c, c.cargo_tecnico);
    let (status, _, texto) =
        resposta_de(&c, escrita(&c, "POST", &uri, &corpo, Some(&c.token))).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{texto}");
    assert!(texto.is_empty(), "{texto}");
    let gravadas: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM app.concessao WHERE pessoa_id = $1 AND empresa_id = $2",
    )
    .bind(alheia)
    .bind(c.empresa)
    .fetch_one(&c.superusuario)
    .await
    .unwrap();
    assert_eq!(gravadas, 0, "nada gravado na empresa de quem concede");
    let auditadas: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM app.evento_auditoria
         WHERE acao = 'concessao_criada' AND (detalhe->>'pessoa_id')::bigint = $1",
    )
    .bind(alheia)
    .fetch_one(&c.superusuario)
    .await
    .unwrap();
    assert_eq!(auditadas, 0, "nada auditado");
}

// Infeliz: revogar pela URL de outra pessoa é 404 e não revoga a concessão desta.
#[tokio::test]
async fn revogar_pela_url_de_outra_pessoa_e_404_e_nao_revoga() {
    let c = cenario(0).await;
    let uri = format!("/pessoas/{PESSOA}/concessoes");
    let corpo = corpo_concessao(&c, c.cargo_tecnico);
    resposta_de(&c, escrita(&c, "POST", &uri, &corpo, Some(&c.token))).await;
    let concessao = concessao_nova(&c, c.cargo_tecnico).await;
    let de_outra = format!("/pessoas/999999/concessoes/{concessao}/revogar");
    let (status, _, texto) =
        resposta_de(&c, escrita(&c, "POST", &de_outra, "", Some(&c.token))).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{texto}");
    assert!(texto.is_empty(), "{texto}");
    assert_eq!(concessoes_de(&c, c.cargo_tecnico).await, 1, "não revogou");
}

// Infeliz: sem sessão, as três rotas de concessão (conceder, confirmar e revogar) são recusadas e nada é gravado.
#[tokio::test]
async fn rotas_de_concessao_sem_sessao_sao_recusadas_e_nao_gravam() {
    let c = cenario(0).await;
    let corpo = corpo_concessao(&c, c.cargo_tecnico);
    let uri = format!("/pessoas/{PESSOA}/concessoes");
    let sem_sessao = |metodo: &str, uri: &str, corpo: &str| {
        Request::builder()
            .method(metodo)
            .uri(uri)
            .header(header::ORIGIN, ORIGEM)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::CONTENT_LENGTH, corpo.len().to_string())
            .header("x-csrf-token", c.token.as_str())
            .body(Body::from(corpo.to_owned()))
            .unwrap()
    };
    let (status, _, texto) = resposta_de(&c, sem_sessao("POST", &uri, &corpo)).await;
    assert!(
        !status.is_success(),
        "POST conceder sem sessão: {status} {texto}"
    );
    assert_eq!(
        concessoes_de(&c, c.cargo_tecnico).await,
        0,
        "conceder sem sessão não grava"
    );

    resposta_de(&c, escrita(&c, "POST", &uri, &corpo, Some(&c.token))).await;
    let concessao = concessao_nova(&c, c.cargo_tecnico).await;
    let caminho = format!("/pessoas/{PESSOA}/concessoes/{concessao}/revogar");
    let (status, _, texto) = resposta_de(&c, sem_sessao("GET", &caminho, "")).await;
    assert!(
        !status.is_success(),
        "GET confirmar sem sessão: {status} {texto}"
    );
    let (status, _, texto) = resposta_de(&c, sem_sessao("POST", &caminho, "")).await;
    assert!(
        !status.is_success(),
        "POST revogar sem sessão: {status} {texto}"
    );
    assert_eq!(
        concessoes_de(&c, c.cargo_tecnico).await,
        1,
        "revogar sem sessão não grava"
    );
}
