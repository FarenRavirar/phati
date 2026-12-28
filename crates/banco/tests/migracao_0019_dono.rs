//! Migração 0019 aplicada pelo papel dono (NOSUPERUSER NOBYPASSRLS, como `servidor/banco/papeis.sql`), sobre um banco que já
//! tem as anteriores. Confere o dono da função de convites enviados com `onde`, o REVOKE de PUBLIC e o EXECUTE do papel app
//! (a função é de entrada, chamada pelo app). Mesmo molde de `migracao_0015_dono.rs`. Banco próprio, criado e removido aqui.
mod common;

const DONO: &str = "dono_migracao_0019_teste";

// (função, o papel app executa?). A de entrada nova é chamada pelo app.
const FUNCOES: [(&str, bool); 1] = [("app.convites_enviados_com_onde()", true)];

#[tokio::test]
async fn migracao_0019_pelo_dono_cria_a_funcao_com_dono_e_execute_certo() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL")
        .expect("PHATI_TEST_DATABASE_URL exclusiva exigida para teste de banco descartável");
    let nome = format!("mig0019_{}", std::process::id());
    let (admin, su, dono) = common::preparar_banco_dono(&base, &nome, DONO).await;

    let mut conexao = common::conexao_do_dono(&dono, DONO).await;
    common::assumir_sessao_do_dono(&mut conexao, DONO).await;
    // Limite exclusivo: `< 19` aplica as anteriores (0015 e 0017 incluídas), e a 0019 entra sozinha depois.
    common::aplicar_ate_versao(&mut conexao, sqlx::migrate!(), 19).await;
    let com_0017: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM _sqlx_migrations WHERE version = 17)")
            .fetch_one(&mut *conexao)
            .await
            .unwrap();
    assert!(com_0017, "a 0017 tem de estar aplicada antes da 0019");
    common::reafirmar_dono(&mut conexao, DONO).await;
    common::aplicar_so_versao(&mut conexao, sqlx::migrate!(), 19)
        .await
        .expect("0019 aplicada inteira pelo dono");
    drop(conexao);

    common::conferir_funcoes_dono(&su, &FUNCOES).await;

    dono.close().await;
    su.close().await;
    common::descartar_banco(&admin, &nome).await;
}
