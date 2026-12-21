// Spec 020 T5.13 (R33 f, R14): o escopo de plataforma sai da flag `administrador_plataforma` da pessoa ativa, lida no
// banco pela função assinada (o papel app não lê a coluna). Dados sintéticos; banco descartável (common::banco).
mod common;

use banco::escopo_da_pessoa;
use sqlx::PgPool;

// Pessoa sintética com a flag e o estado pedidos (CPF e busca são UUIDs gerados aqui).
async fn pessoa_com_flag(pool: &PgPool, administrador: bool, ativo: bool) -> i64 {
    sqlx::query_scalar(
        "INSERT INTO app.pessoa (cpf, cpf_busca, senha_hash, administrador_plataforma, ativo)
         VALUES (gen_random_uuid()::text, gen_random_uuid()::text, 'hash', $1, $2) RETURNING id",
    )
    .bind(administrador)
    .bind(ativo)
    .fetch_one(pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn administrador_ativo_recebe_escopo_de_plataforma() {
    let pool = common::banco().await;
    let segredo = common::segredo(&pool).await;
    let admin = pessoa_com_flag(&pool, true, true).await;
    let escopo = escopo_da_pessoa(&pool, admin, &segredo).await.unwrap();
    assert_eq!(escopo.plataforma, "1", "flag ativa deveria dar plataforma");
}

#[tokio::test]
async fn administrador_inativo_nao_recebe_plataforma() {
    let pool = common::banco().await;
    let segredo = common::segredo(&pool).await;
    let inativo = pessoa_com_flag(&pool, true, false).await;
    let escopo = escopo_da_pessoa(&pool, inativo, &segredo).await.unwrap();
    assert_eq!(
        escopo.plataforma, "",
        "pessoa inativa não recebe plataforma"
    );
}

#[tokio::test]
async fn pessoa_sem_flag_nao_recebe_plataforma() {
    let pool = common::banco().await;
    let segredo = common::segredo(&pool).await;
    let comum = pessoa_com_flag(&pool, false, true).await;
    let escopo = escopo_da_pessoa(&pool, comum, &segredo).await.unwrap();
    assert_eq!(escopo.plataforma, "", "sem a flag não há plataforma");
}

#[tokio::test]
async fn identidade_sem_assinatura_nao_le_a_flag() {
    // Infeliz: com a flag ativa, a função devolve falso sem o contexto assinado da pessoa.
    let pool = common::banco().await;
    let admin = pessoa_com_flag(&pool, true, true).await;
    let sem_contexto: bool = sqlx::query_scalar("SELECT app.administrador_de_plataforma($1)")
        .bind(admin)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(
        !sem_contexto,
        "a flag sozinha, sem contexto assinado, não pode dar acesso"
    );
}
