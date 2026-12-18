mod common;

use sqlx::AssertSqlSafe;

#[tokio::test]
async fn migracao_cria_tabelas_indices_funcoes_e_rls() {
    let pool = common::banco().await;
    let tabelas: i64 = sqlx::query_scalar("SELECT count(*) FROM information_schema.tables WHERE table_schema='app' AND table_name IN ('pessoa','empresa','nivel_divisao','fazenda','sub_area','cargo','permissao','cargo_permissao','concessao','camada','versao_camada','feicao','valor_atributo','evento_auditoria','rls_segredo')")
        .fetch_one(&pool).await.unwrap();
    assert_eq!(tabelas, 15);
    let segredo: i64 = sqlx::query_scalar("SELECT count(*) FROM app.rls_segredo")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(segredo, 1);
    let colunas: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM information_schema.columns
         WHERE table_schema = 'app' AND table_name = 'pessoa'
           AND column_name IN ('cpf', 'cpf_busca', 'cpf_cifrado')",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        colunas, 3,
        "coluna antiga cpf e as novas cpf_busca/cpf_cifrado precisam coexistir"
    );
}

#[tokio::test]
async fn migracao_aditiva_mantem_coluna_antiga_e_preenche_linha_existente() {
    let sql = include_str!("../migrations/0001_base.sql");
    assert!(sql.contains("ADD COLUMN cpf_busca text"));
    assert!(sql.contains("ADD COLUMN cpf_cifrado bytea"));
    assert!(!sql.contains("DROP COLUMN"));
    assert!(!sql.contains("RENAME"));

    let base = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    let banco_teste = format!("phati020_migracao_cpf_{}", std::process::id());
    let admin_url = common::url_com_banco(&base, "postgres");
    common::criar_banco(&base, &banco_teste).await;
    let url = common::url_com_banco(&base, &banco_teste);

    let verificacao = tokio::spawn(async move {
        let pool = banco::conectar(&url).await.unwrap();
        banco::migrar(&pool).await.unwrap();
        sqlx::query(
            "INSERT INTO app.pessoa (id, cpf, senha_hash) VALUES (1, '52998224725', 'hash')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let chave = common::chave_teste();
        banco::proteger_cpfs_existentes(&pool, &chave)
            .await
            .unwrap();
        let (legado, busca, cifrado) = common::ler_cpf_protegido(&pool, 1).await;
        let busca = busca.expect("cpf_busca preenchido");
        let cifrado = cifrado.expect("cpf_cifrado preenchido");
        assert_eq!(busca, chave.busca("52998224725"));
        assert_eq!(chave.decifrar(&cifrado).unwrap(), "52998224725");
        assert!(!legado.contains("52998224725"));
        pool.close().await;
    });
    let resultado = verificacao.await;

    let admin_pool = banco::conectar(&admin_url).await.unwrap();
    sqlx::raw_sql(AssertSqlSafe(format!(
        "DROP DATABASE IF EXISTS {banco_teste} WITH (FORCE)"
    )))
    .execute(&admin_pool)
    .await
    .unwrap();
    admin_pool.close().await;
    if let Err(falha) = resultado {
        match falha.try_into_panic() {
            Ok(panico) => std::panic::resume_unwind(panico),
            Err(cancelada) => panic!("verificação da migração cancelada: {cancelada}"),
        }
    }
}

#[tokio::test]
async fn migracao_catalogo_tem_alertas_e_autor_de_envio_sem_reescrever_esquema_anterior() {
    let sql = include_str!("../migrations/0002_catalogo.sql");
    for trecho in [
        "ALTER TABLE app.versao_camada",
        "ADD COLUMN autor_envio_pessoa_id bigint REFERENCES app.pessoa(id)",
        "CREATE TABLE app.alerta_estudo",
        "visibilidade text NOT NULL CHECK",
        "autor_envio_pessoa_id bigint NOT NULL REFERENCES app.pessoa(id)",
    ] {
        assert!(sql.contains(trecho), "migração sem {trecho}");
    }
    assert!(!sql.contains("DROP COLUMN"));
    assert!(!sql.contains("RENAME"));
}

// Banco novo que não passou por common::banco() (que provisiona o segredo): a migração
// sozinha tem de deixar app.rls_segredo vazio.
#[tokio::test]
async fn migracao_deixa_rls_segredo_vazio_antes_do_provisionamento() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    let banco_teste = format!("phati020_migracao_{}", std::process::id());
    let admin_url = common::url_com_banco(&base, "postgres");
    common::criar_banco(&base, &banco_teste).await;
    let url = common::url_com_banco(&base, &banco_teste);

    let verificacao = tokio::spawn(async move {
        let pool = banco::conectar(&url).await.unwrap();
        banco::migrar(&pool).await.unwrap();
        let segredo: i64 = sqlx::query_scalar("SELECT count(*) FROM app.rls_segredo")
            .fetch_one(&pool)
            .await
            .unwrap();
        pool.close().await;
        segredo
    });
    let resultado = verificacao.await;

    let admin_pool = banco::conectar(&admin_url).await.unwrap();
    sqlx::raw_sql(AssertSqlSafe(format!(
        "DROP DATABASE IF EXISTS {banco_teste} WITH (FORCE)"
    )))
    .execute(&admin_pool)
    .await
    .unwrap();
    admin_pool.close().await;

    let segredo = match resultado {
        Ok(valor) => valor,
        Err(falha) => match falha.try_into_panic() {
            Ok(panico) => std::panic::resume_unwind(panico),
            Err(cancelada) => panic!("verificação da migração cancelada: {cancelada}"),
        },
    };
    assert_eq!(segredo, 0, "migração não pode provisionar o segredo");
}
