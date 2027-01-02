//! Migração 0027 (spec 023 T1.5): publico_id em tabela existente sem DEFAULT volátil no ADD COLUMN (que reescreve a
//! tabela sob bloqueio). Linhas antigas são preenchidas antes do default, e NOT NULL é garantido sem reescrita.
//! Aplicada pelo papel dono (NOSUPERUSER NOBYPASSRLS, como `servidor/banco/papeis.sql`) sobre banco com linhas: as
//! tabelas têm FORCE RLS, então sem o papel phati_migracao (BYPASSRLS) o UPDATE alcança 0 linhas e o VALIDATE falha.
mod common;

use sqlx::{AssertSqlSafe, PgPool};

const DONO: &str = "dono_migracao_0027_teste";

#[test]
fn publico_id_nao_usa_default_volatil_no_add_column() {
    let sql = include_str!("../migrations/0027_catalogo_ingestao.sql");
    assert!(
        !sql.contains("ADD COLUMN publico_id uuid NOT NULL DEFAULT gen_random_uuid()"),
        "ADD COLUMN com DEFAULT volátil reescreve a tabela existente sob lock"
    );
    assert!(sql.contains("ADD COLUMN publico_id uuid;"));
    assert!(sql.contains("SET DEFAULT gen_random_uuid()"));
    assert!(sql.contains("SET LOCAL ROLE phati_migracao;"));
    assert!(
        sql.contains(
            "UPDATE app.feicao SET publico_id = gen_random_uuid() WHERE publico_id IS NULL"
        )
    );
    assert!(sql.contains("NOT NULL publico_id NOT VALID"));
    assert!(sql.contains("VALIDATE CONSTRAINT"));
}

async fn semear_antes_da_0027(pool: &PgPool) {
    sqlx::raw_sql(
        "INSERT INTO app.empresa (id, nome) VALUES (10, 'Empresa Sintetica');
         INSERT INTO app.fazenda (id, empresa_id, nome) VALUES (20, 10, 'Fazenda Sintetica');
         INSERT INTO app.tema (id, empresa_id, nome) VALUES (60, 10, 'Tema Sintetico');
         INSERT INTO app.camada (id, empresa_id, fazenda_id, nome) VALUES (70, 10, 20, 'Camada Sintetica');
         INSERT INTO app.versao_camada (id, empresa_id, fazenda_id, camada_id) VALUES (80, 10, 20, 70);
         INSERT INTO app.feicao (id, empresa_id, fazenda_id, versao_id, geometria)
             VALUES (90, 10, 20, 80, ST_GeomFromText('POINT(-47 -15)', 4326));",
    )
    .execute(pool)
    .await
    .unwrap();
}

async fn conferir_publico_id(pool: &PgPool) {
    for (tabela, id) in [
        ("tema", 60),
        ("camada", 70),
        ("versao_camada", 80),
        ("feicao", 90),
    ] {
        let publico: Option<String> = sqlx::query_scalar(AssertSqlSafe(format!(
            "SELECT publico_id::text FROM app.{tabela} WHERE id = $1"
        )))
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap();
        assert!(
            publico.is_some(),
            "linha antiga de {tabela} precisa receber publico_id"
        );
    }
    let publico_novo: String = sqlx::query_scalar(
        "INSERT INTO app.tema (empresa_id, nome) VALUES (10, 'Tema Novo') RETURNING publico_id::text",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    assert!(!publico_novo.is_empty(), "linha nova recebe o default");
    let erro = sqlx::query(
        "INSERT INTO app.tema (empresa_id, nome, publico_id) VALUES (10, 'Tema Nulo', NULL)",
    )
    .execute(pool)
    .await
    .unwrap_err();
    let codigo = erro
        .as_database_error()
        .and_then(|e| e.code().map(|c| c.into_owned()))
        .unwrap_or_default();
    assert_eq!(codigo, "23502", "publico_id precisa recusar NULL: {erro}");
}

#[tokio::test]
async fn publico_id_nao_reescreve_tabela_existente_e_preenche_linhas_antigas() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL")
        .expect("PHATI_TEST_DATABASE_URL exclusiva exigida para teste de banco descartável");
    let nome = format!("mig0027_{}", std::process::id());
    let (admin, su, dono) = common::preparar_banco_dono(&base, &nome, DONO).await;

    let mut conexao = common::conexao_do_dono(&dono, DONO).await;
    common::assumir_sessao_do_dono(&mut conexao, DONO).await;
    common::aplicar_ate_versao(&mut conexao, sqlx::migrate!(), 27).await;
    common::reafirmar_dono(&mut conexao, DONO).await;
    semear_antes_da_0027(&su).await;

    let antes: i64 = sqlx::query_scalar(
        "SELECT relfilenode::bigint FROM pg_class WHERE oid = 'app.feicao'::regclass",
    )
    .fetch_one(&su)
    .await
    .unwrap();
    common::aplicar_so_versao(&mut conexao, sqlx::migrate!(), 27)
        .await
        .expect("0027 aplicada inteira pelo dono");
    drop(conexao);
    let depois: i64 = sqlx::query_scalar(
        "SELECT relfilenode::bigint FROM pg_class WHERE oid = 'app.feicao'::regclass",
    )
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        antes, depois,
        "publico_id não pode reescrever app.feicao (relfilenode mudou)"
    );
    conferir_publico_id(&su).await;

    dono.close().await;
    su.close().await;
    common::descartar_banco(&admin, &nome).await;
}
