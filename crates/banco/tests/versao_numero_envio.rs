// Número e data de envio da versão (migração 0009, aba Camadas): ausente é NULL, zero ou negativo é recusado pela CHECK.
mod common;

#[tokio::test]
async fn numero_de_versao_aceita_ausente_e_aceita_um() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    sqlx::query("INSERT INTO app.versao_camada (id,empresa_id,fazenda_id,camada_id,vigente,numero,criada_em) VALUES (9201,10,20,70,false,NULL,NULL) ON CONFLICT DO NOTHING")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO app.versao_camada (id,empresa_id,fazenda_id,camada_id,vigente,numero,criada_em) VALUES (9202,10,20,70,false,1,now()) ON CONFLICT DO NOTHING")
        .execute(&pool)
        .await
        .unwrap();
    let (ausente, um): (Option<i32>, Option<i32>) =
        sqlx::query_as("SELECT (SELECT numero FROM app.versao_camada WHERE id = 9201), (SELECT numero FROM app.versao_camada WHERE id = 9202)")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(ausente, None);
    assert_eq!(um, Some(1));
}

#[tokio::test]
async fn numero_de_versao_zero_ou_negativo_e_recusado() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    for numero in ["0", "-1"] {
        let sql = format!(
            "INSERT INTO app.versao_camada (id,empresa_id,fazenda_id,camada_id,vigente,numero) VALUES (9203,10,20,70,false,{numero})"
        );
        let recusa = sqlx::query(sqlx::AssertSqlSafe(sql)).execute(&pool).await;
        match recusa {
            Err(sqlx::Error::Database(db)) => {
                assert_eq!(db.code().as_deref(), Some("23514"), "SQLSTATE: {db:?}");
                assert_eq!(
                    db.constraint(),
                    Some("versao_camada_numero_positivo"),
                    "constraint: {db:?}"
                );
            }
            outro => panic!("numero {numero} devia ser recusado pela CHECK, veio {outro:?}"),
        }
    }
}
