mod common;

async fn confirmar_concessao_161(pool: &sqlx::PgPool) {
    // Confere a concessão esperada (não só que o insert foi ignorado por conflito de id).
    let esperada: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM app.concessao
         WHERE id = 161 AND pessoa_id = 31 AND empresa_id = 10 AND fazenda_id = 20 AND sub_area_id = 100",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(
        esperada, 1,
        "concessão 161 da pessoa 31 no nó 100 não está no banco"
    );
}

#[tokio::test]
async fn concessao_de_no_cobre_so_no_e_descendentes() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    sqlx::query(
        "INSERT INTO app.sub_area (id,empresa_id,fazenda_id,pai_id,nome,nivel) VALUES
         (100,10,20,99,'No',2), (99,10,20,NULL,'Pai',1),
         (101,10,20,100,'Descendente',3), (102,10,20,99,'Irma',2)
         ON CONFLICT DO NOTHING",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO app.pessoa (id,cpf,senha_hash) VALUES (31,'removido:31','hash') ON CONFLICT DO NOTHING")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO app.concessao (id,pessoa_id,empresa_id,fazenda_id,sub_area_id,cargo_id)
         VALUES (161,31,10,20,100,40) ON CONFLICT DO NOTHING",
    )
    .execute(&pool)
    .await
    .unwrap();
    confirmar_concessao_161(&pool).await;

    let segredo = common::segredo(&pool).await;
    let mut tx = banco::transacao_com_contexto(&pool, 31, "", "10", "10", "20", &segredo)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let resultados: Vec<(i64, bool)> = sqlx::query_as(
        "SELECT id, app.autorizado(10,20,id,'ver')
         FROM (VALUES (100::bigint),(101::bigint),(99::bigint),(102::bigint)) alvos(id)
         ORDER BY id",
    )
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    assert_eq!(
        resultados,
        vec![(99, false), (100, true), (101, true), (102, false)]
    );
    assert!(
        !sqlx::query_scalar::<_, bool>("SELECT app.autorizado(10,20,NULL,'ver')")
            .fetch_one(&mut *tx)
            .await
            .unwrap()
    );
    assert!(
        !sqlx::query_scalar::<_, bool>("SELECT app.autorizado(10,21,NULL,'ver')")
            .fetch_one(&mut *tx)
            .await
            .unwrap()
    );
}

#[tokio::test]
async fn bootstrap_de_vinculos_exige_identidade_assinada_e_papel_app() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    let segredo = common::segredo(&pool).await;
    let mut tx = banco::transacao_com_contexto(&pool, 30, "", "10", "10", "20", &segredo)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let com_identidade: bool = sqlx::query_scalar(
        "SELECT EXISTS (
             SELECT 1 FROM app.vinculos_da_pessoa(30, now()) WHERE concessao_id = 60
         )",
    )
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert!(com_identidade);

    sqlx::query("SELECT set_config('app.assinatura_pessoa','forjada',true)")
        .execute(&mut *tx)
        .await
        .unwrap();
    let forjada: i64 = sqlx::query_scalar("SELECT count(*) FROM app.vinculos_da_pessoa(30, now())")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(forjada, 0);
}

#[tokio::test]
async fn bootstrap_de_vinculos_nega_identidade_ausente_ou_de_outra_pessoa() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    sqlx::query("INSERT INTO app.pessoa (id,cpf,senha_hash) VALUES (32,'removido:32','hash') ON CONFLICT DO NOTHING")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO app.concessao (id,pessoa_id,empresa_id,fazenda_id,cargo_id)
         VALUES (62,32,10,20,40) ON CONFLICT DO NOTHING",
    )
    .execute(&pool)
    .await
    .unwrap();
    let conferida: i64 =
        sqlx::query_scalar("SELECT count(*) FROM app.concessao WHERE id = 62 AND pessoa_id = 32")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(conferida, 1, "concessão 62 da pessoa 32 deve existir");

    let mut sem_identidade = pool.begin().await.unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *sem_identidade)
        .await
        .unwrap();
    let ausente: i64 = sqlx::query_scalar("SELECT count(*) FROM app.vinculos_da_pessoa(32, now())")
        .fetch_one(&mut *sem_identidade)
        .await
        .unwrap();
    assert_eq!(ausente, 0, "identidade ausente não pode listar vínculos");
    sem_identidade.rollback().await.unwrap();

    let segredo = common::segredo(&pool).await;
    let mut tx = banco::transacao_com_contexto(&pool, 30, "", "10", "10", "20", &segredo)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let de_outra: i64 =
        sqlx::query_scalar("SELECT count(*) FROM app.vinculos_da_pessoa(32, now())")
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    assert_eq!(
        de_outra, 0,
        "assinatura da pessoa 30 não pode listar vínculos da pessoa 32"
    );
    let propria: bool = sqlx::query_scalar(
        "SELECT EXISTS (
             SELECT 1 FROM app.vinculos_da_pessoa(30, now()) WHERE concessao_id = 60
         )",
    )
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert!(
        propria,
        "controle positivo: a própria identidade lista vínculo"
    );
    tx.rollback().await.unwrap();
}

// O bootstrap de vínculos só exige identidade assinada: sem escopo assinado (app.assinatura,
// app.empresas etc.), só app.pessoa + app.assinatura_pessoa já basta.
#[tokio::test]
async fn bootstrap_de_vinculos_funciona_so_com_assinatura_pessoa() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    let segredo = common::segredo(&pool).await;
    let mut tx = pool.begin().await.unwrap();
    let txid: i64 = sqlx::query_scalar("SELECT txid_current()::bigint")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    let sig = banco::assinatura_pessoa(&segredo, txid, 30);
    sqlx::query(
        "SELECT set_config('app.pessoa','30',true), set_config('app.assinatura_pessoa',$1,true)",
    )
    .bind(sig)
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let com_identidade: bool = sqlx::query_scalar(
        "SELECT EXISTS (
             SELECT 1 FROM app.vinculos_da_pessoa(30, now()) WHERE concessao_id = 60
         )",
    )
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert!(
        com_identidade,
        "bootstrap deve funcionar só com assinatura de pessoa, sem escopo assinado"
    );
    let escopo_ausente: bool = sqlx::query_scalar("SELECT app.contexto_valido()")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert!(
        !escopo_ausente,
        "controle: o escopo assinado completo não foi instalado"
    );
    tx.rollback().await.unwrap();
}
