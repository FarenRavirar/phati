//! Migração 0015 aplicada pelo papel dono (NOSUPERUSER NOBYPASSRLS, como `servidor/banco/papeis.sql`), sobre um banco que
//! já tem a 0014. Confere o dono das funções de convites enviados, o REVOKE de PUBLIC e o EXECUTE do papel app: as três
//! de entrada são executáveis pelo app; `convida_no_lugar` é auxiliar e não tem EXECUTE para app. Mesmo molde de
//! `migracao_0013_dono.rs`. Banco próprio, criado e removido aqui.
mod common;

use sqlx::PgPool;

const DONO: &str = "dono_migracao_0015_teste";

// (função, o papel app executa?). As três de entrada são chamadas pelo app; `convida_no_lugar` só pelas de entrada.
const FUNCOES: [(&str, bool); 4] = [
    ("app.convites_enviados()", true),
    ("app.cancelar_convite(bigint)", true),
    ("app.reenviar_convite(bigint)", true),
    (
        "app.convida_no_lugar(bigint, bigint, bigint, bigint)",
        false,
    ),
];

async fn consulta_bool(su: &PgPool, sql: String) -> bool {
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql))
        .fetch_one(su)
        .await
        .unwrap()
}

async fn conferir_funcoes(su: &PgPool) {
    for (funcao, app_executa) in FUNCOES {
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
        let publico = consulta_bool(
            su,
            format!("SELECT has_function_privilege('public', '{funcao}', 'EXECUTE')"),
        )
        .await;
        assert!(!publico, "{funcao}: PUBLIC não executa");
        let app = consulta_bool(
            su,
            format!("SELECT has_function_privilege('app', '{funcao}', 'EXECUTE')"),
        )
        .await;
        assert_eq!(app, app_executa, "{funcao}: o papel app executa");
    }
}

#[tokio::test]
async fn migracao_0015_pelo_dono_cria_as_funcoes_com_dono_e_execute_certo() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL")
        .expect("PHATI_TEST_DATABASE_URL exclusiva exigida para teste de banco descartável");
    let nome = format!("mig0015_{}", std::process::id());
    let (admin, su, dono) = common::preparar_banco_dono(&base, &nome, DONO).await;

    let mut conexao = common::conexao_do_dono(&dono, DONO).await;
    common::assumir_sessao_do_dono(&mut conexao, DONO).await;
    // Limite exclusivo: `< 15` aplica a 0014 também, que a 0015 pressupõe (`pode_convidar_de` da 0013).
    common::aplicar_ate_versao(&mut conexao, sqlx::migrate!(), 15).await;
    let com_0014: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM _sqlx_migrations WHERE version = 14)")
            .fetch_one(&mut *conexao)
            .await
            .unwrap();
    assert!(com_0014, "a 0014 tem de estar aplicada antes da 0015");
    common::reafirmar_dono(&mut conexao, DONO).await;
    common::aplicar_so_versao(&mut conexao, sqlx::migrate!(), 15)
        .await
        .expect("0015 aplicada inteira pelo dono");
    drop(conexao);

    conferir_funcoes(&su).await;

    dono.close().await;
    su.close().await;
    common::descartar_banco(&admin, &nome).await;
}
