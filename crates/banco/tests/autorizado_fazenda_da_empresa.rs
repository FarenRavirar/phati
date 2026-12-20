// Spec 020 (R33): `app.autorizado` exige que a fazenda do alvo seja da empresa do alvo, também no ramo de
// administrador de plataforma. Sem isso, a fazenda de uma empresa passava com o id de outra. Dados sintéticos.
mod common;

#[tokio::test]
async fn administrador_de_plataforma_nao_atravessa_fazenda_de_outra_empresa() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    sqlx::query("INSERT INTO app.empresa (id, nome) VALUES (99, 'Empresa outra sintetica') ON CONFLICT DO NOTHING")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("UPDATE app.pessoa SET administrador_plataforma = true WHERE id = 30")
        .execute(&pool)
        .await
        .unwrap();
    let segredo = common::segredo(&pool).await;
    let mut tx = banco::transacao_com_contexto(&pool, 30, "1", "", "", "", &segredo)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    // Fazenda 20 é da empresa 10: alvo com empresa 99 e fazenda 20 tem de ser recusado.
    let cruzado: bool = sqlx::query_scalar("SELECT app.autorizado(99, 20, NULL, 'ver')")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert!(!cruzado, "fazenda de outra empresa não pode autorizar");
    // Controle feliz: a empresa da fazenda autoriza; alvo sem fazenda segue o ramo de plataforma.
    let proprio: bool = sqlx::query_scalar("SELECT app.autorizado(10, 20, NULL, 'ver')")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert!(
        proprio,
        "administrador de plataforma com fazenda da própria empresa deveria entrar"
    );
    let sem_fazenda: bool = sqlx::query_scalar("SELECT app.autorizado(99, NULL, NULL, 'ver')")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert!(
        sem_fazenda,
        "alvo de empresa sem fazenda segue o ramo de plataforma"
    );
    tx.rollback().await.unwrap();
}
