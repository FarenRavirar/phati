// Spec 020 T5.13 (R33): o erro do importador sai sem o DETAIL do Postgres (que traz o valor da linha, CPF ou
// e-mail). Violação real de restrição vira SQLSTATE, tabela e restrição. Dados sintéticos (banco descartável).
mod common;

use banco::{ErroBanco, resumo_seguro};

#[tokio::test]
async fn violacao_real_vira_sqlstate_tabela_e_restricao_sem_valor() {
    let pool = common::banco().await;
    // A pessoa 30 da fixture já tem cpf_busca gravado: outra linha com o mesmo cpf_busca viola a UNIQUE.
    let cpf_busca: String = sqlx::query_scalar("SELECT cpf_busca FROM app.pessoa WHERE id = 30")
        .fetch_one(&pool)
        .await
        .unwrap();
    // Id explícito e fora da faixa da sequência: a fixture grava ids fixos sem avançar a sequência, então o
    // INSERT sem id podia colidir na chave primária (pessoa_pkey) antes da restrição de cpf_busca.
    let erro = sqlx::query("INSERT INTO app.pessoa (id, cpf, cpf_busca, senha_hash) VALUES (900001, 'valor-sintetico-do-cpf', $1, 'hash')")
        .bind(&cpf_busca)
        .execute(&pool)
        .await
        .unwrap_err();
    let resumo = resumo_seguro(&ErroBanco::Sqlx(erro));
    assert!(resumo.contains("sqlstate=23505"), "resumo: {resumo}");
    assert!(resumo.contains("tabela=pessoa"), "resumo: {resumo}");
    assert!(
        resumo.contains("restricao=pessoa_cpf_busca_idx"),
        "resumo: {resumo}"
    );
    assert!(
        !resumo.contains("valor-sintetico-do-cpf"),
        "o valor da linha não pode sair: {resumo}"
    );
    assert!(
        !resumo.contains("DETAIL") && !resumo.contains("Key ("),
        "DETAIL do Postgres não pode sair: {resumo}"
    );
}

// Erro de migração que carrega erro do banco: o resumo sai como o de `Sqlx`, sem DETAIL (Debug do MigrateError o traria).
async fn violacao_de_cpf_busca(pool: &sqlx::PgPool, id: i64) -> sqlx::Error {
    let cpf_busca: String = sqlx::query_scalar("SELECT cpf_busca FROM app.pessoa WHERE id = 30")
        .fetch_one(pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO app.pessoa (id, cpf, cpf_busca, senha_hash) VALUES ($2, 'valor-sintetico-da-migracao', $1, 'hash')")
        .bind(&cpf_busca)
        .bind(id)
        .execute(pool)
        .await
        .unwrap_err()
}

#[tokio::test]
async fn erro_de_migracao_com_banco_sai_sem_detail() {
    let pool = common::banco().await;
    let erro = violacao_de_cpf_busca(&pool, 900002).await;
    let resumo = resumo_seguro(&ErroBanco::Migracao(sqlx::migrate::MigrateError::Execute(
        erro,
    )));
    assert!(resumo.contains("sqlstate=23505"), "resumo: {resumo}");
    assert!(resumo.contains("tabela=pessoa"), "resumo: {resumo}");
    assert!(
        !resumo.contains("valor-sintetico-da-migracao") && !resumo.contains("Key ("),
        "DETAIL da migração não pode sair: {resumo}"
    );
}

#[tokio::test]
async fn erro_de_migracao_em_arquivo_sai_sem_detail() {
    let pool = common::banco().await;
    let erro = violacao_de_cpf_busca(&pool, 900003).await;
    let resumo = resumo_seguro(&ErroBanco::Migracao(
        sqlx::migrate::MigrateError::ExecuteMigration(erro, 3),
    ));
    assert!(resumo.contains("sqlstate=23505"), "resumo: {resumo}");
    assert!(
        !resumo.contains("valor-sintetico-da-migracao") && !resumo.contains("Key ("),
        "DETAIL da migração não pode sair: {resumo}"
    );
}

#[test]
fn erro_sem_banco_sai_pelo_nome_da_variante() {
    // Feliz: erro de domínio sem valor de linha segue identificável pela variante (o teste de binário depende disso).
    let resumo = resumo_seguro(&ErroBanco::CpfOrigemInvalido);
    assert!(resumo.contains("CpfOrigemInvalido"), "resumo: {resumo}");
}

#[test]
fn erro_do_banco_sem_codigo_usa_o_display() {
    // Infeliz: erro de conexão do sqlx (sem linha de banco) sai pelo Display, sem sqlstate inventado.
    let resumo = resumo_seguro(&ErroBanco::Sqlx(sqlx::Error::RowNotFound));
    assert!(!resumo.contains("sqlstate="), "resumo: {resumo}");
    assert!(resumo.contains("no rows"), "resumo: {resumo}");
}

#[test]
fn acao_desconhecida_de_auditoria_nao_imprime_o_valor_bruto() {
    // Infeliz: a ação vem da origem (dado); o resumo sai com o nome da variante, sem o valor.
    let erro = ErroBanco::Auditoria(dominio::auditoria::ErroAuditoria::AcaoDesconhecida(
        "valor-sintetico-da-acao".to_owned(),
    ));
    let resumo = resumo_seguro(&erro);
    assert_eq!(resumo, "Auditoria(AcaoDesconhecida)");
    assert!(
        !resumo.contains("valor-sintetico-da-acao"),
        "resumo: {resumo}"
    );
}
