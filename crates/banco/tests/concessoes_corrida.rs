// Corrida e recusas de concessão (spec 021 Fase 4, T4.2; migração 0023 e `banco::concessoes`). Dados sintéticos
// (common::montar). Cobre: dois conceder iguais simultâneos gravam uma concessão só (trava de pessoa, escopo e cargo,
// FOR NO KEY UPDATE, como 0013); categoria arquivada é recusada sem gravar nada.
mod common;

use banco::concessoes::{ErroConcessao, NovaConcessao, conceder};
use common::{cargo_base, montar, nova_pessoa, segredo};
use sqlx::PgPool;

async fn pessoa_de(pool: &PgPool, empresa_id: i64) -> i64 {
    let id = nova_pessoa(pool, false, None).await;
    sqlx::query("UPDATE app.pessoa SET empresa_origem_id = $1 WHERE id = $2")
        .bind(empresa_id)
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    id
}

async fn contar_concessoes(pool: &PgPool, pessoa: i64, cargo: i64) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM app.concessao WHERE pessoa_id = $1 AND cargo_id = $2")
        .bind(pessoa)
        .bind(cargo)
        .fetch_one(pool)
        .await
        .unwrap()
}

fn nova<'a>(
    pessoa: i64,
    cargo: i64,
    empresa: i64,
    fazenda: Option<i64>,
    categorias: &'a [i64],
) -> NovaConcessao<'a> {
    NovaConcessao {
        pessoa,
        cargo_id: cargo,
        empresa_id: empresa,
        fazenda_id: fazenda,
        sub_area_id: None,
        inicio: None,
        fim: None,
        categorias,
    }
}

// Feliz: duas concessões iguais ao mesmo tempo gravam uma linha só; uma volta criada e a outra, a vigente.
#[tokio::test]
async fn dois_conceder_iguais_simultaneos_gravam_uma_concessao() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let pessoa = pessoa_de(&pool, e.id).await;
    let tec = cargo_base(&pool, e.id, "tecnico").await;
    let (a, b) = tokio::join!(
        conceder(
            &pool,
            e.admin,
            nova(pessoa, tec, e.id, Some(e.fazenda_a), &[]),
            &s
        ),
        conceder(
            &pool,
            e.admin,
            nova(pessoa, tec, e.id, Some(e.fazenda_a), &[]),
            &s
        ),
    );
    let a = a.expect("primeira concessão");
    let b = b.expect("segunda concessão");
    assert_eq!(
        a.concessao, b.concessao,
        "as duas apontam para a mesma concessão"
    );
    assert_eq!(
        [a.criada, b.criada].iter().filter(|c| **c).count(),
        1,
        "só uma criada"
    );
    assert_eq!(contar_concessoes(&pool, pessoa, tec).await, 1);
}

// Infeliz: categoria arquivada é recusada, e nada é gravado (sem concessão nem categoria vinculada).
#[tokio::test]
async fn categoria_arquivada_e_recusada_sem_gravar() {
    let (pool, e, _) = montar().await;
    let s = segredo(&pool).await;
    let pessoa = pessoa_de(&pool, e.id).await;
    let tec = cargo_base(&pool, e.id, "tecnico").await;
    let categoria: i64 = sqlx::query_scalar(
        "SELECT id FROM app.categoria_dado WHERE empresa_id = $1 ORDER BY id LIMIT 1",
    )
    .bind(e.id)
    .fetch_one(&pool)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE app.categoria_dado SET arquivada_em = now(), arquivada_por_id = $2, arquivamento = gen_random_uuid()
          WHERE id = $1",
    )
    .bind(categoria)
    .bind(e.admin)
        .execute(&pool)
        .await
        .unwrap();
    let r = conceder(
        &pool,
        e.admin,
        nova(pessoa, tec, e.id, Some(e.fazenda_a), &[categoria]),
        &s,
    )
    .await;
    assert!(
        matches!(r, Err(ErroConcessao::CategoriaArquivada)),
        "recusa: {r:?}"
    );
    assert_eq!(
        contar_concessoes(&pool, pessoa, tec).await,
        0,
        "nada gravado"
    );
}
