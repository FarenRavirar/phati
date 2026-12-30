// Spec 021 Fase 2, F4 (T2.4): rotas de convites enviados (`GET /convites-enviados`, `DELETE /convites-enviados/{id}` e
// `POST /convites-enviados/{id}/reenviar`): contrato, 404 igual, 400 com o código do Django, CSRF, `no-store` e o e-mail
// depois do commit. As regras (autoridade, prazo, teto, auditoria) estão no banco (`crates/banco/tests/convites_enviados.rs`).
// Dados sintéticos.
mod common;

use axum::{
    body::Body,
    http::{HeaderMap, Request, StatusCode, header},
};
use common::convite::{Cenario, ORIGEM, cenario, pedido_sem_corpo as pedido, resposta_de};
use common::nova_pessoa;
use common::smtp::{Recebida, corpo_decodificado, esperar_mensagens, servidor_smtp_que_recusa};

// A pessoa logada no cenário é a 7, Administradora da empresa: ela convida e vê os próprios convites.
const LOGADA: i64 = 7;
type Resposta = (StatusCode, HeaderMap, String);

// Convite pendente de `quem` (a logada, por padrão) para uma pessoa nova do cenário.
async fn convite_de(c: &Cenario, quem: i64) -> i64 {
    let pessoa = nova_pessoa(&c.superusuario, false, None).await;
    let sql = "INSERT INTO app.convite (pessoa_id, convidado_por_id, cargo_id, empresa_id, fazenda_id, \
               empresa_nome, cargo_nome, expira_em, enviado_em, envios) VALUES ($1, $2, $3, $4, $5, 'Empresa', 'Cargo', \
               now() + interval '7 days', now() - interval '2 minutes', 1) RETURNING id";
    sqlx::query_scalar(sql)
        .bind(pessoa)
        .bind(quem)
        .bind(c.cargo_tecnico)
        .bind(c.empresa)
        .bind(c.fazenda)
        .fetch_one(&c.superusuario)
        .await
        .unwrap()
}

async fn ajustar(c: &Cenario, convite: i64, sql: &str) {
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "UPDATE app.convite SET {sql} WHERE id = {convite}"
    )))
    .execute(&c.superusuario)
    .await
    .unwrap();
}

fn tem_no_store(cabecalhos: &HeaderMap) -> bool {
    cabecalhos
        .get(header::CACHE_CONTROL)
        .map(|v| v.to_str().unwrap())
        == Some("no-store")
}

async fn situacao(c: &Cenario, convite: i64) -> (bool, i64) {
    sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT cancelado_em IS NOT NULL, envios::bigint FROM app.convite WHERE id = {convite}"
    )))
    .fetch_one(&c.superusuario)
    .await
    .unwrap()
}

// A lista traz só os convites enviados pela logada, com a forma do contrato (sem dado da pessoa) e `no-store`.
#[tokio::test]
async fn lista_so_os_enviados_pela_logada_com_no_store() {
    let c = cenario(0).await;
    let meu = convite_de(&c, LOGADA).await;
    let outro_convidador = nova_pessoa(&c.superusuario, false, None).await;
    convite_de(&c, outro_convidador).await;
    let (status, cabecalhos, corpo) =
        resposta_de(&c, pedido(&c, "GET", "/convites-enviados", None)).await;
    assert_eq!((status, tem_no_store(&cabecalhos)), (StatusCode::OK, true));
    let pagina: serde_json::Value = serde_json::from_str(&corpo).unwrap();
    assert_eq!(
        (pagina["pagina"].as_i64(), pagina["limite"].as_i64()),
        (Some(1), Some(25)),
        "{corpo}"
    );
    assert_eq!(pagina["total"].as_i64(), Some(1), "{corpo}");
    let lista = pagina["itens"].clone();
    assert_eq!(lista.as_array().map(Vec::len), Some(1), "{corpo}");
    assert_eq!(lista[0]["id"].as_i64(), Some(meu));
    let mut chaves: Vec<&str> = lista[0]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    chaves.sort_unstable();
    assert_eq!(
        chaves,
        vec![
            "cargo_nome",
            "criado_em",
            "empresa_id",
            "empresa_nome",
            "expira_em",
            "id",
            "onde",
            "vencido"
        ],
        "sem dado da pessoa convidada"
    );
    assert_eq!(lista[0]["vencido"], serde_json::json!(false));
    assert_eq!(lista[0]["empresa_id"], serde_json::json!(c.empresa));
    // `onde` com fazenda é o nome dela no banco (formato "<Fazenda>", sem sub-área).
    let nome_da_fazenda: String = sqlx::query_scalar("SELECT nome FROM app.fazenda WHERE id = $1")
        .bind(c.fazenda)
        .fetch_one(&c.superusuario)
        .await
        .unwrap();
    assert_eq!(lista[0]["onde"], serde_json::json!(nome_da_fazenda));
    c.fechar().await;
}

// Cancelar: sem token, 403 e nada muda; com token, 204 e `no-store`; de novo, 400 `convite_encerrado`.
#[tokio::test]
async fn cancelar_responde_204_depois_400_e_sem_token_403() {
    let c = cenario(0).await;
    let meu = convite_de(&c, LOGADA).await;
    let sem_token = resposta_de(
        &c,
        pedido(&c, "DELETE", &format!("/convites-enviados/{meu}"), None),
    )
    .await;
    assert_eq!(sem_token.0, StatusCode::FORBIDDEN);
    assert_eq!(situacao(&c, meu).await, (false, 1));

    let (status, cabecalhos, _) = resposta_de(
        &c,
        pedido(
            &c,
            "DELETE",
            &format!("/convites-enviados/{meu}"),
            Some(&c.token),
        ),
    )
    .await;
    assert_eq!(
        (status, tem_no_store(&cabecalhos)),
        (StatusCode::NO_CONTENT, true)
    );
    assert_eq!(situacao(&c, meu).await, (true, 1));

    let de_novo = resposta_de(
        &c,
        pedido(
            &c,
            "DELETE",
            &format!("/convites-enviados/{meu}"),
            Some(&c.token),
        ),
    )
    .await;
    assert_eq!(
        (de_novo.0, de_novo.2.as_str()),
        (StatusCode::BAD_REQUEST, r#"{"erro":"convite_encerrado"}"#)
    );

    c.fechar().await;
}

// Alheio, inexistente e id que não é número: 404 sem corpo (o último com `no-store`), e o convite alheio fica como está.
#[tokio::test]
async fn cancelar_alheio_inexistente_e_id_ruim_respondem_404() {
    let c = cenario(0).await;
    let alheio = convite_de(&c, nova_pessoa(&c.superusuario, false, None).await).await;
    let de_alheio = resposta_de(
        &c,
        pedido(
            &c,
            "DELETE",
            &format!("/convites-enviados/{alheio}"),
            Some(&c.token),
        ),
    )
    .await;
    let de_nada = resposta_de(
        &c,
        pedido(&c, "DELETE", "/convites-enviados/999999999", Some(&c.token)),
    )
    .await;
    let ruim = resposta_de(
        &c,
        pedido(&c, "DELETE", "/convites-enviados/abc", Some(&c.token)),
    )
    .await;
    assert_eq!(
        (de_alheio.0, de_alheio.2.as_str()),
        (StatusCode::NOT_FOUND, "")
    );
    assert_eq!((de_alheio.0, &de_alheio.2), (de_nada.0, &de_nada.2));
    assert_eq!(
        (ruim.0, tem_no_store(&ruim.1), ruim.2.as_str()),
        (StatusCode::NOT_FOUND, true, "")
    );
    assert_eq!(
        situacao(&c, alheio).await,
        (false, 1),
        "convite alheio intacto"
    );
    c.fechar().await;
}

// DELETE de navegador vem sem Content-Length: com sessão, origem e token, cancela (204); sem origem, 403 e nada muda.
#[tokio::test]
async fn cancelar_aceita_delete_sem_content_length_e_mantem_origem_e_csrf() {
    let c = cenario(0).await;
    let meu = convite_de(&c, LOGADA).await;
    let sem_corpo = |origem: bool| {
        let mut pedido = Request::builder()
            .method("DELETE")
            .uri(format!("/convites-enviados/{meu}"))
            .header(header::COOKIE, c.cookie.as_str())
            .header("x-csrf-token", c.token.as_str());
        if origem {
            pedido = pedido.header(header::ORIGIN, ORIGEM);
        }
        pedido.body(Body::empty()).unwrap()
    };
    let sem_origem = resposta_de(&c, sem_corpo(false)).await;
    assert_eq!(sem_origem.0, StatusCode::FORBIDDEN);
    assert_eq!(situacao(&c, meu).await, (false, 1));

    let (status, cabecalhos, _) = resposta_de(&c, sem_corpo(true)).await;
    assert_eq!(
        (status, tem_no_store(&cabecalhos)),
        (StatusCode::NO_CONTENT, true)
    );
    assert_eq!(situacao(&c, meu).await, (true, 1));
    c.fechar().await;
}

// Reenviar convite alheio pela URL direta, com sessão, origem e token válidos: 404 sem corpo e o contador fica como está.
#[tokio::test]
async fn reenviar_alheio_por_url_direta_responde_404_e_nao_conta_envio() {
    let c = cenario(0).await;
    let alheio = convite_de(&c, nova_pessoa(&c.superusuario, false, None).await).await;
    let (status, _, corpo) = resposta_de(
        &c,
        pedido(
            &c,
            "POST",
            &format!("/convites-enviados/{alheio}/reenviar"),
            Some(&c.token),
        ),
    )
    .await;
    assert_eq!((status, corpo.as_str()), (StatusCode::NOT_FOUND, ""));
    assert_eq!(
        situacao(&c, alheio).await,
        (false, 1),
        "convite alheio intacto"
    );
    c.fechar().await;
}

// Reenviar: 400 `reenvio_cedo` logo após o envio, sem e-mail; depois, 204 com `no-store`, envio contado e o e-mail de
// convite depois do commit, para o destinatário, com a validade nova. O SMTP aqui recusa o DATA: a mensagem chega ao
// servidor falso, o envio falha, e a resposta segue 204 (falha de envio não desfaz o reenvio).
#[tokio::test]
async fn reenviar_cedo_400_sem_email_e_depois_204_com_email_de_convite() {
    let (porta, recebidas) = servidor_smtp_que_recusa();
    let c = cenario(porta).await;
    let meu = convite_de(&c, LOGADA).await;
    ajustar(&c, meu, "enviado_em = now()").await;
    let cedo = resposta_de(
        &c,
        pedido(
            &c,
            "POST",
            &format!("/convites-enviados/{meu}/reenviar"),
            Some(&c.token),
        ),
    )
    .await;
    assert_eq!(
        (cedo.0, cedo.2.as_str()),
        (StatusCode::BAD_REQUEST, r#"{"erro":"reenvio_cedo"}"#)
    );
    assert_eq!(
        situacao(&c, meu).await,
        (false, 1),
        "recusa não gasta envio"
    );
    assert!(
        recebidas.lock().unwrap().is_empty(),
        "recusa não manda e-mail"
    );

    ajustar(&c, meu, "enviado_em = now() - interval '2 minutes'").await;
    let (status, cabecalhos, _) = resposta_de(
        &c,
        pedido(
            &c,
            "POST",
            &format!("/convites-enviados/{meu}/reenviar"),
            Some(&c.token),
        ),
    )
    .await;
    assert_eq!(
        (status, tem_no_store(&cabecalhos)),
        (StatusCode::NO_CONTENT, true)
    );
    assert_eq!(situacao(&c, meu).await, (false, 2));

    let mensagens = esperar_mensagens(&recebidas, 1).await;
    assert_eq!(mensagens.len(), 1, "um e-mail de convite depois do commit");
    conferir_email_do_reenvio(&c, meu, &mensagens[0]).await;
    c.fechar().await;
}

// Teto de 4 envios: com 4 o reenvio responde 400 `reenvio_esgotado`, sem gastar envio e sem e-mail; com 3 ainda sai (204).
#[tokio::test]
async fn reenviar_esgotado_400_sem_gastar_envio_nem_email_e_com_3_envios_ainda_sai() {
    let (porta, recebidas) = servidor_smtp_que_recusa();
    let c = cenario(porta).await;
    let esgotado = convite_de(&c, LOGADA).await;
    ajustar(
        &c,
        esgotado,
        "envios = 4, enviado_em = now() - interval '2 minutes'",
    )
    .await;
    let (status, _, corpo) = resposta_de(
        &c,
        pedido(
            &c,
            "POST",
            &format!("/convites-enviados/{esgotado}/reenviar"),
            Some(&c.token),
        ),
    )
    .await;
    assert_eq!(
        (status, corpo.as_str()),
        (StatusCode::BAD_REQUEST, r#"{"erro":"reenvio_esgotado"}"#)
    );
    assert_eq!(
        situacao(&c, esgotado).await,
        (false, 4),
        "recusa não gasta envio"
    );
    assert!(
        recebidas.lock().unwrap().is_empty(),
        "recusa não manda e-mail"
    );

    let ainda = convite_de(&c, LOGADA).await;
    ajustar(
        &c,
        ainda,
        "envios = 3, enviado_em = now() - interval '2 minutes'",
    )
    .await;
    let (status, _, _) = resposta_de(
        &c,
        pedido(
            &c,
            "POST",
            &format!("/convites-enviados/{ainda}/reenviar"),
            Some(&c.token),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(situacao(&c, ainda).await, (false, 4));
    esperar_mensagens(&recebidas, 1).await;
    c.fechar().await;
}

// O e-mail do reenvio vai para o destinatário do convite e traz a validade nova (a gravada no banco, `DD/MM/AAAA`).
async fn conferir_email_do_reenvio(c: &Cenario, convite: i64, mensagem: &Recebida) {
    let (email, validade): (String, String) = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT p.email, to_char(cv.expira_em AT TIME ZONE 'America/Sao_Paulo', 'DD/MM/YYYY') \
         FROM app.convite cv JOIN app.pessoa p ON p.id = cv.pessoa_id WHERE cv.id = {convite}"
    )))
    .fetch_one(&c.superusuario)
    .await
    .unwrap();
    assert_eq!(mensagem.destinatario, email, "vai para quem foi convidado");
    let corpo = corpo_decodificado(&mensagem.dados);
    assert!(
        corpo.contains(&format!("O convite vale até {validade}.")),
        "validade nova no e-mail: {corpo}"
    );
}

// Sem sessão, as três rotas não listam nem mexem no convite, e nenhum e-mail sai.
#[tokio::test]
async fn sem_sessao_as_tres_rotas_nao_respondem_nem_mexem() {
    let (porta, recebidas) = servidor_smtp_que_recusa();
    let c = cenario(porta).await;
    let meu = convite_de(&c, LOGADA).await;
    ajustar(&c, meu, "enviado_em = now() - interval '2 minutes'").await;
    let lista = sem_sessao(&c, "GET", "/convites-enviados".to_owned()).await;
    assert_eq!(lista.0, StatusCode::FOUND, "sem sessão, vai ao login");
    assert!(
        !lista.2.contains("cargo_nome"),
        "sem sessão, sem dado do convite"
    );
    let cancelar = sem_sessao(&c, "DELETE", format!("/convites-enviados/{meu}")).await;
    // Sem cookie não há token da sessão: o CSRF barra antes de chegar à sessão (403), e nada muda.
    assert_eq!(cancelar.0, StatusCode::FORBIDDEN, "sem sessão não cancela");
    let reenviar = sem_sessao(&c, "POST", format!("/convites-enviados/{meu}/reenviar")).await;
    assert_eq!(reenviar.0, StatusCode::FORBIDDEN, "sem sessão não reenvia");
    assert_eq!(situacao(&c, meu).await, (false, 1), "sem sessão nada muda");
    assert!(
        recebidas.lock().unwrap().is_empty(),
        "sem sessão não manda e-mail"
    );
    c.fechar().await;
}

// Reenviar sem token não passa (CSRF): 403, o envio não conta e nenhum e-mail sai.
#[tokio::test]
async fn reenviar_sem_token_403_nao_gasta_envio_nem_manda_email() {
    let (porta, recebidas) = servidor_smtp_que_recusa();
    let c = cenario(porta).await;
    let meu = convite_de(&c, LOGADA).await;
    ajustar(&c, meu, "enviado_em = now() - interval '2 minutes'").await;
    let sem_token = resposta_de(
        &c,
        pedido(
            &c,
            "POST",
            &format!("/convites-enviados/{meu}/reenviar"),
            None,
        ),
    )
    .await;
    assert_eq!(sem_token.0, StatusCode::FORBIDDEN);
    assert_eq!(situacao(&c, meu).await, (false, 1), "sem token nada muda");
    assert!(
        recebidas.lock().unwrap().is_empty(),
        "sem token não manda e-mail"
    );
    c.fechar().await;
}

// Pedido sem sessão, com a origem e o token do site, para as rotas de convites enviados.
async fn sem_sessao(c: &Cenario, metodo: &str, uri: String) -> Resposta {
    let pedido = Request::builder()
        .method(metodo)
        .uri(uri)
        .header(header::ORIGIN, ORIGEM)
        .header(header::CONTENT_LENGTH, "0")
        .header("x-csrf-token", c.token.as_str())
        .body(Body::empty())
        .unwrap();
    resposta_de(c, pedido).await
}
