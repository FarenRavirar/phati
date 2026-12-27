// Spec 021 Fase 2, F3 (T2.3): rotas de convite recebido (`GET /convites`, `POST /convites/{id}/aceitar|recusar`):
// contrato, 404 igual, sessão e CSRF, `no-store` e log. As regras (valores gravados, D225, arquivamento, corrida)
// estão no banco (`crates/banco/tests/responder_convite.rs`). Dados sintéticos.
mod common;

use axum::{
    body::Body,
    http::{HeaderMap, Request, StatusCode, header},
};
use common::Coletor;
use common::banco_apoio::{cargo_base, conceder};
use common::convite::{Cenario, ORIGEM, cenario, texto};
use common::nova_pessoa;
use tower::ServiceExt;
use web::log_global::instalar_log_com_saida;

const CPF_CONVIDADOR: &str = "98765432100";
type Resposta = (StatusCode, HeaderMap, String);

// Convite da pessoa logada (a 7 do cenário) de um Administrador, e outro de pessoa alheia. Devolve (meu, alheio).
async fn meu_e_alheio(c: &Cenario) -> (i64, i64) {
    let quem = nova_pessoa(&c.superusuario, false, Some(CPF_CONVIDADOR)).await;
    let admin = cargo_base(&c.superusuario, c.empresa, "administrador").await;
    conceder(&c.superusuario, quem, admin, c.empresa, None, &[]).await;
    let alheia = nova_pessoa(&c.superusuario, false, None).await;
    (
        convite_para(c, 7, quem).await,
        convite_para(c, alheia, quem).await,
    )
}

async fn convite_para(c: &Cenario, pessoa: i64, convidado_por: i64) -> i64 {
    let sql = "INSERT INTO app.convite (pessoa_id, convidado_por_id, cargo_id, empresa_id, fazenda_id, \
               empresa_nome, cargo_nome, expira_em) VALUES ($1, $2, $3, $4, $5, 'Empresa', 'Cargo', \
               now() + interval '7 days') RETURNING id";
    sqlx::query_scalar(sql)
        .bind(pessoa)
        .bind(convidado_por)
        .bind(c.cargo_tecnico)
        .bind(c.empresa)
        .bind(c.fazenda)
        .fetch_one(&c.superusuario)
        .await
        .unwrap()
}

// GET com a sessão (get, sem token) ou sem ela.
fn get(cookie: Option<&str>) -> Request<Body> {
    let mut pedido = Request::builder().method("GET").uri("/convites");
    if let Some(valor) = cookie {
        pedido = pedido.header(header::COOKIE, valor);
    }
    pedido.body(Body::empty()).unwrap()
}

// POST de pedido: sessão, origem do próprio site, corpo vazio com tamanho e, quando dado, o token.
fn pedido_post(c: &Cenario, uri: &str, token: Option<&str>) -> Request<Body> {
    let mut pedido = Request::builder()
        .method("POST")
        .uri(uri)
        .header(header::COOKIE, c.cookie.as_str())
        .header(header::ORIGIN, ORIGEM)
        .header(header::CONTENT_LENGTH, "0");
    if let Some(valor) = token {
        pedido = pedido.header("x-csrf-token", valor);
    }
    pedido.body(Body::empty()).unwrap()
}

async fn resposta_de(c: &Cenario, pedido: Request<Body>) -> Resposta {
    texto(c.app.clone().oneshot(pedido).await.unwrap()).await
}

async fn responder(c: &Cenario, convite: i64, acao: &str) -> Resposta {
    resposta_de(
        c,
        pedido_post(c, &format!("/convites/{convite}/{acao}"), Some(&c.token)),
    )
    .await
}

async fn listar(c: &Cenario) -> Resposta {
    resposta_de(c, get(Some(c.cookie.as_str()))).await
}

fn tem_no_store(cabecalhos: &HeaderMap) -> bool {
    cabecalhos
        .get(header::CACHE_CONTROL)
        .map(|v| v.to_str().unwrap())
        == Some("no-store")
}

async fn situacao_do_convite(c: &Cenario, convite: i64) -> (bool, bool) {
    let sql = format!(
        "SELECT aceito_em IS NOT NULL, recusado_em IS NOT NULL FROM app.convite WHERE id = {convite}"
    );
    sqlx::query_as(sqlx::AssertSqlSafe(sql))
        .fetch_one(&c.superusuario)
        .await
        .unwrap()
}

// A lista traz só o convite da logada, com `no-store`; aceitar responde 204 com `no-store` e tira o convite da lista.
#[tokio::test]
async fn lista_so_os_pendentes_da_logada_e_aceitar_responde_204() {
    let c = cenario(0).await;
    let (meu, _) = meu_e_alheio(&c).await;
    let (status, cabecalhos, corpo) = listar(&c).await;
    assert_eq!((status, tem_no_store(&cabecalhos)), (StatusCode::OK, true));
    let lista: serde_json::Value = serde_json::from_str(&corpo).unwrap();
    assert_eq!(lista.as_array().map(Vec::len), Some(1), "{corpo}");
    assert_eq!(lista[0]["id"].as_i64(), Some(meu));
    assert!(lista[0]["expira_em"].as_str().unwrap().ends_with('Z'));
    let (status, cabecalhos, _) = responder(&c, meu, "aceitar").await;
    assert_eq!(
        (status, tem_no_store(&cabecalhos)),
        (StatusCode::NO_CONTENT, true)
    );
    assert_eq!(situacao_do_convite(&c, meu).await, (true, false));
    assert_eq!(listar(&c).await.2, "[]");
    c.fechar().await;
}

// Recusa responde 204 e responder de novo dá 400 com o código do Django. Convite de outra pessoa e inexistente:
// o mesmo 404 vazio, e nada muda.
#[tokio::test]
async fn recusar_e_responder_de_novo_e_alheio_ou_inexistente() {
    let c = cenario(0).await;
    let (meu, alheio) = meu_e_alheio(&c).await;
    assert_eq!(
        responder(&c, meu, "recusar").await.0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(situacao_do_convite(&c, meu).await, (false, true));
    let (status, _, corpo) = responder(&c, meu, "aceitar").await;
    assert_eq!(
        (status, corpo.as_str()),
        (StatusCode::BAD_REQUEST, r#"{"erro":"convite_encerrado"}"#)
    );
    let de_alheio = responder(&c, alheio, "aceitar").await;
    let de_nada = responder(&c, 999_999_999, "aceitar").await;
    assert_eq!(
        (de_alheio.0, de_alheio.2.as_str()),
        (StatusCode::NOT_FOUND, "")
    );
    assert_eq!((de_alheio.0, &de_alheio.2), (de_nada.0, &de_nada.2));
    assert_eq!(situacao_do_convite(&c, alheio).await, (false, false));
    // Id que não é número: 404 com `no-store`, a mesma resposta do convite inexistente.
    let ruim = resposta_de(&c, pedido_post(&c, "/convites/abc/aceitar", Some(&c.token))).await;
    assert_eq!(
        (ruim.0, tem_no_store(&ruim.1), ruim.2.as_str()),
        (StatusCode::NOT_FOUND, true, "")
    );
    c.fechar().await;
}

// Sem token, o pedido não passa (CSRF) e o convite segue aberto; sem sessão, a lista não responde.
#[tokio::test]
async fn sem_csrf_ou_sessao_nao_responde() {
    let c = cenario(0).await;
    let (meu, _) = meu_e_alheio(&c).await;
    let sem_token = resposta_de(
        &c,
        pedido_post(&c, &format!("/convites/{meu}/aceitar"), None),
    )
    .await;
    assert_eq!(sem_token.0, StatusCode::FORBIDDEN);
    assert_eq!(situacao_do_convite(&c, meu).await, (false, false));
    let sem_sessao = resposta_de(&c, get(None)).await;
    assert_ne!(sem_sessao.0, StatusCode::OK, "sem sessão não lista");
    c.fechar().await;
}

// O log do aceite leva o evento, nunca o CPF de quem convidou.
#[tokio::test]
async fn log_do_aceite_nao_leva_cpf() {
    let coletor = Coletor::novo();
    instalar_log_com_saida("debug", coletor.clone()).unwrap();
    let c = cenario(0).await;
    let (meu, _) = meu_e_alheio(&c).await;
    assert_eq!(
        responder(&c, meu, "aceitar").await.0,
        StatusCode::NO_CONTENT
    );
    let log = coletor.texto();
    assert!(log.contains("aceitar_convite"), "o evento aparece: {log}");
    assert!(!log.contains(CPF_CONVIDADOR), "CPF vazou: {log}");
    c.fechar().await;
}
