//! Migração 0012 aplicada pelo papel dono (NOSUPERUSER NOBYPASSRLS, como `servidor/banco/papeis.sql`) sobre um catálogo que
//! já tem ações com outros ids (a importação gravou `exportar_dados` com id 77). A 0012 não pode trocar esse id nem
//! duplicar a chave; grava as ações novas com os ids fixos, avança a sequência, e deixa as funções com o dono e o
//! EXECUTE certos. Mesmo molde de `migracao_0011_dono.rs`. Banco próprio, criado e removido aqui.
mod common;

use sqlx::PgPool;

const DONO: &str = "dono_migracao_0012_teste";

/// Catálogo anterior à 0012, gravado como a importação grava: `exportar_dados` com id 77 (não o 943 da migração).
async fn semear_antes_da_0012(su: &PgPool) {
    sqlx::query(
        "INSERT INTO app.permissao (id, chave, descricao, delegavel) VALUES
            (77, 'exportar_dados', 'Exportar a lista de fazendas em CSV (importada)', false)",
    )
    .execute(su)
    .await
    .unwrap();
}

/// Semente antiga de 'ver' (`seed/sintetico.sql` antes da correção): sem descrição e com delegavel=false, o default da 0003.
async fn semear_ver_antiga(su: &PgPool) {
    sqlx::query("INSERT INTO app.permissao (id, chave) VALUES (1, 'ver')")
        .execute(su)
        .await
        .unwrap();
}

// Funções: dono phati_migracao, EXECUTE só para app (e não para PUBLIC).
async fn conferir_funcoes(su: &PgPool) {
    for funcao in [
        "app.pode_criar_empresa()",
        "app.criar_empresa_com_titular(text, text, text, text, bytea, text)",
    ] {
        let dono_da_funcao: String = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "SELECT pg_get_userbyid(p.proowner)::text FROM pg_proc p WHERE p.oid = '{funcao}'::regprocedure"
        )))
        .fetch_one(su)
        .await
        .unwrap();
        assert_eq!(
            dono_da_funcao, "phati_migracao",
            "{funcao} com o dono da migração"
        );
        let app: bool = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "SELECT has_function_privilege('app', '{funcao}', 'EXECUTE')"
        )))
        .fetch_one(su)
        .await
        .unwrap();
        assert!(app, "{funcao}: o papel app executa");
        let publico: bool = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "SELECT has_function_privilege('public', '{funcao}', 'EXECUTE')"
        )))
        .fetch_one(su)
        .await
        .unwrap();
        assert!(!publico, "{funcao}: PUBLIC não executa");
    }
}

#[tokio::test]
async fn ver_semeada_sem_delegavel_vira_delegavel_e_mantem_o_id() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL")
        .expect("PHATI_TEST_DATABASE_URL exclusiva exigida para teste de banco descartável");
    let nome = format!("mig0012v_{}", std::process::id());
    let (admin, su, dono) = common::preparar_banco_dono(&base, &nome, DONO).await;

    let mut conexao = common::conexao_do_dono(&dono, DONO).await;
    common::assumir_sessao_do_dono(&mut conexao, DONO).await;
    common::aplicar_ate_versao(&mut conexao, sqlx::migrate!(), 12).await;
    common::reafirmar_dono(&mut conexao, DONO).await;
    semear_ver_antiga(&su).await;
    let antes: bool = sqlx::query_scalar("SELECT delegavel FROM app.permissao WHERE chave = 'ver'")
        .fetch_one(&su)
        .await
        .unwrap();
    assert!(!antes, "semente antiga grava 'ver' sem delegável");

    common::aplicar_so_versao(&mut conexao, sqlx::migrate!(), 12)
        .await
        .expect("0012 aplicada inteira pelo dono");
    drop(conexao);

    let (id, descricao, delegavel): (i64, Option<String>, bool) =
        sqlx::query_as("SELECT id, descricao, delegavel FROM app.permissao WHERE chave = 'ver'")
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(id, 1, "'ver' mantém o id que já tinha");
    assert_eq!(
        descricao.as_deref(),
        Some("Ver o território e seus dados"),
        "o DO UPDATE grava a descrição da 0012 na linha semeada"
    );
    assert!(
        delegavel,
        "a 0012 corrige 'ver' para delegável, senão o Curador não convida"
    );

    dono.close().await;
    su.close().await;
    common::descartar_banco(&admin, &nome).await;
}

#[tokio::test]
async fn migracao_0012_pelo_dono_preserva_id_importado_e_cria_funcoes_com_o_dono_certo() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL")
        .expect("PHATI_TEST_DATABASE_URL exclusiva exigida para teste de banco descartável");
    let nome = format!("mig0012_{}", std::process::id());
    let (admin, su, dono) = common::preparar_banco_dono(&base, &nome, DONO).await;

    let mut conexao = common::conexao_do_dono(&dono, DONO).await;
    common::assumir_sessao_do_dono(&mut conexao, DONO).await;
    common::aplicar_ate_versao(&mut conexao, sqlx::migrate!(), 12).await;
    common::reafirmar_dono(&mut conexao, DONO).await;
    semear_antes_da_0012(&su).await;

    common::aplicar_so_versao(&mut conexao, sqlx::migrate!(), 12)
        .await
        .expect("0012 aplicada inteira pelo dono");
    drop(conexao);

    // A chave importada mantém o id que tinha: a migração não troca nem duplica.
    let ids: Vec<i64> =
        sqlx::query_scalar("SELECT id FROM app.permissao WHERE chave = 'exportar_dados'")
            .fetch_all(&su)
            .await
            .unwrap();
    assert_eq!(ids, vec![77], "chave já importada mantém o id dela");
    let ver_auditoria: i64 =
        sqlx::query_scalar("SELECT id FROM app.permissao WHERE chave = 'ver_auditoria'")
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(ver_auditoria, 944, "ação nova entra com o id fixo");

    // A sequência passou dos ids fixos: a próxima inserção sem id não colide.
    let proximo: i64 =
        sqlx::query_scalar("SELECT nextval(pg_get_serial_sequence('app.permissao', 'id'))")
            .fetch_one(&su)
            .await
            .unwrap();
    assert!(
        proximo > 944,
        "sequência entregaria {proximo}, que colide com 944"
    );

    conferir_funcoes(&su).await;

    dono.close().await;
    su.close().await;
    common::descartar_banco(&admin, &nome).await;
}
