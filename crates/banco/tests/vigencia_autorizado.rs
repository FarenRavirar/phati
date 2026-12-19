mod common;

// A vigência de app.autorizado é reavaliada por statement_timestamp() dentro da mesma transação:
// Com now() (transaction_timestamp) a concessão vencida continuaria valendo até o COMMIT.
#[tokio::test]
async fn vencimento_e_reavaliado_dentro_da_mesma_transacao() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    let segredo = common::segredo(&pool).await;
    let pessoa: i64 = 900 + (std::process::id() as i64 % 100_000);
    let mut tx = banco::transacao_com_contexto(&pool, pessoa, "", "10", "10", "20", &segredo)
        .await
        .unwrap();
    sqlx::query("INSERT INTO app.pessoa (id,cpf,senha_hash) VALUES ($1,$2,'hash')")
        .bind(pessoa)
        .bind(format!("removido:{pessoa}"))
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO app.concessao (id,pessoa_id,empresa_id,fazenda_id,cargo_id,inicio,fim)
         VALUES ($1,$2,10,20,40, statement_timestamp() - interval '1 second', NULL)",
    )
    .bind(pessoa)
    .bind(pessoa)
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE app.concessao SET fim = statement_timestamp() + interval '2 seconds' WHERE id = $1",
    )
    .bind(pessoa)
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let antes: bool = sqlx::query_scalar("SELECT app.autorizado(10,20,NULL,'ver')")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert!(
        antes,
        "controle positivo: concessão ainda vigente deveria autorizar"
    );
    tokio::time::sleep(std::time::Duration::from_millis(2_500)).await;
    let depois: bool = sqlx::query_scalar("SELECT app.autorizado(10,20,NULL,'ver')")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    tx.rollback().await.unwrap();
    assert!(
        !depois,
        "concessão vencida na mesma transação deveria ser negada"
    );
}
