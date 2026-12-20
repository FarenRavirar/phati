// Spec 020 T5.13/T5.15 (R33 c): a segunda execução não duplica nada e mantém as contagens; uma falha no meio
// da transação desfaz a escrita inteira (nenhuma linha parcial no destino).
mod common;

use banco::{ErroBanco, importar};

async fn contagens(pool: &sqlx::PgPool) -> Vec<i64> {
    let tabelas = [
        "pessoa",
        "empresa",
        "fazenda",
        "sub_area",
        "cargo",
        "concessao",
        "tema",
        "estudo",
        "documento",
        "evento_auditoria",
        "importacao_origem",
    ];
    let mut total = Vec::new();
    for tabela in tabelas {
        let n: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "SELECT count(*) FROM app.{tabela}"
        )))
        .fetch_one(pool)
        .await
        .unwrap();
        total.push(n);
    }
    total
}

#[tokio::test]
async fn segunda_execucao_nao_duplica_e_mantem_contagens() {
    let par = common::par_importacao("idempotente").await;
    let chave = par.chave_origem();
    let primeira = importar(
        &par.origem,
        &par.destino,
        &chave,
        &common::chave_teste(),
        &common::SEGREDO_RLS_TESTE,
    )
    .await
    .expect("primeira execução");
    let antes = contagens(&par.destino).await;
    let segunda = importar(
        &par.origem,
        &par.destino,
        &chave,
        &common::chave_teste(),
        &common::SEGREDO_RLS_TESTE,
    )
    .await
    .expect("segunda execução");
    assert_eq!(
        contagens(&par.destino).await,
        antes,
        "a segunda execução não grava linha nova"
    );
    for contagem in &segunda.tabelas {
        assert_eq!(
            contagem.importadas, 0,
            "{} não reimporta",
            contagem.origem_tabela
        );
        assert_eq!(
            contagem.ja_importadas, contagem.origem,
            "{} todas já importadas",
            contagem.origem_tabela
        );
    }
    for (a, b) in primeira.tabelas.iter().zip(segunda.tabelas.iter()) {
        assert_eq!(
            a.destino, b.destino,
            "destino de {} igual nas duas execuções",
            a.origem_tabela
        );
    }
    par.limpar().await;
}

#[tokio::test]
async fn falha_no_meio_desfaz_a_transacao_inteira() {
    let par = common::par_importacao("falha_meio").await;
    // Ação de auditoria fora da lista fechada: a última tabela recusa depois de todas as outras terem sido gravadas.
    sqlx::query("UPDATE evento_auditoria SET acao = 'acao_inexistente' WHERE id = 5")
        .execute(&par.origem)
        .await
        .unwrap();
    let erro = importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::SEGREDO_RLS_TESTE,
    )
    .await
    .unwrap_err();
    assert!(matches!(erro, ErroBanco::Auditoria(_)), "erro: {erro}");
    let total = contagens(&par.destino).await;
    assert!(
        total.iter().all(|n| *n == 0),
        "nenhuma linha parcial no destino: {total:?}"
    );
    par.limpar().await;
}

// Corrida (T5.14, mutação do ON CONFLICT de importacao_origem): uma gravação concorrente registra a mesma origem
// depois de a importação ler o mapa e antes da sua própria inserção. Simulada por gatilho de teste no destino
// (só para esta linha). O ON CONFLICT transforma a colisão em ImportacaoConflito; sem ele, a colisão vira erro de
// banco. Nos dois casos a transação inteira desfaz: nenhuma linha no destino.
#[tokio::test]
async fn origem_registrada_por_outra_gravacao_aborta_com_conflito_sem_gravar() {
    let par = common::par_importacao("corrida_origem").await;
    sqlx::raw_sql(
        "CREATE FUNCTION app.simula_corrida_origem() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN
             INSERT INTO app.importacao_origem (fonte_tabela, fonte_id, destino_tabela, destino_id)
             VALUES ('pessoa', '1', 'pessoa', NEW.id) ON CONFLICT DO NOTHING;
             RETURN NULL;
         END $$;
         CREATE TRIGGER simula_corrida_origem AFTER INSERT ON app.pessoa
             FOR EACH ROW EXECUTE FUNCTION app.simula_corrida_origem();",
    )
    .execute(&par.destino)
    .await
    .unwrap();
    let erro = importar(
        &par.origem,
        &par.destino,
        &par.chave_origem(),
        &common::chave_teste(),
        &common::SEGREDO_RLS_TESTE,
    )
    .await
    .unwrap_err();
    assert!(
        matches!(erro, ErroBanco::ImportacaoConflito),
        "colisão de origem deve ser ImportacaoConflito, veio: {erro}"
    );
    let total = contagens(&par.destino).await;
    assert!(
        total.iter().all(|n| *n == 0),
        "conflito não deixa linha parcial no destino: {total:?}"
    );
    par.limpar().await;
}
