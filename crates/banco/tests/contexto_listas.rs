mod common;

// Lista vazia é ausência de IDs: plataforma com listas vazias, assinada pela aplicação, vale.
#[tokio::test]
async fn contexto_de_plataforma_com_listas_vazias_vale() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    let segredo = common::segredo(&pool).await;
    let mut tx = banco::transacao_com_contexto(&pool, 30, "1", "", "", "", &segredo)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let valido: bool = sqlx::query_scalar("SELECT app.contexto_valido()")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert!(
        valido,
        "plataforma com listas vazias assinadas deveria valer"
    );
    let empresa: i64 = sqlx::query_scalar("SELECT count(*) FROM app.empresa WHERE id = 10")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(
        empresa, 1,
        "pessoa de plataforma com concessão na empresa 10 deveria vê-la"
    );
}

// Lista malformada continua inválida, mesmo com assinatura correta: o banco é quem recusa.
#[tokio::test]
async fn lista_malformada_continua_invalida_no_banco() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    let segredo = common::segredo(&pool).await;
    for (empresas, fazendas) in [("1,,2", "20"), ("a", "20"), ("10", "a"), ("10", "20,")] {
        let mut tx = pool.begin().await.unwrap();
        common::contexto_bruto(&mut tx, &segredo, 30, "", empresas, "", fazendas).await;
        sqlx::query("SET LOCAL ROLE app")
            .execute(&mut *tx)
            .await
            .unwrap();
        let valido: bool = sqlx::query_scalar("SELECT app.contexto_valido()")
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        assert!(
            !valido,
            "lista malformada empresas={empresas:?} fazendas={fazendas:?} não pode valer"
        );
        let total: i64 = sqlx::query_scalar("SELECT count(*) FROM app.camada")
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        assert_eq!(total, 0);
        tx.rollback().await.unwrap();
    }
}
