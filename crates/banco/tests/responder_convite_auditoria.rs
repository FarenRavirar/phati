// Falha na auditoria no meio do aceite desfaz o aceite inteiro. Banco próprio: o trigger é DDL e não toca o banco
// compartilhado. A falha vem só de `convite_aceito`.
mod common;

use banco::convite::{ErroResposta as E, aceitar};
use common::{Empresa, cargo_base, contar, empresa, esc, exec, pessoa_com_convite, segredo, um};
use sqlx::PgPool;

async fn pessoa_convidada(
    pool: &PgPool,
    quem: i64,
    e: &Empresa,
    cargo: i64,
    n: u128,
) -> (i64, i64) {
    pessoa_com_convite(pool, quem, esc(cargo, e, &[]), n).await
}

async fn concessoes_da_pessoa(pool: &PgPool, pessoa: i64) -> i64 {
    contar(
        pool,
        "SELECT count(*) FROM app.concessao WHERE pessoa_id = $1",
        pessoa,
    )
    .await
}

async fn situacao_do_convite(pool: &PgPool, convite: i64) -> (bool, bool) {
    let sql = format!(
        "SELECT aceito_em IS NOT NULL, recusado_em IS NOT NULL FROM app.convite WHERE id = {convite}"
    );
    um(pool, sql).await
}

async fn tentar_aceite(
    pool: &PgPool,
    pessoa: i64,
    convite: i64,
) -> Result<banco::convite::ResultadoAceite, E> {
    aceitar(pool, pessoa, convite, &segredo(pool).await).await
}

#[tokio::test]
async fn falha_da_auditoria_desfaz_o_aceite() {
    let (pool, base, nome) = common::banco_isolado("resp_auditoria").await;
    let e = empresa(&pool).await;
    let tec = cargo_base(&pool, e.id, "tecnico").await;
    let (p, c) = pessoa_convidada(&pool, e.admin, &e, tec, 432).await;
    let trigger = "CREATE FUNCTION app.falha_auditoria_do_aceite() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN IF NEW.acao = 'convite_aceito' THEN RAISE EXCEPTION 'falha de teste'; END IF; RETURN NEW; END $$;
         CREATE TRIGGER falha_auditoria_do_aceite BEFORE INSERT ON app.evento_auditoria
           FOR EACH ROW EXECUTE FUNCTION app.falha_auditoria_do_aceite();";
    exec(&pool, trigger.into()).await;
    let r = tentar_aceite(&pool, p, c).await;
    assert!(matches!(r, Err(E::Banco(_))), "{r:?}");
    assert_eq!(
        situacao_do_convite(&pool, c).await,
        (false, false),
        "convite segue aberto"
    );
    assert_eq!(
        concessoes_da_pessoa(&pool, p).await,
        0,
        "nenhuma concessão sem auditoria"
    );
    pool.close().await;
    common::limpar_banco(&base, &nome).await;
}
