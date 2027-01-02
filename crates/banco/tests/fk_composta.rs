mod common;

use sqlx::postgres::PgQueryResult;
use sqlx::{Postgres, Transaction};

// Cada vínculo entre tabelas de camada e de feição tem de ficar na mesma fazenda do filho. A fazenda 22
// é outra fazenda da mesma empresa 10: pai de lá não pode ser referenciado por filho da fazenda 20.
async fn preparar(tx: &mut Transaction<'_, Postgres>) {
    sqlx::query("INSERT INTO app.fazenda (id,empresa_id,nome) VALUES (22,10,'Fazenda Fk Outra')")
        .execute(&mut **tx)
        .await
        .unwrap();
    sqlx::query("INSERT INTO app.camada (id,empresa_id,fazenda_id,nome) VALUES (81,10,22,'Camada outra fazenda')")
        .execute(&mut **tx)
        .await
        .unwrap();
    sqlx::query("INSERT INTO app.versao_camada (id,empresa_id,fazenda_id,camada_id,vigente) VALUES (93,10,22,81,true)")
        .execute(&mut **tx)
        .await
        .unwrap();
    sqlx::query("INSERT INTO app.feicao (id,empresa_id,fazenda_id,versao_id,geometria) VALUES (1093,10,22,93,ST_GeomFromText('POINT(-48 -16)',4326))")
        .execute(&mut **tx)
        .await
        .unwrap();
}

fn conferir_fk(resultado: Result<PgQueryResult, sqlx::Error>, constraint: &str) {
    match resultado {
        Err(sqlx::Error::Database(db)) => {
            assert_eq!(db.code().as_deref(), Some("23503"), "SQLSTATE: {db:?}");
            assert_eq!(db.constraint(), Some(constraint), "constraint: {db:?}");
        }
        outro => panic!("esperava violação de FK {constraint}, veio {outro:?}"),
    }
}

async fn inserir_recusado(tx: &mut Transaction<'_, Postgres>, sql: &'static str, constraint: &str) {
    sqlx::query("SAVEPOINT recusa_fk")
        .execute(&mut **tx)
        .await
        .unwrap();
    let recusa = sqlx::query(sql).execute(&mut **tx).await;
    conferir_fk(recusa, constraint);
    sqlx::query("ROLLBACK TO SAVEPOINT recusa_fk")
        .execute(&mut **tx)
        .await
        .unwrap();
}

#[tokio::test]
async fn versao_so_aceita_camada_da_mesma_fazenda() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    let mut tx = pool.begin().await.unwrap();
    preparar(&mut tx).await;
    sqlx::query("INSERT INTO app.versao_camada (id,empresa_id,fazenda_id,camada_id,vigente) VALUES (90,10,20,70,true)")
        .execute(&mut *tx)
        .await
        .unwrap();
    let linha: (i64, i64, i64, i64) = sqlx::query_as(
        "SELECT id, empresa_id, fazenda_id, camada_id FROM app.versao_camada WHERE id = 90",
    )
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert_eq!(linha, (90, 10, 20, 70));
    inserir_recusado(
        &mut tx,
        "INSERT INTO app.versao_camada (id,empresa_id,fazenda_id,camada_id,vigente) VALUES (91,10,20,81,true)",
        "versao_camada_empresa_id_fazenda_id_camada_id_fkey",
    )
    .await;
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn feicao_so_aceita_versao_da_mesma_fazenda() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    let mut tx = pool.begin().await.unwrap();
    preparar(&mut tx).await;
    sqlx::query("INSERT INTO app.versao_camada (id,empresa_id,fazenda_id,camada_id,vigente) VALUES (90,10,20,70,true)")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("INSERT INTO app.feicao (id,empresa_id,fazenda_id,versao_id,geometria) VALUES (1090,10,20,90,ST_GeomFromText('POINT(-47 -15)',4326))")
        .execute(&mut *tx)
        .await
        .unwrap();
    let linha: (i64, i64, i64, i64) = sqlx::query_as(
        "SELECT id, empresa_id, fazenda_id, versao_id FROM app.feicao WHERE id = 1090",
    )
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert_eq!(linha, (1090, 10, 20, 90));
    inserir_recusado(
        &mut tx,
        "INSERT INTO app.feicao (id,empresa_id,fazenda_id,versao_id,geometria) VALUES (1091,10,20,93,ST_GeomFromText('POINT(-47 -15)',4326))",
        "feicao_empresa_id_fazenda_id_versao_id_fkey",
    )
    .await;
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn valor_so_aceita_feicao_da_mesma_fazenda() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    let mut tx = pool.begin().await.unwrap();
    preparar(&mut tx).await;
    sqlx::query("INSERT INTO app.valor_atributo (id,empresa_id,fazenda_id,feicao_id,chave,valor) VALUES (2090,10,22,1093,'area','1')")
        .execute(&mut *tx)
        .await
        .unwrap();
    let linha: (i64, i64, i64, i64) = sqlx::query_as(
        "SELECT id, empresa_id, fazenda_id, feicao_id FROM app.valor_atributo WHERE id = 2090",
    )
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert_eq!(linha, (2090, 10, 22, 1093));
    inserir_recusado(
        &mut tx,
        "INSERT INTO app.valor_atributo (id,empresa_id,fazenda_id,feicao_id,chave,valor) VALUES (2091,10,20,1093,'area','1')",
        "valor_atributo_empresa_id_fazenda_id_feicao_id_fkey",
    )
    .await;
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn concessao_so_aceita_cargo_da_mesma_empresa() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    let mut tx = pool.begin().await.unwrap();
    // Nome próprio: 'Empresa Sintetica Dois' já é do seed (id 2) e de outros testes; o nome ativo é único sem caixa.
    sqlx::query("INSERT INTO app.empresa (id,nome) VALUES (11,'Empresa Sintetica Fk Composta')")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO app.cargo (id,empresa_id,nome) VALUES (141,11,'Cargo de outra empresa')",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    inserir_recusado(
        &mut tx,
        "INSERT INTO app.concessao (id,pessoa_id,empresa_id,fazenda_id,cargo_id) VALUES (162,30,10,20,141)",
        "concessao_empresa_id_cargo_id_fkey",
    )
    .await;
    sqlx::query("INSERT INTO app.concessao (id,pessoa_id,empresa_id,fazenda_id,cargo_id) VALUES (163,30,10,20,40)")
        .execute(&mut *tx)
        .await
        .unwrap();
    let linha: (i64, i64, i64, i64, i64) = sqlx::query_as(
        "SELECT id, pessoa_id, empresa_id, fazenda_id, cargo_id FROM app.concessao WHERE id = 163",
    )
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert_eq!(linha, (163, 30, 10, 20, 40));
    tx.rollback().await.unwrap();
}
