// Spec 024 (R5/R9, migração 0029): `criar_estudo` e `gerenciar_tipo_estudo` não vêm do Django. Em instalação nova, o
// cargo de Administrador importado precisa das duas ações, senão o Administrador de verdade não cria estudo nem gere
// tipo de estudo; o Usuário não recebe por base. Dados sintéticos: origem e destino são bancos descartáveis.
mod common;

use banco::importar;
use sqlx::PgPool;

async fn id_destino_cargo(destino: &PgPool, fonte_id: &str) -> i64 {
    sqlx::query_scalar(
        "SELECT destino_id FROM app.importacao_origem WHERE fonte_tabela = 'cargo' AND fonte_id = $1",
    )
    .bind(fonte_id)
    .fetch_one(destino)
    .await
    .unwrap()
}

async fn acoes_do_cargo(destino: &PgPool, cargo: i64) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT p.chave FROM app.cargo_permissao cp
           JOIN app.permissao p ON p.id = cp.permissao_id
          WHERE cp.cargo_id = $1
            AND p.chave IN ('criar_estudo', 'gerenciar_tipo_estudo')
          ORDER BY p.chave",
    )
    .bind(cargo)
    .fetch_all(destino)
    .await
    .unwrap()
}

#[tokio::test]
async fn administrador_importado_ganha_as_acoes_de_estudo_e_usuario_nao() {
    let par = common::par_importacao("acoes_estudo").await;
    importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::segredo_teste(),
    )
    .await
    .expect("importação com cargos de base");

    let administrador = id_destino_cargo(&par.destino, "1").await;
    assert_eq!(
        acoes_do_cargo(&par.destino, administrador).await,
        vec!["criar_estudo", "gerenciar_tipo_estudo"],
        "Administrador importado precisa das duas ações de estudo"
    );

    let usuario = id_destino_cargo(&par.destino, "2").await;
    assert!(
        acoes_do_cargo(&par.destino, usuario).await.is_empty(),
        "Usuário importado não pode receber as ações de estudo por base"
    );
    par.limpar().await;
}
