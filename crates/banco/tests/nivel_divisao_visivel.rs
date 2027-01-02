//! Nome dos níveis da divisão (migração 0009, `nivel_divisao_visivel_por_sub_area`; Django `nome_do_nivel`, sem filtro de
//! alcance): quem vê uma sub-área da empresa lê os nomes dela, inclusive o do nível pai que não alcança. Quem não vê nada
//! da empresa, ou vê só outra empresa, não lê. Ids próprios (faixa 2311–2316, fora dos ids fixos de fk_composta e common): empresa 2311, pessoas 2312 e 2313, sub-áreas 2314/2315, concessão 2316.
mod common;

use banco::{EscopoPessoa, escopo_da_pessoa, transacao_com_contexto};
use sqlx::PgPool;

async fn preparar(pool: &PgPool) {
    common::inserir_catalogo(pool).await;
    sqlx::query("INSERT INTO app.empresa (id, nome) VALUES (2311, 'Empresa Niveis Sintetica') ON CONFLICT DO NOTHING")
        .execute(pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO app.nivel_divisao (empresa_id, nivel, nome) VALUES
            (10, 1, 'Gleba Sintetica'), (10, 2, 'Talhao Sintetico'), (2311, 1, 'Gleba Outra')
         ON CONFLICT (empresa_id, nivel) DO UPDATE SET nome = EXCLUDED.nome",
    )
    .execute(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app.sub_area (id, empresa_id, fazenda_id, pai_id, nome, nivel) VALUES
            (2314, 10, 20, NULL, 'Raiz niveis', 1), (2315, 10, 20, 2314, 'Filha niveis', 2)
         ON CONFLICT DO NOTHING",
    )
    .execute(pool)
    .await
    .unwrap();
    for pessoa in [2312, 2313] {
        sqlx::query(
            "INSERT INTO app.pessoa (id, cpf, senha_hash) VALUES ($1, $2, 'hash') ON CONFLICT DO NOTHING",
        )
        .bind(pessoa)
        .bind(format!("removido:{pessoa}"))
        .execute(pool)
        .await
        .unwrap();
    }
    // Pessoa 2312: concessão só na filha (nível 2). O pai (nível 1) não é alcançado.
    sqlx::query(
        "INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id)
         VALUES (2316, 2312, 10, 20, 2315, 40) ON CONFLICT DO NOTHING",
    )
    .execute(pool)
    .await
    .unwrap();
}

/// Nomes dos níveis da empresa que a pessoa lê pelo papel `app`, com o contexto de escopo de produção.
async fn nomes_lidos(pool: &PgPool, pessoa: i64, empresa: i64) -> Vec<String> {
    let segredo = common::segredo(pool).await;
    let EscopoPessoa {
        plataforma,
        empresas,
        empresas_de_fazendas,
        fazendas,
    } = escopo_da_pessoa(pool, pessoa, &segredo).await.unwrap();
    let mut tx = transacao_com_contexto(
        pool,
        pessoa,
        &plataforma,
        &empresas,
        &empresas_de_fazendas,
        &fazendas,
        &segredo,
    )
    .await
    .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let nomes: Vec<String> = sqlx::query_scalar(
        "SELECT nome FROM app.nivel_divisao WHERE empresa_id = $1 ORDER BY nivel",
    )
    .bind(empresa)
    .fetch_all(&mut *tx)
    .await
    .unwrap();
    tx.rollback().await.unwrap();
    nomes
}

#[tokio::test]
async fn quem_ve_sub_area_le_os_nomes_dos_niveis_inclusive_o_do_pai() {
    let pool = common::banco().await;
    preparar(&pool).await;
    // Nível 1 (pai) não alcançado, nível 2 alcançado: os dois nomes saem, como no Django.
    assert_eq!(
        nomes_lidos(&pool, 2312, 10).await,
        vec!["Gleba Sintetica".to_owned(), "Talhao Sintetico".to_owned()]
    );
}

#[tokio::test]
async fn pessoa_sem_sub_area_na_empresa_nao_le_os_nomes() {
    let pool = common::banco().await;
    preparar(&pool).await;
    // Negativo: sem nenhuma concessão, a RLS de nível não abre nada.
    assert!(nomes_lidos(&pool, 2313, 10).await.is_empty());
}

#[tokio::test]
async fn sub_area_de_uma_empresa_nao_le_os_nomes_de_outra() {
    let pool = common::banco().await;
    preparar(&pool).await;
    // Negativo: pessoa 2312 vê sub-áreas só da empresa 10; os níveis da empresa 2311 ficam fora.
    assert!(nomes_lidos(&pool, 2312, 2311).await.is_empty());
}
