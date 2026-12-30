mod common;

// Sessão do papel app de outra empresa não lê tabela sensível: auditoria e vínculos brutos só saem pelas funções
// SECURITY DEFINER, nunca por SELECT direto. Pessoa é exceção: o login ocorre antes do escopo.
async fn app_de_outra_empresa_nao_le(sql: &'static str) {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    let segredo = common::segredo(&pool).await;
    let mut tx = banco::transacao_com_contexto(&pool, 30, "", "999", "999", "20", &segredo)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let lida: Result<i64, sqlx::Error> = sqlx::query_scalar(sql).fetch_one(&mut *tx).await;
    assert!(
        lida.is_err(),
        "papel app de outra empresa leu tabela sensível: {lida:?}"
    );
}

#[tokio::test]
async fn app_le_pessoa_para_login_antes_do_escopo() {
    let pool = common::banco().await;
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let total: i64 = sqlx::query_scalar("SELECT count(*) FROM app.pessoa")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert!(total >= 1);
}

#[tokio::test]
async fn app_de_outra_empresa_nao_le_evento_auditoria() {
    app_de_outra_empresa_nao_le("SELECT count(*) FROM app.evento_auditoria").await;
}

#[tokio::test]
async fn app_de_outra_empresa_nao_le_cargo_permissao() {
    app_de_outra_empresa_nao_le("SELECT count(*) FROM app.cargo_permissao").await;
}

#[tokio::test]
async fn app_de_outra_empresa_nao_le_concessao_categoria() {
    app_de_outra_empresa_nao_le("SELECT count(*) FROM app.concessao_categoria").await;
}

// Nenhuma sequência do schema app é usável pelo papel app, exceto as das tabelas em que ele insere: pedido de redefinição
// (0009, spec 020 T6.1), fazenda e sub-área (0025) e cartório, matrícula, versão e vigência (0026).
// CASE: has_sequence_privilege só para relkind 'S' (medido: a ordem do WHERE não garante, e tipo não é sequência).
#[tokio::test]
async fn app_nao_tem_uso_de_sequencias() {
    let pool = common::banco().await;
    let sequencias: i64 = sqlx::query_scalar("SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'app' AND c.relkind = 'S'")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(sequencias > 0, "controle: o schema app tem sequências");
    let com_uso: i64 = sqlx::query_scalar("SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'app' AND c.relkind = 'S' AND c.relname NOT IN ('pedido_redefinicao_id_seq', 'fazenda_id_seq', 'sub_area_id_seq', 'cartorio_id_seq', 'matricula_id_seq', 'matricula_versao_id_seq', 'matricula_vigencia_id_seq') AND CASE WHEN c.relkind = 'S' THEN has_sequence_privilege('app', c.oid, 'USAGE') END")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(
        com_uso, 0,
        "papel app tem USAGE em sequência do schema app, fora das exceções de inserção"
    );
}
