mod common;

// Categoria é filtrada pela concessão: concedida passa, não concedida nega (a comparação não pode ser
// da coluna com ela mesma).
#[tokio::test]
async fn categoria_so_passa_se_concedida_na_concessao() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    sqlx::query("INSERT INTO app.concessao (id,pessoa_id,empresa_id,fazenda_id,cargo_id) VALUES (160,30,10,20,40) ON CONFLICT DO NOTHING")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO app.concessao_categoria (concessao_id,categoria) VALUES (160,'pesquisa') ON CONFLICT DO NOTHING")
        .execute(&pool)
        .await
        .unwrap();
    let segredo = common::segredo(&pool).await;
    let mut tx = banco::transacao_com_contexto(&pool, 30, "", "10", "10", "20", &segredo)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let concedida: bool =
        sqlx::query_scalar("SELECT app.autorizado(10,20,NULL,'ver','pesquisa',0)")
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    assert!(concedida, "categoria concedida na concessão deveria passar");
    let nao_concedida: bool =
        sqlx::query_scalar("SELECT app.autorizado(10,20,NULL,'ver','outra',0)")
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    assert!(!nao_concedida, "categoria não concedida deveria negar");
}
