mod common;

// Controle positivo primeiro (assinaturas válidas dão acesso); depois cada adulteração isolada nega.
#[tokio::test]
async fn contexto_forjado_ou_escopo_alterado_da_zero() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    let segredo = common::segredo(&pool).await;
    let mut tx = pool.begin().await.unwrap();
    common::contexto_bruto(&mut tx, &segredo, 30, "", "10", "10", "20").await;
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let controle: i64 = sqlx::query_scalar("SELECT count(*) FROM app.fazenda")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(
        controle, 1,
        "controle positivo: assinaturas válidas deveriam ver a fazenda 20"
    );
    // Só a assinatura de escopo é adulterada; a de pessoa continua válida.
    sqlx::query("SELECT set_config('app.assinatura','forjada',true)")
        .execute(&mut *tx)
        .await
        .unwrap();
    let forjada: i64 = sqlx::query_scalar("SELECT count(*) FROM app.fazenda")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(
        forjada, 0,
        "assinatura de escopo forjada não pode dar acesso"
    );
    // Escopo alterado com a assinatura antiga: a lista de fazendas mudou, a assinatura não acompanhou.
    let txid: i64 = sqlx::query_scalar("SELECT txid_current()::bigint")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    let assinatura = banco::assinatura(&segredo, txid, "", "10", "10", "20");
    sqlx::query(
        "SELECT set_config('app.assinatura',$1,true), set_config('app.fazendas','999',true)",
    )
    .bind(assinatura)
    .execute(&mut *tx)
    .await
    .unwrap();
    let escopo_alterado: i64 = sqlx::query_scalar("SELECT count(*) FROM app.fazenda")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(
        escopo_alterado, 0,
        "lista de fazendas alterada com assinatura antiga não pode dar acesso"
    );
}

// Assinaturas de outra transação (já desfeita) não valem: cada uma é testada com a outra válida.
#[tokio::test]
async fn assinatura_de_outra_transacao_da_zero() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    let segredo = common::segredo(&pool).await;
    let mut primeira = pool.begin().await.unwrap();
    let txid_antigo: i64 = sqlx::query_scalar("SELECT txid_current()::bigint")
        .fetch_one(&mut *primeira)
        .await
        .unwrap();
    let escopo_antigo = banco::assinatura(&segredo, txid_antigo, "", "10", "10", "20");
    let pessoa_antiga = banco::assinatura_pessoa(&segredo, txid_antigo, 30);
    primeira.rollback().await.unwrap();

    let mut segunda = pool.begin().await.unwrap();
    common::contexto_bruto(&mut segunda, &segredo, 30, "", "10", "10", "20").await;
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *segunda)
        .await
        .unwrap();
    let controle: i64 = sqlx::query_scalar("SELECT count(*) FROM app.fazenda")
        .fetch_one(&mut *segunda)
        .await
        .unwrap();
    assert_eq!(
        controle, 1,
        "controle positivo: as duas assinaturas da transação atual dão acesso"
    );
    sqlx::query("SELECT set_config('app.assinatura',$1,true)")
        .bind(&escopo_antigo)
        .execute(&mut *segunda)
        .await
        .unwrap();
    let so_escopo_antigo: i64 = sqlx::query_scalar("SELECT count(*) FROM app.fazenda")
        .fetch_one(&mut *segunda)
        .await
        .unwrap();
    assert_eq!(
        so_escopo_antigo, 0,
        "assinatura de escopo de outra transação não pode dar acesso"
    );
    common::contexto_bruto(&mut segunda, &segredo, 30, "", "10", "10", "20").await;
    sqlx::query("SELECT set_config('app.assinatura_pessoa',$1,true)")
        .bind(&pessoa_antiga)
        .execute(&mut *segunda)
        .await
        .unwrap();
    let so_pessoa_antiga: i64 = sqlx::query_scalar("SELECT count(*) FROM app.fazenda")
        .fetch_one(&mut *segunda)
        .await
        .unwrap();
    assert_eq!(
        so_pessoa_antiga, 0,
        "assinatura de pessoa de outra transação não pode dar acesso"
    );
}

#[test]
fn contexto_exige_set_config_local() {
    let sql = include_str!("../src/lib.rs");
    assert!(sql.contains("set_config($1, $2, true)"));
    assert!(!sql.contains("set_config($1, $2, false)"));
}

#[tokio::test]
async fn app_tem_funcao_de_autorizacao_restrita() {
    let pool = common::banco().await;
    let (dono, executa): (String, bool) = sqlx::query_as(
        "SELECT pg_get_userbyid(p.proowner), has_function_privilege('app', 'app.autorizado(bigint,bigint,bigint,text,text,integer)', 'EXECUTE') FROM pg_proc p WHERE p.oid = 'app.autorizado(bigint,bigint,bigint,text,text,integer)'::regprocedure",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(dono, "phati_migracao");
    assert!(executa);
}

// Sem privilégio, o banco nega com SQLSTATE 42501 (insufficient_privilege), não por qualquer erro.
#[tokio::test]
async fn app_nao_le_nem_grava_segredo() {
    let pool = common::banco().await;
    let mut conn = pool.acquire().await.unwrap();
    sqlx::query("SET ROLE app")
        .execute(&mut *conn)
        .await
        .unwrap();
    let leitura = sqlx::query("SELECT segredo FROM app.rls_segredo")
        .fetch_one(&mut *conn)
        .await;
    assert_eq!(
        codigo_sql(&leitura),
        Some("42501".to_owned()),
        "leitura do segredo: {leitura:?}"
    );
    let escrita = sqlx::query("INSERT INTO app.rls_segredo (segredo) VALUES ('x')")
        .execute(&mut *conn)
        .await;
    assert_eq!(
        codigo_sql(&escrita),
        Some("42501".to_owned()),
        "escrita no segredo: {escrita:?}"
    );
    let privilegio: bool =
        sqlx::query_scalar("SELECT has_table_privilege('app', 'app.rls_segredo', 'INSERT')")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(!privilegio);
}

fn codigo_sql<T>(resultado: &Result<T, sqlx::Error>) -> Option<String> {
    match resultado {
        Err(sqlx::Error::Database(erro)) => erro.code().map(|c| c.to_string()),
        _ => None,
    }
}

// Lista vazia de IDs não é malformada, mas o papel app sem contexto continua sem linhas.
#[tokio::test]
async fn pessoa_vazia_ou_malformada_nao_quebra_a_consulta() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    for pessoa in ["", "abc"] {
        let mut tx = pool.begin().await.unwrap();
        sqlx::query("SELECT set_config('app.pessoa',$1,true)")
            .bind(pessoa)
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("SET LOCAL ROLE app")
            .execute(&mut *tx)
            .await
            .unwrap();
        let vinculos: i64 =
            sqlx::query_scalar("SELECT count(*) FROM app.vinculos_da_pessoa(30, now())")
                .fetch_one(&mut *tx)
                .await
                .expect("vinculos_da_pessoa não pode falhar com app.pessoa malformada");
        assert_eq!(vinculos, 0, "app.pessoa={pessoa:?}");
        let concessoes: i64 = sqlx::query_scalar("SELECT count(*) FROM app.concessao")
            .fetch_one(&mut *tx)
            .await
            .expect("a política de concessão não pode falhar com app.pessoa malformada");
        assert_eq!(concessoes, 0, "app.pessoa={pessoa:?}");
        tx.rollback().await.unwrap();
    }
}
