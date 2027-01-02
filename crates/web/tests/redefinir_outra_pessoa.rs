//! Redefinição de senha iniciada por quem administra (spec 021 T3.2, T3.4 e T3.5; rota `POST /empresa/{empresa_id}/pessoas/{pessoa_id}/redefinir-senha`).
//! Dados sintéticos em banco descartável e SMTP falso. Caminho feliz: Administrador da empresa de origem, plataforma e
//! Administrador com concessão ativa (colaborador externo). Negados (Técnico, Administrador sem vínculo, concessão
//! vencida, alvo sem vínculo, sem sessão, sem CSRF, método errado, id hostil, alvo ou empresa inexistente): 404 sem
//! pedido e sem e-mail. Pedido recusado pelo intervalo sai em silêncio (204 sem e-mail).

mod common;

use axum::Router;
use axum::body::{Body, to_bytes};
use axum::http::{HeaderMap, Request, StatusCode, header};
use common::banco_apoio::{cargo_base, conceder, empresa, nova_pessoa};
use common::convite::{Cenario, cenario};
use common::smtp::{
    ORIGEM, Recebida, corpo_decodificado, esperar_mensagens, formulario, segredo_do_link,
    servidor_smtp, sessao_e_token,
};
use sqlx::PgPool;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tower::ServiceExt;
use web::envio::ConfigEmail;

const EMAIL_ALVO: &str = "alvo@exemplo.test";
const SENHA_NOVA: &str = "senha-nova-muito-segura-2026";
const INEXISTENTE: i64 = 999_999_999;

/// Pessoa sintética com nome e e-mail, de origem na empresa `origem` (ou sem origem).
async fn alvo(su: &PgPool, origem: Option<i64>) -> i64 {
    let id = nova_pessoa(su, false, None).await;
    sqlx::query(
        "UPDATE app.pessoa SET nome = 'Pessoa Alvo', email = $2, empresa_origem_id = $3 WHERE id = $1",
    )
    .bind(id)
    .bind(EMAIL_ALVO)
    .bind(origem)
    .execute(su)
    .await
    .unwrap();
    id
}

/// Cookie e token CSRF de uma sessão já logada como `pessoa_id` (sem senha): a sessão vai ao banco e o token sai do GET JSON.
async fn sessao_de(app: &Router, su: &PgPool, pessoa_id: i64) -> (String, String) {
    let cookie = common::sessao_para(su, pessoa_id).await;
    let resposta = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/esqueci-senha")
                .header(header::ACCEPT, "application/json")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resposta.status(), StatusCode::OK);
    let cookie = match resposta.headers().get(header::SET_COOKIE) {
        Some(_) => common::cookie_da(resposta.headers()),
        None => cookie,
    };
    let corpo = to_bytes(resposta.into_body(), 4096).await.unwrap();
    let texto = String::from_utf8(corpo.to_vec()).unwrap();
    (cookie, common::token_do_json(&texto))
}

/// POST da rota de Administrador. Sem `cookie` ou `token`, o pedido sai sem essa credencial (teste negativo).
fn pedido_admin(
    empresa_id: i64,
    pessoa_id: i64,
    cookie: Option<&str>,
    token: Option<&str>,
) -> Request<Body> {
    pedido_em(
        &format!("/empresa/{empresa_id}/pessoas/{pessoa_id}/redefinir-senha"),
        cookie,
        token,
    )
}

fn pedido_em(uri: &str, cookie: Option<&str>, token: Option<&str>) -> Request<Body> {
    let mut pedido = Request::builder()
        .method("POST")
        .uri(uri)
        .header(header::ORIGIN, ORIGEM)
        .header(header::CONTENT_LENGTH, "0");
    if let Some(cookie) = cookie {
        pedido = pedido.header(header::COOKIE, cookie);
    }
    if let Some(token) = token {
        pedido = pedido.header("x-csrf-token", token);
    }
    pedido.body(Body::empty()).unwrap()
}

async fn resposta(app: &Router, pedido: Request<Body>) -> (StatusCode, HeaderMap, Vec<u8>) {
    let resposta = app.clone().oneshot(pedido).await.unwrap();
    let status = resposta.status();
    let cabecalhos = resposta.headers().clone();
    let corpo = to_bytes(resposta.into_body(), 4096).await.unwrap();
    (status, cabecalhos, corpo.to_vec())
}

async fn pedidos_de(su: &PgPool, pessoa_id: i64) -> i64 {
    sqlx::query_scalar("SELECT COUNT(*) FROM app.pedido_redefinicao WHERE pessoa_id = $1")
        .bind(pessoa_id)
        .fetch_one(su)
        .await
        .unwrap()
}

async fn auditorias_de(su: &PgPool, alvo_id: i64) -> i64 {
    sqlx::query_scalar(
        "SELECT COUNT(*) FROM app.evento_auditoria WHERE acao = 'redefinicao_pedida' AND alvo_id = $1",
    )
    .bind(alvo_id)
    .fetch_one(su)
    .await
    .unwrap()
}

/// Recusa silenciosa: nenhum pedido novo e nenhum e-mail. Como a rota responde antes do envio, a espera é só para o
/// caso de haver e-mail atrasado; sem pedido, não há o que esperar.
fn sem_envio(recebidas: &Arc<Mutex<Vec<Recebida>>>) -> bool {
    recebidas.lock().unwrap().is_empty()
}

/// Espera até o e-mail `quantas` aparecer, pelo mesmo limite do helper de SMTP.
async fn aguardar_envios(recebidas: &Arc<Mutex<Vec<Recebida>>>, quantas: usize) -> Vec<Recebida> {
    let mensagens = esperar_mensagens(recebidas, quantas).await;
    assert_eq!(mensagens.len(), quantas, "e-mails de redefinição enviados");
    mensagens
}

/// Move o último pedido da pessoa para `segundos_desde_o_pedido` atrás, como relógio controlado no banco.
async fn envelhecer_pedidos(su: &PgPool, pessoa_id: i64, segundos_desde_o_pedido: i64) {
    sqlx::query(
        "UPDATE app.pedido_redefinicao SET expira_em = now() + make_interval(secs => $2) WHERE pessoa_id = $1",
    )
    .bind(pessoa_id)
    .bind((600 - segundos_desde_o_pedido) as f64)
    .execute(su)
    .await
    .unwrap();
}

async fn confirmar(app: &Router, segredo: &str) -> StatusCode {
    let (cookie, token) = sessao_e_token(app, "/redefinir-senha").await;
    let corpo = format!("segredo={segredo}&senha_nova={SENHA_NOVA}");
    app.clone()
        .oneshot(formulario(
            "/redefinir-senha/confirmar",
            &cookie,
            &token,
            &corpo,
        ))
        .await
        .unwrap()
        .status()
}

#[tokio::test]
async fn administrador_da_origem_recebe_204_sem_corpo_e_grava_pedido_e_auditoria() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let c: Cenario = cenario(porta).await;
    let a = alvo(&c.superusuario, Some(c.empresa)).await;

    let (status, cabecalhos, corpo) = resposta(
        &c.app,
        pedido_admin(c.empresa, a, Some(&c.cookie), Some(&c.token)),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(cabecalhos[header::CACHE_CONTROL], "no-store");
    assert!(
        corpo.is_empty(),
        "204 sem corpo: o administrador não recebe o segredo"
    );

    let mensagens = aguardar_envios(&recebidas, 1).await;
    assert!(mensagens[0].destinatario.contains(EMAIL_ALVO));
    let texto = corpo_decodificado(&mensagens[0].dados);
    assert!(texto.contains(&format!("{ORIGEM}/redefinir-senha#segredo=")));
    assert!(!segredo_do_link(&mensagens[0]).is_empty());

    let solicitado_por: i64 = sqlx::query_scalar(
        "SELECT solicitado_por_id FROM app.pedido_redefinicao WHERE pessoa_id = $1",
    )
    .bind(a)
    .fetch_one(&c.superusuario)
    .await
    .unwrap();
    assert_eq!(
        solicitado_por, 7,
        "o pedido leva o Administrador como autor"
    );
    let (ator, tipo, alvo_id, empresa_id): (Option<i64>, String, i64, Option<i64>) = sqlx::query_as(
        "SELECT pessoa_id, alvo_tipo, alvo_id, empresa_id FROM app.evento_auditoria WHERE acao = 'redefinicao_pedida' AND alvo_id = $1",
    )
    .bind(a)
    .fetch_one(&c.superusuario)
    .await
    .unwrap();
    assert_eq!(
        (ator, tipo.as_str(), alvo_id, empresa_id),
        (Some(7), "Pessoa", a, Some(c.empresa))
    );
    c.fechar().await;
}

#[tokio::test]
async fn plataforma_e_administrador_com_concessao_ativa_tambem_recebem_204() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let c = cenario(porta).await;
    let plataforma = nova_pessoa(&c.superusuario, true, None).await;
    let (cookie_p, token_p) = sessao_de(&c.app, &c.superusuario, plataforma).await;
    let de_origem = alvo(&c.superusuario, Some(c.empresa)).await;
    let (status, _, _) = resposta(
        &c.app,
        pedido_admin(c.empresa, de_origem, Some(&cookie_p), Some(&token_p)),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT, "plataforma com vínculo");
    aguardar_envios(&recebidas, 1).await;

    // Colaborador externo: origem em outra empresa, concessão ativa na empresa de `c`.
    let origem_outra = empresa(&c.superusuario).await;
    let colaborador = alvo(&c.superusuario, Some(origem_outra.id)).await;
    conceder(
        &c.superusuario,
        colaborador,
        cargo_base(&c.superusuario, c.empresa, "tecnico").await,
        c.empresa,
        Some(c.fazenda),
        &[],
    )
    .await;
    let (status, _, _) = resposta(
        &c.app,
        pedido_admin(c.empresa, colaborador, Some(&c.cookie), Some(&c.token)),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::NO_CONTENT,
        "Administrador com concessão ativa"
    );
    aguardar_envios(&recebidas, 2).await;
    c.fechar().await;
}

#[tokio::test]
async fn tecnico_e_administrador_sem_vinculo_recebem_404_sem_pedido_nem_email() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let c = cenario(porta).await;
    let a = alvo(&c.superusuario, Some(c.empresa)).await;

    let tecnico = nova_pessoa(&c.superusuario, false, None).await;
    conceder(
        &c.superusuario,
        tecnico,
        c.cargo_tecnico,
        c.empresa,
        Some(c.fazenda),
        &[],
    )
    .await;
    let (cookie_t, token_t) = sessao_de(&c.app, &c.superusuario, tecnico).await;
    let (status, _, corpo) = resposta(
        &c.app,
        pedido_admin(c.empresa, a, Some(&cookie_t), Some(&token_t)),
    )
    .await;
    assert_eq!(
        (status, corpo.is_empty()),
        (StatusCode::NOT_FOUND, true),
        "Técnico"
    );

    let outra = empresa(&c.superusuario).await;
    // O titular da empresa criada nasce com senha temporária: zerada aqui, para o teste medir a autoridade e não a
    // barreira da troca (que já barra essa sessão, 403, em `trocar_senha.rs`).
    sqlx::query("UPDATE app.pessoa SET deve_trocar_senha = false, senha_temporaria_ate = NULL WHERE id = $1")
        .bind(outra.admin)
        .execute(&c.superusuario)
        .await
        .unwrap();
    let (cookie_o, token_o) = sessao_de(&c.app, &c.superusuario, outra.admin).await;
    let (status, _, corpo_o) = resposta(
        &c.app,
        pedido_admin(c.empresa, a, Some(&cookie_o), Some(&token_o)),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "Administrador sem vínculo com a empresa: {}",
        String::from_utf8_lossy(&corpo_o)
    );

    assert_eq!(pedidos_de(&c.superusuario, a).await, 0);
    assert!(sem_envio(&recebidas), "nenhum e-mail nas recusas");
    c.fechar().await;
}

#[tokio::test]
async fn concessao_vencida_e_alvo_sem_vinculo_recebem_404_sem_pedido() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let c = cenario(porta).await;

    let vencido = alvo(&c.superusuario, None).await;
    conceder(
        &c.superusuario,
        vencido,
        c.cargo_tecnico,
        c.empresa,
        Some(c.fazenda),
        &[],
    )
    .await;
    sqlx::query("UPDATE app.concessao SET inicio = now() - interval '2 hours', fim = now() - interval '1 hour' WHERE pessoa_id = $1")
        .bind(vencido)
        .execute(&c.superusuario)
        .await
        .unwrap();
    let (status, _, _) = resposta(
        &c.app,
        pedido_admin(c.empresa, vencido, Some(&c.cookie), Some(&c.token)),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "concessão vencida não dá vínculo"
    );

    let sem_vinculo = alvo(&c.superusuario, None).await;
    let (status, _, _) = resposta(
        &c.app,
        pedido_admin(c.empresa, sem_vinculo, Some(&c.cookie), Some(&c.token)),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "alvo sem vínculo com a empresa"
    );

    assert_eq!(pedidos_de(&c.superusuario, vencido).await, 0);
    assert_eq!(pedidos_de(&c.superusuario, sem_vinculo).await, 0);
    assert!(sem_envio(&recebidas), "nenhum e-mail nas recusas");
    c.fechar().await;
}

#[tokio::test]
async fn alvo_ou_empresa_inexistente_recebem_404_igual() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let c = cenario(porta).await;
    let a = alvo(&c.superusuario, Some(c.empresa)).await;
    let (s1, _, c1) = resposta(
        &c.app,
        pedido_admin(c.empresa, INEXISTENTE, Some(&c.cookie), Some(&c.token)),
    )
    .await;
    let (s2, _, c2) = resposta(
        &c.app,
        pedido_admin(INEXISTENTE, a, Some(&c.cookie), Some(&c.token)),
    )
    .await;
    assert_eq!((s1, s2), (StatusCode::NOT_FOUND, StatusCode::NOT_FOUND));
    assert_eq!((c1.is_empty(), c2.is_empty()), (true, true));
    assert!(sem_envio(&recebidas));
    c.fechar().await;
}

#[tokio::test]
async fn sem_sessao_de_pessoa_e_sem_csrf_sao_negados() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let c = cenario(porta).await;
    let a = alvo(&c.superusuario, Some(c.empresa)).await;

    // Sem sessão de pessoa (sessão anônima com CSRF válido): mesma resposta da rota JSON de convites enviados.
    let (cookie_anonimo, token_anonimo) = sessao_e_token(&c.app, "/esqueci-senha").await;
    let (sem_sessao, _, _) = resposta(
        &c.app,
        pedido_admin(c.empresa, a, Some(&cookie_anonimo), Some(&token_anonimo)),
    )
    .await;
    let (base_json, _, _) = resposta(
        &c.app,
        pedido_em(
            "/convites-enviados/999/reenviar",
            Some(&cookie_anonimo),
            Some(&token_anonimo),
        ),
    )
    .await;
    assert_eq!(
        sem_sessao, base_json,
        "sem sessão responde como as outras rotas JSON"
    );
    assert_ne!(sem_sessao, StatusCode::NO_CONTENT);

    // Sem token CSRF: negado antes da rota.
    let (sem_csrf, _, _) =
        resposta(&c.app, pedido_admin(c.empresa, a, Some(&c.cookie), None)).await;
    assert_eq!(sem_csrf, StatusCode::FORBIDDEN, "sem CSRF");

    assert_eq!(pedidos_de(&c.superusuario, a).await, 0);
    assert!(sem_envio(&recebidas));
    c.fechar().await;
}

#[tokio::test]
async fn metodo_errado_e_id_hostil_saem_como_rota_inexistente() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let c = cenario(porta).await;
    let a = alvo(&c.superusuario, Some(c.empresa)).await;

    // URL direta com GET: a rota só aceita POST.
    let direta = Request::builder()
        .method("GET")
        .uri(format!(
            "/empresa/{}/pessoas/{a}/redefinir-senha",
            c.empresa
        ))
        .header(header::COOKIE, &c.cookie)
        .body(Body::empty())
        .unwrap();
    let (metodo, _, _) = resposta(&c.app, direta).await;
    assert_ne!(metodo, StatusCode::NO_CONTENT, "GET não redefine");

    // Id hostil: mesma resposta da rota inexistente com a mesma sessão.
    let (inexistente, _, corpo_inexistente) = resposta(
        &c.app,
        pedido_em(
            &format!("/empresa/{}/pessoas/{a}/nao-existe", c.empresa),
            Some(&c.cookie),
            Some(&c.token),
        ),
    )
    .await;
    for hostil in ["abc", "0", "-1", "1.5", "1e3", &"9".repeat(30)] {
        let (status, _, corpo) = resposta(
            &c.app,
            pedido_em(
                &format!("/empresa/{hostil}/pessoas/{a}/redefinir-senha"),
                Some(&c.cookie),
                Some(&c.token),
            ),
        )
        .await;
        assert_eq!(status, inexistente, "id hostil {hostil}");
        assert_eq!(corpo, corpo_inexistente, "corpo do id hostil {hostil}");
    }

    assert_eq!(pedidos_de(&c.superusuario, a).await, 0);
    assert!(sem_envio(&recebidas));
    c.fechar().await;
}

#[tokio::test]
async fn intervalo_de_um_minuto_recusa_em_silencio_e_fronteira_e_60_segundos() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let c = cenario(porta).await;
    let a = alvo(&c.superusuario, Some(c.empresa)).await;
    let pedir = || {
        resposta(
            &c.app,
            pedido_admin(c.empresa, a, Some(&c.cookie), Some(&c.token)),
        )
    };
    assert_eq!(pedir().await.0, StatusCode::NO_CONTENT);
    aguardar_envios(&recebidas, 1).await;

    // Pedido com 59 s: 204 do mesmo jeito, mas sem pedido novo e sem e-mail.
    envelhecer_pedidos(&c.superusuario, a, 59).await;
    assert_eq!(
        pedir().await.0,
        StatusCode::NO_CONTENT,
        "recusa em silêncio"
    );
    assert_eq!(pedidos_de(&c.superusuario, a).await, 1);
    assert_eq!(recebidas.lock().unwrap().len(), 1, "sem e-mail extra");

    // Com 61 s, o intervalo já passou e o pedido sai.
    envelhecer_pedidos(&c.superusuario, a, 61).await;
    assert_eq!(pedir().await.0, StatusCode::NO_CONTENT);
    aguardar_envios(&recebidas, 2).await;
    assert_eq!(pedidos_de(&c.superusuario, a).await, 2);
    c.fechar().await;
}

#[tokio::test]
async fn teto_de_cinco_por_hora_nao_vale_para_quem_administra() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let c = cenario(porta).await;
    let a = alvo(&c.superusuario, Some(c.empresa)).await;
    for n in 1..=6 {
        if n > 1 {
            envelhecer_pedidos(&c.superusuario, a, 61).await;
        }
        let (status, _, _) = resposta(
            &c.app,
            pedido_admin(c.empresa, a, Some(&c.cookie), Some(&c.token)),
        )
        .await;
        assert_eq!(
            status,
            StatusCode::NO_CONTENT,
            "pedido {n} do Administrador"
        );
        aguardar_envios(&recebidas, n).await;
    }
    assert_eq!(
        pedidos_de(&c.superusuario, a).await,
        6,
        "o sexto pedido do administrador entra"
    );
    c.fechar().await;
}

#[tokio::test]
async fn link_do_administrador_e_de_uso_unico_e_o_anterior_nao_vale() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let c = cenario(porta).await;
    let a = alvo(&c.superusuario, Some(c.empresa)).await;
    let pedir = || {
        resposta(
            &c.app,
            pedido_admin(c.empresa, a, Some(&c.cookie), Some(&c.token)),
        )
    };
    pedir().await;
    let primeiro = segredo_do_link(&aguardar_envios(&recebidas, 1).await[0]);
    envelhecer_pedidos(&c.superusuario, a, 61).await;
    pedir().await;
    let segundo = segredo_do_link(&aguardar_envios(&recebidas, 2).await[1]);

    assert_ne!(
        confirmar(&c.app, &primeiro).await,
        StatusCode::NO_CONTENT,
        "link anterior ao último pedido não vale"
    );
    assert_eq!(
        confirmar(&c.app, &segundo).await,
        StatusCode::NO_CONTENT,
        "link vigente"
    );
    assert_ne!(
        confirmar(&c.app, &segundo).await,
        StatusCode::NO_CONTENT,
        "link de uso único"
    );
    c.fechar().await;
}

#[tokio::test]
async fn link_vencido_do_administrador_nao_confirma() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let c = cenario(porta).await;
    let a = alvo(&c.superusuario, Some(c.empresa)).await;
    resposta(
        &c.app,
        pedido_admin(c.empresa, a, Some(&c.cookie), Some(&c.token)),
    )
    .await;
    let segredo = segredo_do_link(&aguardar_envios(&recebidas, 1).await[0]);
    sqlx::query("UPDATE app.pedido_redefinicao SET expira_em = now() - interval '1 second' WHERE pessoa_id = $1")
        .bind(a)
        .execute(&c.superusuario)
        .await
        .unwrap();
    assert_ne!(
        confirmar(&c.app, &segredo).await,
        StatusCode::NO_CONTENT,
        "link vencido"
    );
    c.fechar().await;
}

#[tokio::test]
async fn falha_do_pedido_nao_deixa_auditoria_sozinha() {
    let (porta, recebidas) = servidor_smtp(Duration::ZERO);
    let c = cenario(porta).await;
    let a = alvo(&c.superusuario, Some(c.empresa)).await;
    let pedir = || {
        resposta(
            &c.app,
            pedido_admin(c.empresa, a, Some(&c.cookie), Some(&c.token)),
        )
    };
    // Controle: com o pedido gravado, a auditoria da mesma transação aparece.
    assert_eq!(pedir().await.0, StatusCode::NO_CONTENT);
    aguardar_envios(&recebidas, 1).await;
    assert_eq!(auditorias_de(&c.superusuario, a).await, 1);

    // Pedido que falha no meio da transação (gatilho de teste no INSERT): nem pedido nem auditoria.
    sqlx::query("CREATE OR REPLACE FUNCTION app.teste_falha_pedido() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'falha forçada no teste'; END $$")
        .execute(&c.superusuario)
        .await
        .unwrap();
    sqlx::query("CREATE TRIGGER teste_falha_pedido BEFORE INSERT ON app.pedido_redefinicao FOR EACH ROW EXECUTE FUNCTION app.teste_falha_pedido()")
        .execute(&c.superusuario)
        .await
        .unwrap();
    envelhecer_pedidos(&c.superusuario, a, 61).await;
    assert_eq!(
        pedir().await.0,
        StatusCode::NO_CONTENT,
        "a resposta não espera o pedido"
    );
    // A rota responde antes do trabalho: a espera é fixa, só para o pedido falhado terminar.
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(
        auditorias_de(&c.superusuario, a).await,
        1,
        "auditoria da falha não fica gravada"
    );
    assert_eq!(
        pedidos_de(&c.superusuario, a).await,
        1,
        "pedido falhado não fica gravado"
    );
    assert_eq!(
        recebidas.lock().unwrap().len(),
        1,
        "sem e-mail do pedido falhado"
    );
    c.fechar().await;
}

#[tokio::test]
async fn canal_desligado_responde_503_e_nao_grava_pedido() {
    let (superusuario, base, nome) = common::banco_isolado().await;
    sqlx::query("UPDATE app.pessoa SET nome = 'Maria Teste', email = $1 WHERE id = 7")
        .bind("maria@exemplo.test")
        .execute(&superusuario)
        .await
        .unwrap();
    sqlx::query("INSERT INTO app.rls_segredo (segredo) VALUES (gen_random_bytes(32)) ON CONFLICT DO NOTHING")
        .execute(&superusuario)
        .await
        .unwrap();
    let como_app = common::smtp::pool_como_app(&base, &nome).await;
    let segredo = common::banco_apoio::segredo(&superusuario).await;
    let e = empresa(&superusuario).await;
    conceder(
        &superusuario,
        7,
        cargo_base(&superusuario, e.id, "administrador").await,
        e.id,
        None,
        &[],
    )
    .await;
    let a = alvo(&superusuario, Some(e.id)).await;
    let app = web::roteador_com_envio(
        como_app.clone(),
        common::chave_teste(),
        ORIGEM,
        false,
        segredo,
        None,
        4,
        None,
        web::ConfiguracaoCspMapa::do_ambiente(),
        None::<ConfigEmail>,
    );
    let (cookie, token) = sessao_de(&app, &superusuario, 7).await;
    let (status, _, _) = resposta(&app, pedido_admin(e.id, a, Some(&cookie), Some(&token))).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(pedidos_de(&superusuario, a).await, 0);
    common::limpar(&base, &nome).await;
    como_app.close().await;
    superusuario.close().await;
}
