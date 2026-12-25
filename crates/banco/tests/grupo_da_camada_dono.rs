//! Migração 0010 aplicada pelo papel dono NOSUPERUSER NOBYPASSRLS (como o runner de produção), não pelo superusuário.
//! A função `app.grupo_da_camada` tem de ser dona `phati_migracao` (BYPASSRLS) para ler `tema` e `estudo` sob FORCE RLS;
//! com o dono errado a leitura some e o nome do tema vira nulo mesmo para quem tem a fazenda inteira. Os testes comuns rodam
//! como superusuário e não pegavam isso. Banco próprio (`grupo_dono_<pid>`), criado e removido aqui.
mod common;

use sqlx::{PgPool, postgres::PgPoolOptions};

const DONO: &str = "dono_grupo_teste";

/// Troca o nome do banco da URL, preservando a query string (mesma regra de `migracao_0009_dono.rs`).
fn url_do_banco(base: &str, nome: &str) -> String {
    common::url_com_banco(base, nome)
}

async fn criar_banco(base: &str, nome: &str) -> PgPool {
    let admin = PgPool::connect(&url_do_banco(base, "postgres"))
        .await
        .unwrap();
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "DROP DATABASE IF EXISTS \"{nome}\" WITH (FORCE)"
    )))
    .execute(&admin)
    .await
    .unwrap();
    sqlx::query(sqlx::AssertSqlSafe(format!("CREATE DATABASE \"{nome}\"")))
        .execute(&admin)
        .await
        .unwrap();
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "DO $$ BEGIN
           BEGIN
             CREATE ROLE {DONO} NOLOGIN NOSUPERUSER NOBYPASSRLS;
           EXCEPTION WHEN duplicate_object OR unique_violation THEN
             NULL;
           END;
         END $$"
    )))
    .execute(&admin)
    .await
    .unwrap();
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "ALTER DATABASE \"{nome}\" OWNER TO {DONO}"
    )))
    .execute(&admin)
    .await
    .unwrap();
    admin
}

async fn pool_do_dono(base: &str, nome: &str) -> PgPool {
    PgPoolOptions::new()
        .max_connections(2)
        .after_connect(|conexao, _| {
            Box::pin(async move {
                sqlx::query(sqlx::AssertSqlSafe(format!("SET ROLE {DONO}")))
                    .execute(&mut *conexao)
                    .await?;
                Ok(())
            })
        })
        .connect(&url_do_banco(base, nome))
        .await
        .unwrap()
}

/// Dono sem BYPASSRLS, membro de phati_migracao (como `servidor/banco/papeis.sql`), dono do schema public.
async fn preparar_banco(base: &str, nome: &str) -> (PgPool, PgPool, PgPool) {
    let admin = criar_banco(base, nome).await;
    let su = PgPool::connect(&url_do_banco(base, nome)).await.unwrap();
    common::provisionar_papeis(&su).await;
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "GRANT phati_migracao TO {DONO}"
    )))
    .execute(&admin)
    .await
    .unwrap();
    sqlx::query("CREATE EXTENSION IF NOT EXISTS postgis")
        .execute(&su)
        .await
        .unwrap();
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "ALTER SCHEMA public OWNER TO {DONO}"
    )))
    .execute(&su)
    .await
    .unwrap();
    let dono = pool_do_dono(base, nome).await;
    (admin, su, dono)
}

/// Semente mínima como superusuário: empresa, fazenda, pessoa com a fazenda inteira, tema, estudo e camada com grupo.
async fn semear(su: &PgPool) {
    let comandos = [
        "INSERT INTO app.empresa (id, nome) VALUES (10, 'Empresa Sintetica Grupo Dono')",
        "INSERT INTO app.fazenda (id, empresa_id, nome) VALUES (20, 10, 'Fazenda Sintetica Grupo Dono')",
        "INSERT INTO app.pessoa (id, cpf, senha_hash) VALUES (9432, 'removido:9432', 'hash'), (9433, 'removido:9433', 'hash')",
        "INSERT INTO app.cargo (id, empresa_id, nome) VALUES (40, 10, 'Leitura')",
        "INSERT INTO app.permissao (id, chave) VALUES (50, 'ver')",
        "INSERT INTO app.cargo_permissao (cargo_id, permissao_id) VALUES (40, 50)",
        "INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, cargo_id) VALUES (9451, 9432, 10, 20, 40)",
        "INSERT INTO app.tema (id, empresa_id, nome) VALUES (9460, 10, 'Tema Sintetico Dono')",
        "INSERT INTO app.estudo (id, empresa_id, fazenda_id, tema_id, nome) VALUES (9470, 10, 20, 9460, 'Estudo Sintetico Dono')",
        "INSERT INTO app.camada (id, empresa_id, fazenda_id, nome, estudo_id) VALUES (9480, 10, 20, 'Camada Dono', 9470)",
        "INSERT INTO app.rls_segredo (segredo) VALUES (gen_random_bytes(32)) ON CONFLICT DO NOTHING",
    ];
    for comando in comandos {
        sqlx::query(comando).execute(su).await.unwrap();
    }
}

async fn grupo_como_app(su: &PgPool, pessoa: i64, camada: i64) -> Option<String> {
    let segredo = common::segredo(su).await;
    let mut tx = banco::transacao_com_contexto(su, pessoa, "", "10", "10", "20", &segredo)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let grupo: Option<String> = sqlx::query_scalar("SELECT app.grupo_da_camada($1)")
        .bind(camada)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    tx.rollback().await.unwrap();
    grupo
}

#[tokio::test]
async fn grupo_da_camada_com_dono_nobypassrls_le_o_tema_so_para_quem_tem_acesso() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL")
        .expect("PHATI_TEST_DATABASE_URL exclusiva exigida para teste de banco descartável");
    let nome = format!("grupo_dono_{}", std::process::id());
    let (admin, su, dono) = preparar_banco(&base, &nome).await;

    // Migrações inteiras pelo dono, como em produção.
    sqlx::migrate!()
        .run(&dono)
        .await
        .expect("migrações aplicadas pelo dono NOBYPASSRLS");
    semear(&su).await;

    // Medição do papel: o dono não tem BYPASSRLS, e a função é dona phati_migracao (que tem).
    let dono_bypass: bool =
        sqlx::query_scalar("SELECT rolbypassrls FROM pg_roles WHERE rolname = $1")
            .bind(DONO)
            .fetch_one(&su)
            .await
            .unwrap();
    assert!(!dono_bypass, "o dono de teste tem BYPASSRLS");
    let proprietaria: String = sqlx::query_scalar(
        "SELECT pg_get_userbyid(proowner)::text FROM pg_proc WHERE proname = 'grupo_da_camada' AND pronamespace = 'app'::regnamespace",
    )
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(proprietaria, "phati_migracao");

    // Caminho feliz: com a fazenda inteira, o nome do tema sai mesmo com FORCE RLS em `tema`.
    assert_eq!(
        grupo_como_app(&su, 9432, 9480).await.as_deref(),
        Some("Tema Sintetico Dono")
    );
    // Caminho infeliz: pessoa sem concessão na fazenda não recebe o nome.
    assert_eq!(grupo_como_app(&su, 9433, 9480).await, None);

    dono.close().await;
    su.close().await;
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "DROP DATABASE \"{nome}\" WITH (FORCE)"
    )))
    .execute(&admin)
    .await
    .unwrap();
}
