// Spec 021 T2.6: limites e formas de entrada de `POST /convites` (e-mail de 254 e 255, NUL no nome e no e-mail, corpo que
// não é JSON, tipo errado em `cargo_id`) e nome com marcação de script, que vai ao banco cru e volta só como JSON.
// Dados sintéticos; o SMTP aponta para a porta 1 (nada escuta), porque o envio é depois do commit e não muda o status.
mod common;

use axum::http::{StatusCode, header};
use common::convite::{cenario, convites_do_cpf};
use serde_json::{Value, json};

const CPF_NOVO: &str = "12345678909";

// Endereço de 254 caracteres (64 + "@" + 189), dentro do limite; o de 255 tem um caractere a mais no domínio.
fn email_no_limite() -> String {
    let dominio = format!("{}.{}.{}", "a".repeat(63), "b".repeat(63), "c".repeat(61));
    format!("{}@{dominio}", "u".repeat(64))
}

#[tokio::test]
async fn email_de_254_passa_e_255_e_recusado_na_rota() {
    let c = cenario(1).await;
    let no_limite = email_no_limite();
    assert_eq!(no_limite.chars().count(), 254);
    let (status, _, resposta) = c.enviar(&c.corpo(CPF_NOVO, "Nome", &no_limite)).await;
    assert_eq!(status, StatusCode::CREATED, "254 caracteres: {resposta}");

    let acima = format!("{no_limite}c");
    let (status, _, resposta) = c.enviar(&c.corpo("39053344705", "Nome", &acima)).await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "255 caracteres: {resposta}"
    );
    assert!(resposta.contains("email_invalido"), "{resposta}");
    assert_eq!(convites_do_cpf(&c.superusuario, "39053344705").await, 0);
    c.fechar().await;
}

// NUL no nome ou no e-mail, corpo que não é JSON e `cargo_id` como texto: 400 com código, sem gravar nada.
#[tokio::test]
async fn nul_corpo_malformado_e_tipo_errado_respondem_400_sem_gravar() {
    let c = cenario(1).await;
    let casos: Vec<(String, &str)> = vec![
        (c.corpo(CPF_NOVO, "Nome\u{0}X", "x@exemplo.test"), "nome"),
        (c.corpo(CPF_NOVO, "Nome", "x\u{0}@exemplo.test"), "email"),
        ("{nao-json".to_owned(), "json"),
        (
            json!({
                "nome": "Nome", "email": "x@exemplo.test", "cpf": CPF_NOVO,
                "cargo_id": "1", "empresa_id": c.empresa, "fazenda_id": c.fazenda,
            })
            .to_string(),
            "cargo_id texto",
        ),
    ];
    for (corpo, caso) in casos {
        let (status, _, resposta) = c.enviar(&corpo).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{caso}: {resposta}");
        assert_ne!(status, StatusCode::INTERNAL_SERVER_ERROR, "{caso}");
    }
    assert_eq!(convites_do_cpf(&c.superusuario, CPF_NOVO).await, 0);
    c.fechar().await;
}

// Nome com `<script>` é gravado cru e volta dentro de JSON (`application/json`), nunca como HTML.
#[tokio::test]
async fn nome_com_script_volta_como_json_e_nao_como_html() {
    let c = cenario(1).await;
    let nome = "<script>alert(1)</script>";
    let (status, cabecalhos, resposta) = c.enviar(&c.corpo(CPF_NOVO, nome, "x@exemplo.test")).await;
    assert_eq!(status, StatusCode::CREATED, "{resposta}");
    let tipo = cabecalhos
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    assert!(tipo.starts_with("application/json"), "content-type {tipo}");
    let json: Value = serde_json::from_str(&resposta).expect("corpo é JSON");
    assert!(json.is_object(), "{resposta}");
    let gravado: String = sqlx::query_scalar("SELECT nome FROM app.pessoa WHERE cpf_busca = $1")
        .bind(common::banco_apoio::chave_teste().busca(CPF_NOVO))
        .fetch_one(&c.superusuario)
        .await
        .unwrap();
    assert_eq!(gravado, nome);
    c.fechar().await;
}
