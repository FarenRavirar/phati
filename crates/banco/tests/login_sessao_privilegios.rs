mod common;

use sqlx::AssertSqlSafe;

async fn inserir_pessoa(pool: &sqlx::PgPool) {
    let chave = banco::ChaveCpf::de_texto(common::CHAVE_CPF_TESTE).unwrap();
    sqlx::query("INSERT INTO app.pessoa (id, cpf, cpf_busca, cpf_cifrado, senha_hash) VALUES (30, $1, $2, $3, 'hash')")
        .bind(banco::valor_legado(30))
        .bind(chave.busca("39053344705"))
        .bind(chave.cifrar("39053344705").unwrap())
        .execute(pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn papel_app_tem_so_os_privilegios_de_login_auditoria_e_sessao() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    let nome = format!("phati020_privilegios_{}", std::process::id());
    let admin_url = common::url_com_banco(&base, "postgres");
    let admin = banco::conectar(&admin_url).await.unwrap();
    common::provisionar_papeis(&admin).await;
    sqlx::query(AssertSqlSafe(format!("CREATE DATABASE {nome}")))
        .execute(&admin)
        .await
        .unwrap();
    admin.close().await;
    let pool = banco::conectar(&common::url_com_banco(&base, &nome))
        .await
        .unwrap();
    banco::migrar(&pool).await.unwrap();
    sqlx::query("INSERT INTO app.rls_segredo (segredo) VALUES (gen_random_bytes(32))")
        .execute(&pool)
        .await
        .unwrap();
    inserir_pessoa(&pool).await;
    let mut conexao = pool.acquire().await.unwrap();
    sqlx::query("SET ROLE app")
        .execute(&mut *conexao)
        .await
        .unwrap();

    let pessoa: (i64, bool) = sqlx::query_as("SELECT id, ativo FROM app.pessoa WHERE id = 30")
        .fetch_one(&mut *conexao)
        .await
        .unwrap();
    assert_eq!(pessoa.0, 30);
    assert!(pessoa.1);

    sqlx::query("UPDATE app.pessoa SET falhas_login = falhas_login + 1 WHERE id = 30")
        .execute(&mut *conexao)
        .await
        .unwrap();
    sqlx::query("INSERT INTO app.evento_auditoria (pessoa_id, acao, detalhe) VALUES (30, 'login_sucesso', '{}')")
        .execute(&mut *conexao)
        .await
        .unwrap();
    sqlx::query("INSERT INTO tower_sessions.session (id, data, expiry_date) VALUES ('teste-app', '\\x01', now() + interval '1 hour')")
        .execute(&mut *conexao)
        .await
        .unwrap();

    let segredo = sqlx::query("SELECT segredo FROM app.rls_segredo")
        .fetch_one(&mut *conexao)
        .await;
    assert!(
        segredo.is_err(),
        "o papel app não pode ler o segredo da RLS"
    );
    drop(conexao);
    pool.close().await;
    let admin = banco::conectar(&admin_url).await.unwrap();
    sqlx::query(AssertSqlSafe(format!("DROP DATABASE {nome} WITH (FORCE)")))
        .execute(&admin)
        .await
        .unwrap();
}
