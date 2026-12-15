use sqlx::AssertSqlSafe;

#[tokio::test]
async fn seed_idempotente_e_preserva_ausencia_distinta_de_zero() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    let banco_teste = format!("phati020_seed_{}", std::process::id());
    let admin = base
        .rsplit_once('/')
        .map(|(prefix, _)| format!("{prefix}/postgres"))
        .unwrap();
    let admin_pool = banco::conectar(&admin).await.unwrap();
    sqlx::raw_sql(AssertSqlSafe(format!("CREATE DATABASE {banco_teste}")))
        .execute(&admin_pool)
        .await
        .unwrap();
    admin_pool.close().await;
    let url = format!("{}/{}", base.rsplit_once('/').unwrap().0, banco_teste);
    banco::executar_seed(&url).await.unwrap();
    banco::executar_seed(&url).await.unwrap();
    let pool = banco::conectar(&url).await.unwrap();
    let contagens: (i64, i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM app.empresa), (SELECT count(*) FROM app.fazenda), (SELECT count(*) FROM app.feicao), (SELECT count(*) FROM app.valor_atributo)",
    ).fetch_one(&pool).await.unwrap();
    assert_eq!(contagens, (1, 2, 2, 2));
    // Sequências avançadas após os INSERTs com id explícito: insert sem id não colide com o seed.
    sqlx::query("INSERT INTO app.empresa (nome) VALUES ('Empresa depois do seed')")
        .execute(&pool)
        .await
        .expect("insert sem id após o seed não pode colidir com id do seed");
    let ausente: Option<String> =
        sqlx::query_scalar("SELECT valor FROM app.valor_atributo WHERE id=2")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(ausente, None);
    let zero: Option<String> =
        sqlx::query_scalar("SELECT valor FROM app.valor_atributo WHERE id=1")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_ne!(zero, Some("0".to_owned()));
    pool.close().await;
    let admin_pool = banco::conectar(&admin).await.unwrap();
    sqlx::raw_sql(AssertSqlSafe(format!("DROP DATABASE {banco_teste}")))
        .execute(&admin_pool)
        .await
        .unwrap();
}
