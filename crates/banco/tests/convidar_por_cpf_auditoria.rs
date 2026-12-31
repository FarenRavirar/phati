// Falha no meio da auditoria do convite por CPF (spec 021 Fase 2): a linha que falha desfaz o convite inteiro, na
// mesma transação. Banco próprio: CREATE/DROP TRIGGER toma trava exclusiva em `app.evento_auditoria`.
mod common;

use banco::convite::ErroConvidar;
use common::{
    cargo_base, convidador, convidar, convites_de, cpf, empresa, esc_fazenda, nanos, nova_pessoa,
};
use sqlx::AssertSqlSafe;

#[tokio::test]
async fn falha_da_auditoria_desfaz_o_convite() {
    let (pool, base, banco_nome) = common::banco_isolado("convite_auditoria").await;
    let e = empresa(&pool).await;
    let cur = convidador(&pool, &e, "curador").await;
    let tec = cargo_base(&pool, e.id, "tecnico").await;
    let pessoa = nova_pessoa(&pool, false, Some(&cpf(27))).await;
    let n = nanos();
    sqlx::raw_sql(AssertSqlSafe(format!(
        "CREATE FUNCTION app.teste_falha_auditoria_convite_{n}() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
           IF NEW.pessoa_id = {cur} AND NEW.acao = 'convite_criado' THEN RAISE EXCEPTION 'falha de teste'; END IF;
           RETURN NEW;
         END $$;
         CREATE TRIGGER teste_falha_auditoria_convite_{n} BEFORE INSERT ON app.evento_auditoria
           FOR EACH ROW EXECUTE FUNCTION app.teste_falha_auditoria_convite_{n}();"
    )))
    .execute(&pool)
    .await
    .unwrap();
    let r = convidar(&pool, cur, &esc_fazenda(tec, &e), &cpf(27)).await;
    sqlx::raw_sql(AssertSqlSafe(format!(
        "DROP TRIGGER teste_falha_auditoria_convite_{n} ON app.evento_auditoria; DROP FUNCTION app.teste_falha_auditoria_convite_{n}();"
    )))
    .execute(&pool)
    .await
    .unwrap();
    assert!(matches!(r, Err(ErroConvidar::Banco(_))), "{r:?}");
    assert_eq!(convites_de(&pool, pessoa).await, 0);
    pool.close().await;
    common::limpar_banco(&base, &banco_nome).await;
}
