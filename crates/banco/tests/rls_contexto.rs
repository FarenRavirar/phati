mod common;

#[tokio::test]
async fn contexto_forjado_ou_escopo_alterado_da_zero() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    let segredo = common::segredo(&pool).await;
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.pessoa','30',true), set_config('app.plataforma','',true), set_config('app.empresas','10',true), set_config('app.empresas_de_fazendas','10',true), set_config('app.fazendas','20',true), set_config('app.assinatura','forjada',true), set_config('app.assinatura_pessoa','forjada',true)").execute(&mut *tx).await.unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let zero: i64 = sqlx::query_scalar("SELECT count(*) FROM app.fazenda")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(zero, 0);
    let txid: i64 = sqlx::query_scalar("SELECT txid_current()::bigint")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    let assinatura = banco::assinatura(&segredo, txid, "", "10", "10", "20");
    sqlx::query(
        "SELECT set_config('app.assinatura',$1,true), set_config('app.fazendas','999',true)",
    )
    .bind(assinatura)
    .execute(&mut *tx)
    .await
    .unwrap();
    let escopo_alterado: i64 = sqlx::query_scalar("SELECT count(*) FROM app.fazenda")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(escopo_alterado, 0);
}

#[tokio::test]
async fn assinatura_de_outra_transacao_da_zero() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    let segredo = common::segredo(&pool).await;
    let mut primeira = pool.begin().await.unwrap();
    let txid: i64 = sqlx::query_scalar("SELECT txid_current()::bigint")
        .fetch_one(&mut *primeira)
        .await
        .unwrap();
    let assinatura = banco::assinatura(&segredo, txid, "", "10", "10", "20");
    primeira.rollback().await.unwrap();
    let mut segunda = pool.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.pessoa','30',true), set_config('app.plataforma','',true), set_config('app.empresas','10',true), set_config('app.empresas_de_fazendas','10',true), set_config('app.fazendas','20',true), set_config('app.assinatura',$1,true), set_config('app.assinatura_pessoa','forjada',true)").bind(assinatura).execute(&mut *segunda).await.unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *segunda)
        .await
        .unwrap();
    let zero: i64 = sqlx::query_scalar("SELECT count(*) FROM app.fazenda")
        .fetch_one(&mut *segunda)
        .await
        .unwrap();
    assert_eq!(zero, 0);
}

#[test]
fn contexto_exige_set_config_local() {
    let sql = include_str!("../src/lib.rs");
    assert!(sql.contains("set_config($1, $2, true)"));
    assert!(!sql.contains("set_config($1, $2, false)"));
}

#[tokio::test]
async fn app_tem_funcao_de_autorizacao_restrita() {
    let pool = common::banco().await;
    let (dono, executa): (String, bool) = sqlx::query_as(
        "SELECT pg_get_userbyid(p.proowner), has_function_privilege('app', 'app.autorizado(bigint,bigint,bigint,text,text,integer)', 'EXECUTE') FROM pg_proc p WHERE p.oid = 'app.autorizado(bigint,bigint,bigint,text,text,integer)'::regprocedure",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(dono, "phati_migracao");
    assert!(executa);
}

#[tokio::test]
async fn app_nao_le_nem_grava_segredo() {
    let pool = common::banco().await;
    let mut conn = pool.acquire().await.unwrap();
    sqlx::query("SET ROLE app")
        .execute(&mut *conn)
        .await
        .unwrap();
    assert!(
        sqlx::query("SELECT segredo FROM app.rls_segredo")
            .fetch_one(&mut *conn)
            .await
            .is_err()
    );
    assert!(
        sqlx::query("INSERT INTO app.rls_segredo (segredo) VALUES ('x')")
            .execute(&mut *conn)
            .await
            .is_err()
    );
}
