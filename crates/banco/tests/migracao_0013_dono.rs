//! Migração 0013 aplicada pelo papel dono (NOSUPERUSER NOBYPASSRLS, como `servidor/banco/papeis.sql`), sobre um banco que
//! já tem a 0012. Confere o dono de cada uma das onze funções (oito da 0013 e três da 0014), o REVOKE de PUBLIC e o EXECUTE:
//! o papel app executa seis, as três de entrada da 0013 (`pode_convidar`, `cota_convites_esgotada` e `convidar_por_cpf`)
//! e as três da 0014 (`convites_recebidos`, `aceitar_convite`, `recusar_convite`); as cinco auxiliares da 0013 rodam
//! dentro delas, com o dono.
//! Mesmo molde de `migracao_0012_dono.rs`. Banco próprio, criado e removido aqui.
mod common;

use sqlx::PgPool;

const DONO: &str = "dono_migracao_0013_teste";

// (função, o papel app executa?). As de entrada são as duas que o app chama; as demais rodam dentro delas.
const FUNCOES: [(&str, bool); 11] = [
    ("app.cota_convites_esgotada()", true),
    (
        "app.pode_convidar(bigint, bigint, bigint, bigint, timestamptz, bigint[])",
        true,
    ),
    (
        "app.convidar_por_cpf(bigint, bigint, bigint, bigint, timestamptz, timestamptz, bigint[], text, text, text, bytea, text)",
        true,
    ),
    ("app.nivel_da_base(text)", false),
    ("app.sub_area_no_ramo(bigint, bigint)", false),
    ("app.escopo_arquivado_de(bigint, bigint, bigint)", false),
    (
        "app.pode_convidar_de(bigint, bigint, bigint, bigint, bigint, timestamptz, bigint[])",
        false,
    ),
    (
        "app.tem_concessao_igual(bigint, bigint, bigint, bigint, bigint, timestamptz, timestamptz, bigint[])",
        false,
    ),
    ("app.convites_recebidos()", true),
    ("app.aceitar_convite(bigint)", true),
    ("app.recusar_convite(bigint)", true),
];

async fn consulta_bool(su: &PgPool, sql: String) -> bool {
    sqlx::query_scalar(sqlx::AssertSqlSafe(sql))
        .fetch_one(su)
        .await
        .unwrap()
}

// As funções da 0013: dono phati_migracao, PUBLIC sem EXECUTE, e o papel app executa só as de entrada.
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
async fn migracao_0013_e_0014_pelo_dono_criam_as_funcoes_com_dono_e_execute_certos() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL")
        .expect("PHATI_TEST_DATABASE_URL exclusiva exigida para teste de banco descartável");
    let nome = format!("mig0013_{}", std::process::id());
    let (admin, su, dono) = common::preparar_banco_dono(&base, &nome, DONO).await;

    let mut conexao = common::conexao_do_dono(&dono, DONO).await;
    common::assumir_sessao_do_dono(&mut conexao, DONO).await;
    // Limite exclusivo: `< 13` aplica a 0012 também, que a 0013 pressupõe.
    common::aplicar_ate_versao(&mut conexao, sqlx::migrate!(), 13).await;
    let com_0012: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM _sqlx_migrations WHERE version = 12)")
            .fetch_one(&mut *conexao)
            .await
            .unwrap();
    assert!(com_0012, "a 0012 tem de estar aplicada antes da 0013");
    common::reafirmar_dono(&mut conexao, DONO).await;
    common::aplicar_so_versao(&mut conexao, sqlx::migrate!(), 13)
        .await
        .expect("0013 aplicada inteira pelo dono");
    common::reafirmar_dono(&mut conexao, DONO).await;
    common::aplicar_so_versao(&mut conexao, sqlx::migrate!(), 14)
        .await
        .expect("0014 aplicada inteira pelo dono");
    drop(conexao);

    conferir_funcoes(&su).await;

    dono.close().await;
    su.close().await;
    common::descartar_banco(&admin, &nome).await;
}
