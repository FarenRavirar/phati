// Spec 020 (R33 c): `ler_origem` roda com `row_security = off`. Papel de origem sem BYPASSRLS, em tabela com RLS, falha
// com 42501 e nada é gravado. Sem a configuração, a tabela voltaria vazia em silêncio e a importação seguiria.
// Dados sintéticos; banco descartável (common::par_importacao).
mod common;

use banco::{ErroBanco, importar};
use sqlx::PgPool;

async fn contagens(pool: &PgPool) -> Vec<i64> {
    let mut total = Vec::new();
    for tabela in [
        "pessoa",
        "empresa",
        "importacao_origem",
        "importacao_identidade_origem",
    ] {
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

// Opções de conexão do papel de origem: mesmo host, porta e banco da origem de teste, com o usuário e a senha desta
// prova. Montadas por campo (sem string de conexão com credencial no código).
fn opcoes_do_papel(
    base: &str,
    banco_origem: &str,
    papel: &str,
    senha: &str,
) -> sqlx::postgres::PgConnectOptions {
    let host_porta = base.rsplit('@').next().unwrap().split('/').next().unwrap();
    let (host, porta) = host_porta.split_once(':').unwrap();
    sqlx::postgres::PgConnectOptions::new()
        .host(host)
        .port(porta.parse().unwrap())
        .username(papel)
        .password(senha)
        .database(banco_origem)
}

#[tokio::test]
async fn origem_com_rls_sem_bypass_falha_e_nao_grava() {
    let par = common::par_importacao("origem_rls").await;
    // Papel de teste com nome e senha gerados na execução (o cluster é descartável).
    let papel = format!("phati_rls_{}", std::process::id());
    let senha = format!("senha-rls-{}", std::process::id());
    sqlx::raw_sql(sqlx::AssertSqlSafe(format!(
        "CREATE ROLE {papel} LOGIN PASSWORD '{senha}' NOBYPASSRLS;
         GRANT USAGE ON SCHEMA public TO {papel};
         GRANT SELECT ON ALL TABLES IN SCHEMA public TO {papel};
         ALTER TABLE public.pessoa ENABLE ROW LEVEL SECURITY;"
    )))
    .execute(&par.origem)
    .await
    .unwrap();
    let opcoes = opcoes_do_papel(&par.base, &par.origem_nome, &papel, &senha);
    let origem_sem_bypass = sqlx::postgres::PgPoolOptions::new()
        .max_connections(1)
        .connect_with(opcoes)
        .await
        .expect("conecta com o papel de teste");
    let antes = contagens(&par.destino).await;
    let erro = importar(
        &origem_sem_bypass,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::segredo_teste(),
    )
    .await
    .unwrap_err();
    let codigo = match &erro {
        ErroBanco::Sqlx(e) => e
            .as_database_error()
            .and_then(|d| d.code().map(|c| c.to_string())),
        _ => None,
    };
    assert_eq!(
        codigo.as_deref(),
        Some("42501"),
        "RLS na origem deve falhar explicitamente: {erro}"
    );
    assert_eq!(
        contagens(&par.destino).await,
        antes,
        "falha de leitura não grava nada"
    );
    origem_sem_bypass.close().await;
    // Papel é global ao cluster e não some com o banco de origem: removido aqui, depois de limpar_banco apagar os grants.
    let base = par.base.clone();
    par.limpar().await;
    let admin = sqlx::PgPool::connect(&base)
        .await
        .expect("conecta ao cluster para remover o papel");
    sqlx::query(sqlx::AssertSqlSafe(format!("DROP ROLE IF EXISTS {papel}")))
        .execute(&admin)
        .await
        .expect("remove o papel de teste");
    admin.close().await;
}
