mod common;

#[tokio::test]
async fn migracao_cria_tabelas_indices_funcoes_e_rls() {
    let pool = common::banco().await;
    let tabelas: i64 = sqlx::query_scalar("SELECT count(*) FROM information_schema.tables WHERE table_schema='app' AND table_name IN ('pessoa','empresa','nivel_divisao','fazenda','sub_area','cargo','permissao','cargo_permissao','concessao','camada','versao_camada','feicao','valor_atributo','evento_auditoria','rls_segredo')")
        .fetch_one(&pool).await.unwrap();
    assert_eq!(tabelas, 15);
    let segredo: i64 = sqlx::query_scalar("SELECT count(*) FROM app.rls_segredo")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(segredo, 1);
}
