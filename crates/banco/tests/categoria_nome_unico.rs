// Migração 0020 (spec 021 Fase 4, T4.1): nome de categoria de dado único dentro da empresa, e livre entre empresas.
// Dados sintéticos (common::montar). Caso feliz (nome novo e mesmo nome em outra empresa) e infeliz (mesmo nome na
// mesma empresa dá violação de unicidade, código 23505).
mod common;

use common::{empresa, montar};

async fn criar_categoria(
    pool: &sqlx::PgPool,
    empresa_id: i64,
    nome: &str,
) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(
        "INSERT INTO app.categoria_dado (empresa_id, nome) VALUES ($1, $2) RETURNING id",
    )
    .bind(empresa_id)
    .bind(nome)
    .fetch_one(pool)
    .await
}

// Feliz: o nome novo na empresa entra, e o mesmo nome em outra empresa também entra.
#[tokio::test]
async fn mesmo_nome_em_empresas_diferentes_e_aceito() {
    let (pool, e, _) = montar().await;
    criar_categoria(&pool, e.id, "Solos")
        .await
        .expect("nome novo na empresa");
    let outra = empresa(&pool).await;
    criar_categoria(&pool, outra.id, "Solos")
        .await
        .expect("mesmo nome em outra empresa");
}

// Infeliz: o segundo "Solos" na mesma empresa é recusado pelo índice único.
#[tokio::test]
async fn mesmo_nome_na_mesma_empresa_e_recusado() {
    let (pool, e, _) = montar().await;
    criar_categoria(&pool, e.id, "Solos")
        .await
        .expect("primeiro nome");
    let erro = criar_categoria(&pool, e.id, "Solos")
        .await
        .expect_err("duplicado precisa falhar");
    let codigo = erro
        .as_database_error()
        .and_then(|banco| banco.code().map(|c| c.to_string()));
    assert_eq!(codigo.as_deref(), Some("23505"), "{erro}");
}
