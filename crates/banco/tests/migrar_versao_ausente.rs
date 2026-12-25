// Regressão do T8.2a: o SHA anterior da pilha Rust recusava `banco migrar` com VersionMissing quando o banco
// tinha migração aplicada por uma versão mais nova. Com set_ignore_missing, versão ausente passa; checksum
// divergente de versão conhecida continua recusado.

use banco::ErroBanco;
use sqlx::AssertSqlSafe;

mod common;

async fn banco_descartavel(base: &str, nome: &str) -> String {
    common::criar_banco(base, nome).await;
    common::url_com_banco(base, nome)
}

#[tokio::test]
async fn migrar_aceita_versao_aplicada_que_o_codigo_nao_conhece() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    let nome = format!("phati020_versao_ausente_{}", std::process::id());
    let url = banco_descartavel(&base, &nome).await;
    let pool = banco::conectar(&url).await.unwrap();
    banco::migrar(&pool).await.unwrap();
    // Simula uma migração futura já aplicada no banco (versão que este código não embute).
    sqlx::query(
        "INSERT INTO _sqlx_migrations (version, description, success, checksum, execution_time)
         VALUES (99999, 'futura', true, '\\x00'::bytea, 0)",
    )
    .execute(&pool)
    .await
    .unwrap();
    let resultado = banco::migrar(&pool).await;
    pool.close().await;
    common::limpar_banco(&base, &nome).await;
    resultado.expect("versão aplicada ausente no código não pode recusar a migração");
}

#[tokio::test]
async fn migrar_recusa_checksum_divergente_mesmo_com_versao_ausente_tolerada() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    let nome = format!("phati020_checksum_{}", std::process::id());
    let url = banco_descartavel(&base, &nome).await;
    let pool = banco::conectar(&url).await.unwrap();
    banco::migrar(&pool).await.unwrap();
    let primeira = sqlx::migrate!()
        .iter()
        .next()
        .expect("há migrações embutidas")
        .version;
    sqlx::query(AssertSqlSafe(format!(
        "UPDATE _sqlx_migrations SET checksum = '\\x00'::bytea WHERE version = {primeira}"
    )))
    .execute(&pool)
    .await
    .unwrap();
    let resultado = banco::migrar(&pool).await;
    pool.close().await;
    common::limpar_banco(&base, &nome).await;
    match resultado {
        Err(ErroBanco::Migracao(sqlx::migrate::MigrateError::VersionMismatch(versao))) => {
            assert_eq!(versao, primeira);
        }
        outro => panic!("esperava VersionMismatch da versão {primeira}, veio {outro:?}"),
    }
}
