//! Migração 0017 aplicada pelo papel dono (NOSUPERUSER NOBYPASSRLS, como `servidor/banco/papeis.sql`), sobre um banco que
//! já tem a 0015. Confere o dono da função de acervo de fábrica, o REVOKE de PUBLIC e o EXECUTE do papel app (a função é
//! de entrada, chamada por `criar_empresa_com_titular`). Mesmo molde de `migracao_0015_dono.rs`. Banco próprio, criado e
//! removido aqui.
mod common;

const DONO: &str = "dono_migracao_0017_teste";

// (função, o papel app executa?). A carga de fábrica é chamada pelo app, na criação de empresa.
const FUNCOES: [(&str, bool); 1] = [("app.carregar_acervo_de_fabrica(bigint)", true)];

#[tokio::test]
async fn migracao_0017_pelo_dono_cria_a_carga_com_dono_e_execute_certo() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL")
        .expect("PHATI_TEST_DATABASE_URL exclusiva exigida para teste de banco descartável");
    let nome = format!("mig0017_{}", std::process::id());
    let (admin, su, dono) = common::preparar_banco_dono(&base, &nome, DONO).await;

    let mut conexao = common::conexao_do_dono(&dono, DONO).await;
    common::assumir_sessao_do_dono(&mut conexao, DONO).await;
    // Limite exclusivo: `< 17` aplica também a 0015, que a 0017 pressupõe (não há 0016 em disco; tipos de estudo e categoria de fábrica).
    common::aplicar_ate_versao(&mut conexao, sqlx::migrate!(), 17).await;
    let com_0015: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM _sqlx_migrations WHERE version = 15)")
            .fetch_one(&mut *conexao)
            .await
            .unwrap();
    assert!(com_0015, "a 0015 tem de estar aplicada antes da 0017");
    common::reafirmar_dono(&mut conexao, DONO).await;
    common::aplicar_so_versao(&mut conexao, sqlx::migrate!(), 17)
        .await
        .expect("0017 aplicada inteira pelo dono");
    drop(conexao);

    common::conferir_funcoes_dono(&su, &FUNCOES).await;

    dono.close().await;
    su.close().await;
    common::descartar_banco(&admin, &nome).await;
}
