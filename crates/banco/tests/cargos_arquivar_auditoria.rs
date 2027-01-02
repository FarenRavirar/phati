// Atomicidade do arquivamento de categoria (spec 021 Fase 4, T4.1): falha na auditoria desfaz o arquivamento na
// mesma transação. Banco próprio: CREATE/DROP TRIGGER toma trava exclusiva em `app.evento_auditoria`.
mod common;

use banco::cargos::{
    ErroEscrita, Resposta, arquivar_categoria, criar_categoria, listar_categorias,
};
use common::{empresa, segredo};
use sqlx::{AssertSqlSafe, PgPool};

async fn categoria(pool: &PgPool, quem: i64, empresa: i64, nome: &str) -> i64 {
    let s = segredo(pool).await;
    criar_categoria(pool, quem, empresa, nome, &s)
        .await
        .expect("administrador cria categoria")
}

async fn arquivada(pool: &PgPool, quem: i64, empresa: i64, id: i64) -> bool {
    let s = segredo(pool).await;
    let Resposta::Lista(lista) = listar_categorias(pool, quem, empresa, &s).await.unwrap() else {
        panic!("administrador lista categorias");
    };
    lista
        .iter()
        .find(|c| c.id == id)
        .expect("categoria na lista")
        .arquivada
}

#[tokio::test]
async fn falha_da_auditoria_desfaz_o_arquivamento() {
    let (pool, base, banco_nome) = common::banco_isolado("cargos_auditoria").await;
    let e = empresa(&pool).await;
    let s = segredo(&pool).await;
    let _ativa = categoria(&pool, e.admin, e.id, "Ativa de teste E").await;
    let alvo = categoria(&pool, e.admin, e.id, "Alvo de teste E").await;
    let n = common::nanos();
    sqlx::raw_sql(AssertSqlSafe(format!(
        "CREATE FUNCTION app.teste_falha_auditoria_arquivar_{n}() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
           IF NEW.acao = 'categoria_dado_arquivada' AND NEW.detalhe->>'categoria_dado_id' = '{alvo}' THEN RAISE EXCEPTION 'falha de teste'; END IF;
           RETURN NEW;
         END $$;
         CREATE TRIGGER teste_falha_auditoria_arquivar_{n} BEFORE INSERT ON app.evento_auditoria
           FOR EACH ROW EXECUTE FUNCTION app.teste_falha_auditoria_arquivar_{n}();"
    )))
    .execute(&pool)
    .await
    .unwrap();
    let r = arquivar_categoria(&pool, e.admin, e.id, alvo, &s).await;
    sqlx::raw_sql(AssertSqlSafe(format!(
        "DROP TRIGGER teste_falha_auditoria_arquivar_{n} ON app.evento_auditoria; DROP FUNCTION app.teste_falha_auditoria_arquivar_{n}();"
    )))
    .execute(&pool)
    .await
    .unwrap();
    assert!(matches!(r, Err(ErroEscrita::Banco(_))), "{r:?}");
    assert!(!arquivada(&pool, e.admin, e.id, alvo).await);
    pool.close().await;
    common::limpar_banco(&base, &banco_nome).await;
}
