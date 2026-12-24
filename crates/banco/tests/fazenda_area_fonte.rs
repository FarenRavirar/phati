//! Fonte da área da fazenda (spec 020 Fase 6, migração 0009): a constraint `fazenda_area_fonte_nao_vazia` recusa fonte só
//! com espaço e aceita fonte preenchida ou nula ("Sem informação" não é fonte vazia). Caminho infeliz: `''` e `'   '`.
mod common;

async fn preparar() -> sqlx::PgPool {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    pool
}

#[tokio::test]
async fn fonte_so_com_espaco_ou_vazia_e_recusada_pela_constraint() {
    let pool = preparar().await;
    for fonte in ["", "   "] {
        let erro = sqlx::query("UPDATE app.fazenda SET area_fonte = $1 WHERE id = 20")
            .bind(fonte)
            .execute(&pool)
            .await
            .expect_err("fonte vazia não é fonte");
        let banco = erro.as_database_error().expect("erro vem do banco");
        assert_eq!(banco.code().as_deref(), Some("23514"), "{banco}");
        assert_eq!(
            banco.constraint(),
            Some("fazenda_area_fonte_nao_vazia"),
            "{banco}"
        );
    }
}

#[tokio::test]
async fn fonte_preenchida_e_fonte_nula_sao_aceitas() {
    let pool = preparar().await;
    sqlx::query("UPDATE app.fazenda SET area_fonte = 'Levantamento sintetico' WHERE id = 20")
        .execute(&pool)
        .await
        .expect("fonte preenchida deve ser aceita");
    sqlx::query("UPDATE app.fazenda SET area_fonte = NULL WHERE id = 20")
        .execute(&pool)
        .await
        .expect("fonte nula deve ser aceita");
}
