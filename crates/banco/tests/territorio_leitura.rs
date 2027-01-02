//! Seed sintético do território (T1.7): o seed tem de cobrir sub-áreas de nível 1 a 3 e os nomes dos níveis.
//! A leitura de `area_da_fazenda` (spec 022 R7, T1.3) saiu daqui: o contrato da 025 não existe na árvore e o
//! cabeçalho que a chamaria é a T6.2, ainda não feita. Volta com o cabeçalho, com testes de ausência e de acesso negado.
mod common;

use sqlx::PgPool;

const FAZENDA_SEED: i64 = 9911;

#[tokio::test]
async fn seed_sintetico_cobre_niveis_1_a_3_e_os_nomes_dos_niveis() {
    let pool: PgPool = common::banco().await;
    common::semear_territorio_sintetico(&pool).await;
    let niveis: Vec<i32> =
        sqlx::query_scalar("SELECT nivel FROM app.sub_area WHERE fazenda_id=$1 ORDER BY nivel")
            .bind(FAZENDA_SEED)
            .fetch_all(&pool)
            .await
            .unwrap();
    assert_eq!(niveis, vec![1, 2, 3]);
    let nomes: i64 =
        sqlx::query_scalar("SELECT count(*) FROM app.nivel_divisao WHERE empresa_id=9901")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(nomes, 3, "um nome por nível de 1 a 3");
}
