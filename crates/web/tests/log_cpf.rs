mod common;

use web::login::{ResultadoLogin, autenticar, redigir_log};

#[test]
fn log_nao_carrega_cpf_em_claro() {
    let texto = redigir_log(&[
        ("cpf", common::CPF_SINTETICO),
        ("resultado", "processado"),
        ("erro", "credenciais"),
    ]);
    assert!(!texto.contains(common::CPF_SINTETICO));
    assert!(texto.contains("resultado=processado"));
}

#[tokio::test]
async fn login_e_auditoria_nao_guardam_cpf_em_claro() {
    let (pool, base, nome) = common::banco_isolado().await;
    let chave = common::chave_teste();
    let linha: String =
        sqlx::query_scalar("SELECT row_to_json(p)::text FROM app.pessoa p WHERE id = 7")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(!linha.contains(common::CPF_SINTETICO));
    for _ in 0..5 {
        let resultado = autenticar(&pool, &chave, common::CPF_SINTETICO, "errada")
            .await
            .unwrap();
        assert_eq!(resultado, ResultadoLogin::CredenciaisInvalidas);
        assert!(!format!("{resultado:?}").contains(common::CPF_SINTETICO));
    }
    let detalhes: Vec<String> =
        sqlx::query_scalar("SELECT detalhe::text FROM app.evento_auditoria ORDER BY id")
            .fetch_all(&pool)
            .await
            .unwrap();
    assert!(!detalhes.is_empty());
    for detalhe in detalhes {
        assert!(
            !detalhe.contains(common::CPF_SINTETICO),
            "CPF em claro na auditoria: {detalhe}"
        );
    }
    common::limpar(&base, &nome).await;
    pool.close().await;
}
