mod common;

use sqlx::AssertSqlSafe;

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

// Banco novo que não passou por common::banco() (que provisiona o segredo): a migração
// sozinha tem de deixar app.rls_segredo vazio.
#[tokio::test]
async fn migracao_deixa_rls_segredo_vazio_antes_do_provisionamento() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    let banco_teste = format!("phati020_migracao_{}", std::process::id());
    let admin_url = common::url_com_banco(&base, "postgres");
    let admin_pool = banco::conectar(&admin_url).await.unwrap();
    sqlx::raw_sql(AssertSqlSafe(format!("CREATE DATABASE {banco_teste}")))
        .execute(&admin_pool)
        .await
        .unwrap();
    admin_pool.close().await;
    let url = common::url_com_banco(&base, &banco_teste);

    let verificacao = tokio::spawn(async move {
        let pool = banco::conectar(&url).await.unwrap();
        banco::migrar(&pool).await.unwrap();
        let segredo: i64 = sqlx::query_scalar("SELECT count(*) FROM app.rls_segredo")
            .fetch_one(&pool)
            .await
            .unwrap();
        pool.close().await;
        segredo
    });
    let resultado = verificacao.await;

    let admin_pool = banco::conectar(&admin_url).await.unwrap();
    sqlx::raw_sql(AssertSqlSafe(format!(
        "DROP DATABASE IF EXISTS {banco_teste} WITH (FORCE)"
    )))
    .execute(&admin_pool)
    .await
    .unwrap();
    admin_pool.close().await;

    let segredo = match resultado {
        Ok(valor) => valor,
        Err(falha) => match falha.try_into_panic() {
            Ok(panico) => std::panic::resume_unwind(panico),
            Err(cancelada) => panic!("verificação da migração cancelada: {cancelada}"),
        },
    };
    assert_eq!(segredo, 0, "migração não pode provisionar o segredo");
}
