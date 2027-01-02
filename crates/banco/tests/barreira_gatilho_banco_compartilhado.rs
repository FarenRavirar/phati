// Barreira de DDL de gatilho: o banco de teste compartilhado (common::banco instala EVENT TRIGGER em
// ddl_command_start para CREATE TRIGGER) recusa CREATE TRIGGER e orienta usar banco_isolado; no banco isolado, passa.
mod common;

#[tokio::test]
async fn create_trigger_no_banco_compartilhado_falha_com_orientacao_banco_isolado() {
    let pool = common::banco().await;
    let erro = sqlx::query(
        "CREATE TRIGGER teste_barreira_gatilho BEFORE INSERT ON app.pessoa FOR EACH ROW EXECUTE FUNCTION app.sub_area_validar_nivel_pai()",
    )
    .execute(&pool)
    .await
    .expect_err("CREATE TRIGGER no banco compartilhado deve ser recusado");
    let mensagem = erro.to_string();
    assert!(
        mensagem.contains("banco_isolado"),
        "erro sem orientação de banco_isolado: {mensagem}"
    );
}

#[tokio::test]
async fn create_trigger_no_banco_isolado_passa() {
    let (pool, base, nome) = common::banco_isolado("barreira_gatilho").await;
    sqlx::raw_sql(
        "CREATE FUNCTION app.teste_barreira_gatilho() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$; \
         CREATE TRIGGER teste_barreira_gatilho BEFORE INSERT ON app.pessoa FOR EACH ROW EXECUTE FUNCTION app.teste_barreira_gatilho();",
    )
    .execute(&pool)
    .await
    .expect("CREATE TRIGGER no banco isolado deve passar");
    let existe: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'teste_barreira_gatilho' AND NOT tgisinternal)",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(existe, "gatilho criado no banco isolado");
    pool.close().await;
    common::limpar_banco(&base, &nome).await;
}
