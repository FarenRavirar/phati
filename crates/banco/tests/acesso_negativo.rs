mod common;

#[tokio::test]
async fn outra_empresa_e_sem_concessao_nao_veem_linhas() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    let segredo = common::segredo(&pool).await;
    // Controle: com a empresa 10 no contexto, a pessoa 30 vê a camada 70.
    let mut tx = banco::transacao_com_contexto(&pool, 30, "", "10", "10", "20", &segredo)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let controle: i64 = sqlx::query_scalar("SELECT count(*) FROM app.camada WHERE id = 70")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(
        controle, 1,
        "controle positivo: a pessoa 30 deveria ver a camada 70"
    );
    tx.rollback().await.unwrap();
    // Mesma pessoa e mesmas fazendas; só a lista de empresas muda para uma sem concessão.
    let mut tx = banco::transacao_com_contexto(&pool, 30, "", "999", "10", "20", &segredo)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let total: i64 = sqlx::query_scalar("SELECT count(*) FROM app.camada WHERE id = 70")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(total, 0);
    tx.rollback().await.unwrap();
    // Pessoa sem identidade no contexto: nada visível.
    let mut tx = banco::transacao_com_contexto(&pool, 999, "", "10", "10", "20", &segredo)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let total: i64 = sqlx::query_scalar("SELECT count(*) FROM app.camada")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(total, 0);
}

#[test]
fn regra_pura_negar_por_padrao() {
    let autorizado = dominio::Autorizacao {
        pessoa_id: 30,
        empresa_id: 10,
        fazenda_id: Some(20),
        sub_area_id: None,
        pode_ver: true,
        pode_editar: false,
        revogada: false,
        inicio: true,
        fim: false,
    };
    assert!(!dominio::pode(
        30,
        dominio::Acao::Ver,
        dominio::Alvo::Fazenda {
            empresa_id: 10,
            fazenda_id: 21
        },
        &[autorizado]
    ));
    assert!(!dominio::pode(
        30,
        dominio::Acao::Editar,
        dominio::Alvo::Fazenda {
            empresa_id: 10,
            fazenda_id: 20
        },
        &[autorizado]
    ));
    assert!(!dominio::pode(
        999,
        dominio::Acao::Ver,
        dominio::Alvo::Fazenda {
            empresa_id: 10,
            fazenda_id: 20
        },
        &[autorizado]
    ));
}
