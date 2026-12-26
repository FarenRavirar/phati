// Spec 021 (R5, migração 0011): a ação ver_tabela_atributos não existe no Django. Em instalação nova, o cargo de
// Administrador importado precisa dela, senão a tabela de atributos some para quem é Administrador de verdade. O cargo de
// base usuário não recebe por base (só por concessão). Dados sintéticos: origem e destino são bancos descartáveis.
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

async fn cargos_com_ver_tabela_atributos(destino: &PgPool) -> Vec<i64> {
    sqlx::query_scalar(
        "SELECT cp.cargo_id FROM app.cargo_permissao cp
           JOIN app.permissao p ON p.id = cp.permissao_id
          WHERE p.chave = 'ver_tabela_atributos'
          ORDER BY cp.cargo_id",
    )
    .fetch_all(destino)
    .await
    .unwrap()
}

#[tokio::test]
async fn administrador_importado_ganha_ver_tabela_atributos_e_usuario_nao() {
    let par = common::par_importacao("ver_tabela").await;
    importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::segredo_teste(),
    )
    .await
    .expect("importação com cargos de base");

    // Caminho feliz: o Administrador da origem (base administrador) vira o cargo do destino com a ação.
    let administrador = id_destino_cargo(&par.destino, "1").await;
    let concedidos = cargos_com_ver_tabela_atributos(&par.destino).await;
    assert!(
        concedidos.contains(&administrador),
        "Administrador importado sem ver_tabela_atributos: {concedidos:?}"
    );

    // Caso negativo: cargo de base usuário não recebe a ação por base (R5: técnico e usuário só por concessão).
    let usuario = id_destino_cargo(&par.destino, "2").await;
    assert!(
        !concedidos.contains(&usuario),
        "usuário importado não pode receber a ação por base"
    );
    par.limpar().await;
}
