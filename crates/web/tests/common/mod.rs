use argon2::{Argon2, PasswordHasher};
use banco::migrar;
use sqlx::AssertSqlSafe;
use std::sync::atomic::{AtomicU64, Ordering};

static SEQUENCIA: AtomicU64 = AtomicU64::new(0);

pub async fn banco_isolado() -> (sqlx::PgPool, String, String) {
    let base = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    let nome = format!(
        "phati020_login_{}_{}",
        std::process::id(),
        SEQUENCIA.fetch_add(1, Ordering::Relaxed)
    );
    let admin = banco::conectar(&url_com_banco(&base, "postgres"))
        .await
        .unwrap();
    sqlx::raw_sql(AssertSqlSafe(format!("CREATE DATABASE {nome}")))
        .execute(&admin)
        .await
        .unwrap();
    admin.close().await;
    let url = url_com_banco(&base, &nome);
    let pool = banco::conectar(&url).await.unwrap();
    migrar(&pool).await.unwrap();
    let hash = Argon2::default()
        .hash_password(b"senha-correta")
        .unwrap()
        .to_string();
    sqlx::query("INSERT INTO app.pessoa (id, cpf, senha_hash) VALUES (7, '52998224725', $1)")
        .bind(hash)
        .execute(&pool)
        .await
        .unwrap();
    (pool, base, nome)
}

pub async fn limpar(base: &str, nome: &str) {
    let admin = banco::conectar(&url_com_banco(base, "postgres"))
        .await
        .unwrap();
    sqlx::raw_sql(AssertSqlSafe(format!(
        "DROP DATABASE IF EXISTS {nome} WITH (FORCE)"
    )))
    .execute(&admin)
    .await
    .unwrap();
    admin.close().await;
}

fn url_com_banco(url: &str, banco: &str) -> String {
    let (base, query) = url.split_once('?').unwrap_or((url, ""));
    let prefixo = base.rsplit_once('/').map(|(p, _)| p).unwrap();
    if query.is_empty() {
        format!("{prefixo}/{banco}")
    } else {
        format!("{prefixo}/{banco}?{query}")
    }
}
