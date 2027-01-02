//! Alcance de leitura de uma fazenda (`banco::alcance_da_fazenda_na_transacao`), no molde de `pode_na_transacao.rs`.
//! `visivel` = fazenda inteira ou alguma sub-área; `inteira` = fazenda toda. Ambas exigem que a pessoa pedida seja
//! a do contexto. Ids próprios (pessoa 3401, sub-áreas 1401/1402, concessão 63401), sem colisão com os outros testes.
mod common;

use banco::{AlcanceFazenda, alcance_da_fazenda_na_transacao};
use sqlx::PgPool;

const PESSOA_SO_SUB_AREA: i64 = 3401;

// Contexto da pessoa `pessoa` com as mesmas listas que os outros testes do banco usam (empresa 10, fazenda 20).
async fn tx_com_contexto(pool: &PgPool, pessoa: i64) -> sqlx::Transaction<'_, sqlx::Postgres> {
    let segredo = common::segredo(pool).await;
    let mut tx = banco::transacao_com_contexto(pool, pessoa, "", "10", "10", "20", &segredo)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    tx
}

async fn preparar(pool: &PgPool) {
    common::inserir_catalogo(pool).await;
    sqlx::query("INSERT INTO app.pessoa (id, cpf, senha_hash) VALUES (3401, 'removido:3401', 'hash') ON CONFLICT DO NOTHING")
        .execute(pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO app.sub_area (id, empresa_id, fazenda_id, pai_id, nome, nivel) VALUES
            (1401, 10, 20, NULL, 'Raiz alcance', 1), (1402, 10, 20, 1401, 'Filha alcance', 2)
         ON CONFLICT DO NOTHING",
    )
    .execute(pool)
    .await
    .unwrap();
    // Concessão só na filha (1402): a fazenda não é inteira, mas uma sub-área é alcançada.
    sqlx::query("INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id) VALUES (63401, 3401, 10, 20, 1402, 40) ON CONFLICT DO NOTHING")
        .execute(pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn fazenda_inteira_da_propria_pessoa_fica_visivel_e_inteira() {
    let pool = common::banco().await;
    preparar(&pool).await;
    // Pessoa 30 tem concessão de fazenda inteira (concessão 60, cargo 40 com `ver`) na fazenda 20.
    let mut tx = tx_com_contexto(&pool, 30).await;
    let alcance = alcance_da_fazenda_na_transacao(&mut tx, 30, 10, 20)
        .await
        .unwrap();
    assert_eq!(
        alcance,
        AlcanceFazenda {
            visivel: true,
            inteira: true
        },
        "caminho feliz: a fazenda inteira basta para ver e para ser inteira"
    );
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn so_sub_area_ve_a_fazenda_mas_nao_e_inteira() {
    let pool = common::banco().await;
    preparar(&pool).await;
    let mut tx = tx_com_contexto(&pool, PESSOA_SO_SUB_AREA).await;
    let alcance = alcance_da_fazenda_na_transacao(&mut tx, PESSOA_SO_SUB_AREA, 10, 20)
        .await
        .unwrap();
    assert_eq!(
        alcance,
        AlcanceFazenda {
            visivel: true,
            inteira: false
        },
        "só sub-área: a fazenda aparece, mas não é inteira"
    );
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn pessoa_diferente_do_contexto_nao_ve_nem_e_inteira() {
    let pool = common::banco().await;
    preparar(&pool).await;
    // Contexto é da pessoa 30, que tem a fazenda inteira; pedir a pessoa 31 nessa sessão tem de dar falso nos dois.
    let mut tx = tx_com_contexto(&pool, 30).await;
    let alcance = alcance_da_fazenda_na_transacao(&mut tx, 31, 10, 20)
        .await
        .unwrap();
    assert_eq!(
        alcance,
        AlcanceFazenda {
            visivel: false,
            inteira: false
        },
        "a pessoa 31 não pode ser decidida na sessão da pessoa 30"
    );
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn empresa_alheia_nao_ve_nem_e_inteira() {
    let pool = common::banco().await;
    preparar(&pool).await;
    let mut tx = tx_com_contexto(&pool, 30).await;
    let alcance = alcance_da_fazenda_na_transacao(&mut tx, 30, 999, 20)
        .await
        .unwrap();
    assert_eq!(
        alcance,
        AlcanceFazenda {
            visivel: false,
            inteira: false
        },
        "pessoa 30 não tem concessão na empresa 999"
    );
    tx.rollback().await.unwrap();
}
