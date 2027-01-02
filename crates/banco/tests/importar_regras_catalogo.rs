// Spec 023/024: regras de catálogo sem CHECK/índice único novo nas migrações aditivas (spec 009 R4/R5) são aplicadas
// na escrita do importador. Caminhos negativos: geometria/obrigatoriedade fora da lista, nome de estudo repetido e
// número de versão repetido na mesma camada recusam sem gravar. Dados sintéticos; bancos descartáveis.
mod common;

use banco::{ErroBanco, importar};
use sqlx::PgPool;

async fn importar_par(par: &common::ParImportacao) -> Result<banco::Relatorio, ErroBanco> {
    importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::segredo_teste(),
    )
    .await
}

async fn contar(pool: &PgPool, tabela: &'static str) -> i64 {
    sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
        "SELECT count(*) FROM app.{tabela}"
    )))
    .fetch_one(pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn camada_esperada_com_geometria_ou_obrigatoriedade_invalida_recusa_sem_gravar() {
    let par = common::par_importacao("regras_camada").await;
    for (valor_sql, campo) in [
        ("geometrias = ARRAY['xyz']::text[]", "geometrias"),
        ("geometrias = ARRAY[]::text[]", "geometrias"),
        ("obrigatoriedade = 'talvez'", "obrigatoriedade"),
    ] {
        sqlx::query(
            "UPDATE catalogo_camada_esperada
                SET geometrias = ARRAY['poligono']::text[], obrigatoriedade = 'obrigatoria'
              WHERE id = 1",
        )
        .execute(&par.origem)
        .await
        .unwrap();
        sqlx::query(sqlx::AssertSqlSafe(format!(
            "UPDATE catalogo_camada_esperada SET {valor_sql} WHERE id = 1"
        )))
        .execute(&par.origem)
        .await
        .unwrap();
        let erro = importar_par(&par)
            .await
            .expect_err("camada esperada inválida precisa recusar a importação");
        assert!(
            matches!(
                &erro,
                ErroBanco::ValorOrigemInvalido { tabela, campo: achado }
                    if tabela == "catalogo_camada_esperada" && achado == campo
            ),
            "valor inválido ({valor_sql}) deveria recusar com campo {campo}: {erro:?}"
        );
        assert_eq!(
            contar(&par.destino, "tema").await,
            0,
            "nada pode ficar gravado quando a camada esperada é recusada"
        );
    }
    par.limpar().await;
}

#[tokio::test]
async fn estudo_com_nome_repetido_na_fazenda_ou_vazio_recusa_sem_gravar() {
    let par = common::par_importacao("regras_estudo").await;
    sqlx::query(
        "INSERT INTO catalogo_estudo
             (id, publico_id, nome, empresa_id, fazenda_id, tema_id, arquivada_em, arquivada_por_id, arquivamento)
         VALUES (2, '0b1c2d3e-0000-4000-8000-000000000009', 'ESTUDO SINTETICO', 1, 1, 1, NULL, NULL, NULL)",
    )
    .execute(&par.origem)
    .await
    .unwrap();
    let erro = importar_par(&par)
        .await
        .expect_err("nome repetido sem caixa entre ativos da mesma fazenda precisa recusar");
    assert!(
        matches!(
            &erro,
            ErroBanco::ValorOrigemInvalido { tabela, campo }
                if tabela == "catalogo_estudo" && campo == "nome"
        ),
        "erro inesperado para nome repetido: {erro:?}"
    );
    assert_eq!(
        contar(&par.destino, "estudo").await,
        0,
        "nada pode ficar gravado quando o estudo é recusado"
    );

    // Nome vazio também é recusado pela regra de domínio, não só pelo CHECK do banco.
    sqlx::query("DELETE FROM catalogo_estudo WHERE id = 2")
        .execute(&par.origem)
        .await
        .unwrap();
    sqlx::query("UPDATE catalogo_estudo SET nome = '   ' WHERE id = 1")
        .execute(&par.origem)
        .await
        .unwrap();
    let erro = importar_par(&par)
        .await
        .expect_err("nome vazio de estudo precisa recusar");
    assert!(
        matches!(
            &erro,
            ErroBanco::ValorOrigemInvalido { tabela, campo }
                if tabela == "catalogo_estudo" && campo == "nome"
        ),
        "erro inesperado para nome vazio: {erro:?}"
    );
    par.limpar().await;
}

#[tokio::test]
async fn versao_com_numero_repetido_na_camada_recusa_o_commit_da_importacao() {
    let par = common::par_importacao("regras_versao").await;
    importar_par(&par)
        .await
        .expect("importação inicial do fixture sintético");
    let empresa: i64 = sqlx::query_scalar(
        "SELECT destino_id FROM app.importacao_origem WHERE fonte_tabela = 'empresa' AND fonte_id = '1'",
    )
    .fetch_one(&par.destino)
    .await
    .unwrap();
    let fazenda: i64 = sqlx::query_scalar(
        "SELECT destino_id FROM app.importacao_origem WHERE fonte_tabela = 'fazenda' AND fonte_id = '1'",
    )
    .fetch_one(&par.destino)
    .await
    .unwrap();
    let camada: i64 = sqlx::query_scalar(
        "INSERT INTO app.camada (empresa_id, fazenda_id, nome) VALUES ($1, $2, 'Camada Sintetica Versao') RETURNING id",
    )
    .bind(empresa)
    .bind(fazenda)
    .fetch_one(&par.destino)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app.versao_camada (empresa_id, fazenda_id, camada_id, vigente, numero)
         VALUES ($1, $2, $3, false, 1), ($1, $2, $3, false, 1)",
    )
    .bind(empresa)
    .bind(fazenda)
    .bind(camada)
    .execute(&par.destino)
    .await
    .unwrap();

    let erro = importar_par(&par)
        .await
        .expect_err("número repetido na mesma camada precisa recusar a transação de escrita");
    assert!(
        matches!(
            &erro,
            ErroBanco::ValorOrigemInvalido { tabela, campo }
                if tabela == "versao_camada" && campo == "numero"
        ),
        "erro inesperado para número repetido: {erro:?}"
    );
    par.limpar().await;
}
