mod common;

// Cada vínculo entre tabelas de camada e de feição tem de ficar na mesma fazenda do filho. A fazenda 22
// é outra fazenda da mesma empresa 10: pai de lá não pode ser referenciado por filho da fazenda 20.
async fn preparar(pool: &sqlx::PgPool) {
    common::inserir_catalogo(pool).await;
    sqlx::query("INSERT INTO app.fazenda (id,empresa_id,nome) VALUES (22,10,'Fazenda Fk Outra') ON CONFLICT DO NOTHING")
        .execute(pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO app.camada (id,empresa_id,fazenda_id,nome) VALUES (81,10,22,'Camada outra fazenda') ON CONFLICT DO NOTHING")
        .execute(pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO app.versao_camada (id,empresa_id,fazenda_id,camada_id,vigente) VALUES (93,10,22,81,true) ON CONFLICT DO NOTHING")
        .execute(pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO app.feicao (id,empresa_id,fazenda_id,versao_id,geometria) VALUES (1093,10,22,93,ST_GeomFromText('POINT(-48 -16)',4326)) ON CONFLICT DO NOTHING")
        .execute(pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn versao_so_aceita_camada_da_mesma_fazenda() {
    let pool = common::banco().await;
    preparar(&pool).await;
    let aceita = sqlx::query("INSERT INTO app.versao_camada (id,empresa_id,fazenda_id,camada_id,vigente) VALUES (90,10,20,70,true) ON CONFLICT DO NOTHING")
        .execute(&pool)
        .await;
    assert!(
        aceita.is_ok(),
        "camada da mesma fazenda deveria ser aceita: {aceita:?}"
    );
    let recusa = sqlx::query("INSERT INTO app.versao_camada (id,empresa_id,fazenda_id,camada_id,vigente) VALUES (91,10,20,81,true)")
        .execute(&pool)
        .await;
    assert!(
        recusa.is_err(),
        "camada de outra fazenda da mesma empresa deveria ser recusada"
    );
}

#[tokio::test]
async fn feicao_so_aceita_versao_da_mesma_fazenda() {
    let pool = common::banco().await;
    preparar(&pool).await;
    sqlx::query("INSERT INTO app.versao_camada (id,empresa_id,fazenda_id,camada_id,vigente) VALUES (90,10,20,70,true) ON CONFLICT DO NOTHING")
        .execute(&pool)
        .await
        .unwrap();
    let aceita = sqlx::query("INSERT INTO app.feicao (id,empresa_id,fazenda_id,versao_id,geometria) VALUES (1090,10,20,90,ST_GeomFromText('POINT(-47 -15)',4326)) ON CONFLICT DO NOTHING")
        .execute(&pool)
        .await;
    assert!(
        aceita.is_ok(),
        "versão da mesma fazenda deveria ser aceita: {aceita:?}"
    );
    let recusa = sqlx::query("INSERT INTO app.feicao (id,empresa_id,fazenda_id,versao_id,geometria) VALUES (1091,10,20,93,ST_GeomFromText('POINT(-47 -15)',4326))")
        .execute(&pool)
        .await;
    assert!(
        recusa.is_err(),
        "versão de outra fazenda da mesma empresa deveria ser recusada"
    );
}

#[tokio::test]
async fn valor_so_aceita_feicao_da_mesma_fazenda() {
    let pool = common::banco().await;
    preparar(&pool).await;
    let aceita = sqlx::query("INSERT INTO app.valor_atributo (id,empresa_id,fazenda_id,feicao_id,chave,valor) VALUES (2090,10,22,1093,'area','1') ON CONFLICT DO NOTHING")
        .execute(&pool)
        .await;
    assert!(
        aceita.is_ok(),
        "feição da mesma fazenda deveria ser aceita: {aceita:?}"
    );
    let recusa = sqlx::query("INSERT INTO app.valor_atributo (id,empresa_id,fazenda_id,feicao_id,chave,valor) VALUES (2091,10,20,1093,'area','1')")
        .execute(&pool)
        .await;
    assert!(
        recusa.is_err(),
        "feição de outra fazenda da mesma empresa deveria ser recusada"
    );
}

#[tokio::test]
async fn concessao_so_aceita_cargo_da_mesma_empresa() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    sqlx::query("INSERT INTO app.empresa (id,nome) VALUES (11,'Empresa Sintetica Dois') ON CONFLICT DO NOTHING")
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO app.cargo (id,empresa_id,nome) VALUES (141,11,'Cargo de outra empresa') ON CONFLICT DO NOTHING")
        .execute(&pool)
        .await
        .unwrap();
    let recusa = sqlx::query("INSERT INTO app.concessao (id,pessoa_id,empresa_id,fazenda_id,cargo_id) VALUES (162,30,10,20,141)")
        .execute(&pool)
        .await;
    assert!(
        recusa.is_err(),
        "concessão com cargo de outra empresa deveria ser recusada"
    );
    let aceita = sqlx::query("INSERT INTO app.concessao (id,pessoa_id,empresa_id,fazenda_id,cargo_id) VALUES (163,30,10,20,40) ON CONFLICT DO NOTHING")
        .execute(&pool)
        .await;
    assert!(
        aceita.is_ok(),
        "cargo da mesma empresa deveria ser aceito: {aceita:?}"
    );
}
