mod common;

#[tokio::test]
async fn papel_app_sem_contexto_ve_zero_e_contexto_assinado_ve_escopo() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    assert_eq!(common::count_as_app(&pool, "empresa").await, 0);
    assert_eq!(common::count_as_app(&pool, "fazenda").await, 0);
    assert_eq!(common::count_as_app(&pool, "camada").await, 0);
    let segredo = common::segredo(&pool).await;
    let mut tx = banco::transacao_com_contexto(&pool, 30, "", "10", "10", "20", &segredo)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let fazendas: i64 = sqlx::query_scalar("SELECT count(*) FROM app.fazenda")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(fazendas, 1);
    tx.commit().await.unwrap();
    let mut conn = pool.acquire().await.unwrap();
    sqlx::query("SET ROLE app")
        .execute(&mut *conn)
        .await
        .unwrap();
    let depois: i64 = sqlx::query_scalar("SELECT count(*) FROM app.fazenda")
        .fetch_one(&mut *conn)
        .await
        .unwrap();
    assert_eq!(depois, 0);
}

#[tokio::test]
async fn concessoes_em_duas_fazendas_respeitam_escopo_assinado_de_uma() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    sqlx::query("INSERT INTO app.fazenda (id,empresa_id,nome) VALUES (21,10,'Fazenda Sintetica Dois') ON CONFLICT DO NOTHING")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO app.concessao (id,pessoa_id,empresa_id,fazenda_id,cargo_id) VALUES (61,30,10,21,40) ON CONFLICT DO NOTHING")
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
    let total: i64 = sqlx::query_scalar("SELECT count(*) FROM app.fazenda")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(total, 1);
}

#[tokio::test]
async fn force_rls_e_app_sem_bypass() {
    let pool = common::banco().await;
    let forcas: i64 = sqlx::query_scalar("SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='app' AND c.relname IN ('empresa','nivel_divisao','fazenda','sub_area','cargo','categoria_dado','concessao','camada','versao_camada','feicao','valor_atributo') AND c.relforcerowsecurity").fetch_one(&pool).await.unwrap();
    assert_eq!(forcas, 11);
    let (bypass, dono): (bool, bool) = sqlx::query_as("SELECT rolbypassrls, pg_get_userbyid(relowner) = 'app' FROM pg_roles r JOIN pg_class c ON c.relname='empresa' WHERE r.rolname='app'").fetch_one(&pool).await.unwrap();
    assert!(!bypass);
    assert!(!dono);
    let tabelas_com_dono_app: i64 = sqlx::query_scalar("SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='app' AND c.relkind='r' AND pg_get_userbyid(c.relowner)='app'").fetch_one(&pool).await.unwrap();
    assert_eq!(
        tabelas_com_dono_app, 0,
        "papel app não pode ser dono de tabela do schema app"
    );
}
