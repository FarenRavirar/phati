// Spec 021 Fase 2, F1: a importação (`banco importar`) numa instalação nova, onde a migração 0012 já gravou o catálogo,
// traz as ações reais do Django. Antes da correção, `permissao` fazia INSERT sem ON CONFLICT e a chave repetida dava
// 23505 (importar.rs, `sql_inserir`). Agora a linha existente é reaproveitada e o id dela vai para `importacao_origem`.
// Dados sintéticos; banco de origem e destino descartáveis (common::par_importacao).
mod common;

use banco::importar;

#[tokio::test]
async fn importacao_reaproveita_acao_que_a_migracao_ja_gravou() {
    let par = common::par_importacao("permissao_existente").await;
    // Ações reais do Django (`servidor/permissao/migrations/0012_cargo_de_base.py`), uma delas também no catálogo da 0012.
    sqlx::query(
        "INSERT INTO permissao VALUES ('exportar_dados', 'Exportar a lista de fazendas em CSV (só o Administrador e o Curador de base)', false)",
    )
    .execute(&par.origem)
    .await
    .unwrap();
    sqlx::query("INSERT INTO cargo_permissao VALUES (10, 1, 'exportar_dados')")
        .execute(&par.origem)
        .await
        .unwrap();

    let relatorio = importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::segredo_teste(),
    )
    .await
    .expect("a importação não pode recusar ação que a migração já gravou");
    assert!(
        relatorio
            .tabelas
            .iter()
            .any(|c| c.origem_tabela == "permissao")
    );

    // Uma linha só, com o id que a migração deu (943), e o vínculo registrado com a origem.
    let linhas: Vec<i64> =
        sqlx::query_scalar("SELECT id FROM app.permissao WHERE chave = 'exportar_dados'")
            .fetch_all(&par.destino)
            .await
            .unwrap();
    assert_eq!(linhas, vec![943], "chave repetida não cria linha nova");
    let vinculo: i64 = sqlx::query_scalar(
        "SELECT destino_id FROM app.importacao_origem WHERE fonte_tabela = 'permissao' AND fonte_id = 'exportar_dados'",
    )
    .fetch_one(&par.destino)
    .await
    .unwrap();
    assert_eq!(vinculo, 943, "a origem aponta para o id reaproveitado");

    // O vínculo de cargo usa o id reaproveitado (a permissão não foi duplicada nem perdida).
    let concedida: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM app.cargo_permissao cp JOIN app.permissao p ON p.id = cp.permissao_id
          WHERE p.chave = 'exportar_dados'",
    )
    .fetch_one(&par.destino)
    .await
    .unwrap();
    assert_eq!(concedida, 1, "o cargo importado recebe a ação do catálogo");

    par.limpar().await;
}
