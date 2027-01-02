//! Migração 0026 aplicada pelo papel dono sobre um catálogo cuja sequência já deixou o id 945 ocupado por uma
//! permissão importada do Django (`importar.rs` insere sem id quando a chave não existe). O id fixo não pode colidir:
//! a 0026 insere `lancar_matricula` pela chave, deixa a sequência alocar o id e concede a permissão pelo id real.
//! Banco próprio, criado e removido aqui.
mod common;

const DONO: &str = "dono_migracao_0026_teste";

#[tokio::test]
async fn migracao_0026_com_id_945_ocupado_usa_id_da_sequencia_e_concede_pelo_id_real() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL")
        .expect("PHATI_TEST_DATABASE_URL exclusiva exigida para teste de banco descartável");
    let nome = format!("mig0026_{}", std::process::id());
    let (admin, su, dono) = common::preparar_banco_dono(&base, &nome, DONO).await;

    let mut conexao = common::conexao_do_dono(&dono, DONO).await;
    common::assumir_sessao_do_dono(&mut conexao, DONO).await;
    common::aplicar_ate_versao(&mut conexao, sqlx::migrate!(), 26).await;
    common::reafirmar_dono(&mut conexao, DONO).await;

    // Catálogo real de antes da 0026: a importação insere sem id, então a sequência entrega o 945 e o ocupa.
    // Empresa e cargo de base mínimos para conferir a concessão pelo id real.
    sqlx::raw_sql(
        "INSERT INTO app.permissao (chave, descricao, delegavel)
         VALUES ('permissao_importada_945', 'Permissão importada do Django', false);
         INSERT INTO app.empresa (id, nome) VALUES (9001, 'Empresa Servico 0026')
         ON CONFLICT (id) DO NOTHING;
         INSERT INTO app.cargo (id, empresa_id, nome, base, de_base)
         VALUES (9002, 9001, 'Tecnico Importado', 'tecnico', true)
         ON CONFLICT (id) DO NOTHING;",
    )
    .execute(&su)
    .await
    .unwrap();

    common::aplicar_so_versao(&mut conexao, sqlx::migrate!(), 26)
        .await
        .expect("0026 aplicada com o id 945 ocupado");
    drop(conexao);

    let id_importado: i64 =
        sqlx::query_scalar("SELECT id FROM app.permissao WHERE chave = 'permissao_importada_945'")
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(id_importado, 945, "a importação mantém o id que ocupava");
    let id_nova: i64 =
        sqlx::query_scalar("SELECT id FROM app.permissao WHERE chave = 'lancar_matricula'")
            .fetch_one(&su)
            .await
            .unwrap();
    assert_ne!(
        id_nova, 945,
        "lancar_matricula não pode sobrescrever o id importado"
    );
    let concedida: bool = sqlx::query_scalar(
        "SELECT EXISTS (
            SELECT 1 FROM app.cargo_permissao cp
             WHERE cp.cargo_id = 9002 AND cp.permissao_id = $1
         )",
    )
    .bind(id_nova)
    .fetch_one(&su)
    .await
    .unwrap();
    assert!(
        concedida,
        "o cargo de base importado recebe a permissão pelo id real"
    );

    dono.close().await;
    su.close().await;
    common::descartar_banco(&admin, &nome).await;
}
