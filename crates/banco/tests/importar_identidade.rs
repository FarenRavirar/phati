// Spec 020 (R33 c, migração 0005): a identidade da origem recusa reexecução com outra origem, antes de qualquer escrita.
// Dados sintéticos; bancos descartáveis (common::par_importacao).
mod common;

use banco::{ErroBanco, importar};
use sqlx::PgPool;

async fn contagens(pool: &PgPool) -> Vec<i64> {
    let tabelas = [
        "pessoa",
        "empresa",
        "importacao_origem",
        "importacao_identidade_origem",
    ];
    let mut total = Vec::new();
    for tabela in tabelas {
        let n: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "SELECT count(*) FROM app.{tabela}"
        )))
        .fetch_one(pool)
        .await
        .unwrap();
        total.push(n);
    }
    total
}

// Feliz: a mesma origem reimportada continua aceita e não grava linha nova.
#[tokio::test]
async fn mesma_origem_reimportada_continua_aceita() {
    let par = common::par_importacao("ident_mesma").await;
    let chave = par.chave_origem();
    importar(
        &par.origem,
        &par.destino,
        &chave,
        &common::chave_teste(),
        &common::segredo_teste(),
    )
    .await
    .expect("primeira execução grava a identidade");
    assert_eq!(
        contagens(&par.destino).await[3],
        1,
        "a primeira execução grava uma identidade"
    );
    let antes = contagens(&par.destino).await;
    importar(
        &par.origem,
        &par.destino,
        &chave,
        &common::chave_teste(),
        &common::segredo_teste(),
    )
    .await
    .expect("mesma origem reimportada é aceita");
    assert_eq!(
        contagens(&par.destino).await,
        antes,
        "reimportação não grava linha nova"
    );
    par.limpar().await;
}

// Infeliz: origem diferente (outro banco de origem) é recusada com OrigemDiferente e nada é gravado.
#[tokio::test]
async fn origem_diferente_e_recusada_sem_gravar() {
    let par = common::par_importacao("ident_dif").await;
    let outra = common::par_importacao("ident_dif_outra").await;
    importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::segredo_teste(),
    )
    .await
    .expect("primeira execução");
    let antes = contagens(&par.destino).await;
    let erro = importar(
        &outra.origem,
        &par.destino,
        &outra.chave_origem(),
        &common::chave_teste(),
        &common::segredo_teste(),
    )
    .await
    .unwrap_err();
    assert!(matches!(erro, ErroBanco::OrigemDiferente), "erro: {erro}");
    assert_eq!(
        contagens(&par.destino).await,
        antes,
        "recusa não grava nada"
    );
    par.limpar().await;
    outra.limpar().await;
}

// Infeliz: destino com importação já gravada e sem identidade (anterior à 0005) não prova a origem: recusa.
#[tokio::test]
async fn destino_com_mapa_sem_identidade_e_recusado() {
    let par = common::par_importacao("ident_sem").await;
    sqlx::query(
        "INSERT INTO app.importacao_origem (fonte_tabela, fonte_id, destino_tabela, destino_id)
         VALUES ('pessoa', '1', 'pessoa', 1)",
    )
    .execute(&par.destino)
    .await
    .unwrap();
    let antes = contagens(&par.destino).await;
    let erro = importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::segredo_teste(),
    )
    .await
    .unwrap_err();
    assert!(matches!(erro, ErroBanco::OrigemDiferente), "erro: {erro}");
    assert_eq!(
        contagens(&par.destino).await,
        antes,
        "recusa não grava identidade nem linha"
    );
    par.limpar().await;
}

// Feliz e infeliz: a tabela da identidade tem RLS ativa e forçada, dono phati_migracao, e o papel app não lê nem grava (42501).
#[tokio::test]
async fn tabela_identidade_tem_rls_forcada_dono_migracao_e_app_negado() {
    let par = common::par_importacao("ident_rls").await;
    let (rls, forcada, dono): (bool, bool, String) = sqlx::query_as(
        "SELECT c.relrowsecurity, c.relforcerowsecurity, pg_get_userbyid(c.relowner)
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'app' AND c.relname = 'importacao_identidade_origem'",
    )
    .fetch_one(&par.destino)
    .await
    .unwrap();
    assert!(rls, "RLS ativa na identidade da origem");
    assert!(forcada, "RLS forçada na identidade da origem");
    assert_eq!(dono, "phati_migracao", "dono da identidade da origem");
    for sql in [
        "SELECT count(*) FROM app.importacao_identidade_origem",
        "INSERT INTO app.importacao_identidade_origem (id, identidade) VALUES (1, 'falso')",
    ] {
        let mut conn = par.destino.acquire().await.unwrap();
        sqlx::query("SET ROLE app")
            .execute(&mut *conn)
            .await
            .unwrap();
        let erro = sqlx::query(sqlx::AssertSqlSafe(sql.to_owned()))
            .execute(&mut *conn)
            .await
            .unwrap_err();
        let codigo = erro
            .as_database_error()
            .and_then(|d| d.code().map(|c| c.to_string()));
        assert_eq!(
            codigo.as_deref(),
            Some("42501"),
            "app não pode usar a identidade: {sql}"
        );
        sqlx::query("RESET ROLE").execute(&mut *conn).await.unwrap();
    }
    par.limpar().await;
}
