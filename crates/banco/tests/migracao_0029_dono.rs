//! Migração 0029 aplicada pelo papel dono (NOSUPERUSER NOBYPASSRLS, como `servidor/banco/papeis.sql`) sobre um banco que
//! já tem Administrador de base. `app.cargo` tem FORCE RLS: sem o papel phati_migracao (BYPASSRLS) o INSERT em
//! `app.cargo_permissao` lê zero cargos e o Administrador existente fica sem `criar_estudo` e `gerenciar_tipo_estudo`.
//! Mesmo molde de `migracao_0021_dono.rs`. Banco próprio, criado e removido aqui.
mod common;

const DONO: &str = "dono_migracao_0029_teste";

const FUNCAO: &str = "app.conceder_criar_estudo_e_gerenciar_tipo_estudo()";

#[tokio::test]
async fn migracao_0029_pelo_dono_concede_as_acoes_de_estudo_ao_administrador_existente() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL")
        .expect("PHATI_TEST_DATABASE_URL exclusiva exigida para teste de banco descartável");
    let nome = format!("mig0029_{}", std::process::id());
    let (admin, su, dono) = common::preparar_banco_dono(&base, &nome, DONO).await;

    let mut conexao = common::conexao_do_dono(&dono, DONO).await;
    common::assumir_sessao_do_dono(&mut conexao, DONO).await;
    // Limite exclusivo: `< 29` aplica as anteriores, e a 0029 entra sozinha depois.
    common::aplicar_ate_versao(&mut conexao, sqlx::migrate!(), 29).await;
    common::reafirmar_dono(&mut conexao, DONO).await;

    // Empresa e cargos anteriores à 0029: um Administrador de base e um Usuário de base.
    sqlx::raw_sql(
        "INSERT INTO app.empresa (id, nome) VALUES (9290, 'Empresa Sintetica Mig 0029');
         INSERT INTO app.cargo (id, empresa_id, nome, nivel, base, de_base) VALUES
             (9291, 9290, 'Administrador', 4, 'administrador', true),
             (9292, 9290, 'Usuario', 1, 'usuario', true);",
    )
    .execute(&su)
    .await
    .unwrap();

    common::aplicar_so_versao(&mut conexao, sqlx::migrate!(), 29)
        .await
        .expect("0029 aplicada inteira pelo dono");
    drop(conexao);

    let do_admin: Vec<String> = sqlx::query_scalar(
        "SELECT p.chave FROM app.cargo_permissao cp JOIN app.permissao p ON p.id = cp.permissao_id
          WHERE cp.cargo_id = 9291 AND p.chave IN ('criar_estudo', 'gerenciar_tipo_estudo')
          ORDER BY p.chave",
    )
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(
        do_admin,
        vec!["criar_estudo", "gerenciar_tipo_estudo"],
        "o Administrador existente recebe as duas ações sob o dono NOBYPASSRLS"
    );

    let do_usuario: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM app.cargo_permissao cp JOIN app.permissao p ON p.id = cp.permissao_id
          WHERE cp.cargo_id = 9292 AND p.chave IN ('criar_estudo', 'gerenciar_tipo_estudo')",
    )
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(do_usuario, 0, "o Usuário não recebe as ações por base");

    common::conferir_funcoes_dono(&su, &[(FUNCAO, false)]).await;

    dono.close().await;
    su.close().await;
    common::descartar_banco(&admin, &nome).await;
}
