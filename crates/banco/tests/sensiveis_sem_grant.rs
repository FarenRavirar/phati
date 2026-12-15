mod common;

// Sessão do papel app de outra empresa não lê tabela sensível: senha, auditoria e
// vínculos brutos só saem pelas funções SECURITY DEFINER, nunca por SELECT direto.
async fn app_de_outra_empresa_nao_le(sql: &'static str) {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    let segredo = common::segredo(&pool).await;
    let mut tx = banco::transacao_com_contexto(&pool, 30, "", "999", "999:20", "20", &segredo)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let lida: Result<i64, sqlx::Error> = sqlx::query_scalar(sql).fetch_one(&mut *tx).await;
    assert!(lida.is_err(), "papel app de outra empresa leu tabela sensível: {lida:?}");
}

#[tokio::test]
async fn app_de_outra_empresa_nao_le_pessoa() {
    app_de_outra_empresa_nao_le("SELECT count(*) FROM app.pessoa").await;
}

#[tokio::test]
async fn app_de_outra_empresa_nao_le_evento_auditoria() {
    app_de_outra_empresa_nao_le("SELECT count(*) FROM app.evento_auditoria").await;
}

#[tokio::test]
async fn app_de_outra_empresa_nao_le_cargo_permissao() {
    app_de_outra_empresa_nao_le("SELECT count(*) FROM app.cargo_permissao").await;
}

#[tokio::test]
async fn app_de_outra_empresa_nao_le_concessao_categoria() {
    app_de_outra_empresa_nao_le("SELECT count(*) FROM app.concessao_categoria").await;
}
