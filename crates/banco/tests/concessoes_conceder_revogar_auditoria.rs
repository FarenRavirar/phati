// Falha na auditoria desfaz concessão e revogação (spec 021 Fase 4, T4.2 e T4.3). Banco próprio para os testes com
// gatilho: CREATE/DROP TRIGGER toma trava exclusiva em `app.evento_auditoria`.
mod common;

use banco::concessoes::{ErroConcessao, NovaConcessao, conceder, revogar};
use common::{Empresa, cargo_base, conceder as conceder_fixture, empresa, nova_pessoa, segredo};
use sqlx::{AssertSqlSafe, PgPool};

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

async fn contar_concessoes(pool: &PgPool, pessoa: i64, cargo: i64) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM app.concessao WHERE pessoa_id = $1 AND cargo_id = $2")
        .bind(pessoa)
        .bind(cargo)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn concessao_de(pool: &PgPool, pessoa: i64, cargo: i64) -> i64 {
    sqlx::query_scalar("SELECT id FROM app.concessao WHERE pessoa_id = $1 AND cargo_id = $2 ORDER BY id DESC LIMIT 1")
        .bind(pessoa)
        .bind(cargo)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn estado_revogacao(pool: &PgPool, concessao: i64) -> (bool, Option<i64>) {
    sqlx::query_as(
        "SELECT revogada_em IS NOT NULL, revogada_por_id FROM app.concessao WHERE id = $1",
    )
    .bind(concessao)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn montar_para_gatilho() -> (PgPool, Empresa, i64, String, String) {
    let (pool, base, nome) = common::banco_isolado("concessoes_gatilho").await;
    let e = empresa(&pool).await;
    let tec = cargo_base(&pool, e.id, "tecnico").await;
    (pool, e, tec, base, nome)
}

async fn falhar_auditoria(pool: &PgPool, acao: &str, pessoa: i64) -> String {
    let nome = format!("teste_falha_concessao_{}", common::nanos());
    sqlx::raw_sql(AssertSqlSafe(format!(
        "CREATE FUNCTION app.{nome}() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
           IF NEW.acao = '{acao}' AND NEW.detalhe->>'pessoa_id' = '{pessoa}' THEN RAISE EXCEPTION 'falha de teste'; END IF;
           RETURN NEW;
         END $$;
         CREATE TRIGGER {nome} BEFORE INSERT ON app.evento_auditoria
           FOR EACH ROW EXECUTE FUNCTION app.{nome}();"
    )))
    .execute(pool)
    .await
    .unwrap();
    nome
}

async fn soltar_falha(pool: &PgPool, nome: &str) {
    sqlx::raw_sql(AssertSqlSafe(format!(
        "DROP TRIGGER {nome} ON app.evento_auditoria; DROP FUNCTION app.{nome}();"
    )))
    .execute(pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn falha_da_auditoria_desfaz_a_concessao() {
    let (pool, e, tec, base, banco_nome) = montar_para_gatilho().await;
    let s = segredo(&pool).await;
    let pessoa = pessoa_de(&pool, e.id).await;
    let nome = falhar_auditoria(&pool, "concessao_criada", pessoa).await;
    let r = conceder(
        &pool,
        e.admin,
        nova(pessoa, tec, e.id, Some(e.fazenda_a), &[]),
        &s,
    )
    .await;
    soltar_falha(&pool, &nome).await;
    assert!(matches!(r, Err(ErroConcessao::Banco(_))), "{r:?}");
    assert_eq!(contar_concessoes(&pool, pessoa, tec).await, 0);
    pool.close().await;
    common::limpar_banco(&base, &banco_nome).await;
}

#[tokio::test]
async fn falha_da_auditoria_desfaz_a_revogacao() {
    let (pool, e, tec, base, banco_nome) = montar_para_gatilho().await;
    let s = segredo(&pool).await;
    let pessoa = pessoa_de(&pool, e.id).await;
    conceder_fixture(&pool, pessoa, tec, e.id, Some(e.fazenda_a), &[]).await;
    let concessao = concessao_de(&pool, pessoa, tec).await;
    let nome = falhar_auditoria(&pool, "concessao_revogada", pessoa).await;
    let r = revogar(&pool, e.admin, concessao, Some("motivo"), &s).await;
    soltar_falha(&pool, &nome).await;
    assert!(matches!(r, Err(ErroConcessao::Banco(_))), "{r:?}");
    assert_eq!(estado_revogacao(&pool, concessao).await, (false, None));
    pool.close().await;
    common::limpar_banco(&base, &banco_nome).await;
}
