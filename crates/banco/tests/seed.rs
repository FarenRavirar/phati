use argon2::{Argon2, PasswordHash, PasswordVerifier};
use banco::ErroBanco;
use sqlx::AssertSqlSafe;

mod common;

const CPF_SINTETICO: &str = "52998224725";

async fn verificar_seed(url: String) {
    banco::executar_seed(
        Some("teste"),
        Some("sinteticos"),
        Some(&url),
        Some(common::CHAVE_CPF_TESTE),
    )
    .await
    .unwrap();
    banco::executar_seed(
        Some("teste"),
        Some("sinteticos"),
        Some(&url),
        Some(common::CHAVE_CPF_TESTE),
    )
    .await
    .unwrap();
    let pool = banco::conectar(&url).await.unwrap();
    let contagens: (i64, i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM app.empresa), (SELECT count(*) FROM app.fazenda), (SELECT count(*) FROM app.feicao), (SELECT count(*) FROM app.valor_atributo)",
    ).fetch_one(&pool).await.unwrap();
    assert_eq!(contagens, (1, 2, 2, 3));
    // Sequências avançadas após os INSERTs com id explícito: insert sem id não colide com o seed.
    sqlx::query("INSERT INTO app.empresa (nome) VALUES ('Empresa depois do seed')")
        .execute(&pool)
        .await
        .expect("insert sem id após o seed não pode colidir com id do seed");
    let area: Option<String> =
        sqlx::query_scalar("SELECT valor FROM app.valor_atributo WHERE id=1")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(area, Some("12.5".to_owned()));
    let ausente: Option<String> =
        sqlx::query_scalar("SELECT valor FROM app.valor_atributo WHERE id=2")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(ausente, None);
    let zero: Option<String> =
        sqlx::query_scalar("SELECT valor FROM app.valor_atributo WHERE id=3")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(zero, Some("0".to_owned()));
    pool.close().await;
}

// Banco descartável com nome próprio. As verificações rodam numa tarefa separada: se uma falhar,
// o banco é derrubado de qualquer jeito e a falha é repropagada (nada fica para trás).
#[tokio::test]
async fn seed_idempotente_e_preserva_ausencia_distinta_de_zero() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    let banco_teste = format!("phati020_seed_{}", std::process::id());
    let admin = common::url_com_banco(&base, "postgres");
    let admin_pool = banco::conectar(&admin).await.unwrap();
    common::provisionar_papeis(&admin_pool).await;
    sqlx::raw_sql(AssertSqlSafe(format!("CREATE DATABASE {banco_teste}")))
        .execute(&admin_pool)
        .await
        .unwrap();
    admin_pool.close().await;
    let url = common::url_com_banco(&base, &banco_teste);

    let verificacao = tokio::spawn(verificar_seed(url));
    let resultado = verificacao.await;

    let admin_pool = banco::conectar(&admin).await.unwrap();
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
            Err(cancelada) => panic!("verificação do seed cancelada: {cancelada}"),
        }
    }
}

#[tokio::test]
async fn seed_grava_hash_que_valida_senha_correta_e_recusa_incorreta() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    let banco_teste = format!("phati020_seed_senha_{}", std::process::id());
    let admin_url = common::url_com_banco(&base, "postgres");
    let admin = banco::conectar(&admin_url).await.unwrap();
    common::provisionar_papeis(&admin).await;
    sqlx::raw_sql(AssertSqlSafe(format!("CREATE DATABASE {banco_teste}")))
        .execute(&admin)
        .await
        .unwrap();
    admin.close().await;
    let url = common::url_com_banco(&base, &banco_teste);

    let verificacao = tokio::spawn(async move {
        banco::executar_seed(
            Some("teste"),
            Some("sinteticos"),
            Some(&url),
            Some(common::CHAVE_CPF_TESTE),
        )
        .await
        .unwrap();
        let pool = banco::conectar(&url).await.unwrap();
        let hash: String = sqlx::query_scalar("SELECT senha_hash FROM app.pessoa WHERE id = 1")
            .fetch_one(&pool)
            .await
            .unwrap();
        pool.close().await;
        hash
    });
    let resultado = verificacao.await;

    let admin = banco::conectar(&admin_url).await.unwrap();
    sqlx::raw_sql(AssertSqlSafe(format!(
        "DROP DATABASE IF EXISTS {banco_teste} WITH (FORCE)"
    )))
    .execute(&admin)
    .await
    .unwrap();
    admin.close().await;
    let hash = match resultado {
        Ok(valor) => valor,
        Err(falha) => match falha.try_into_panic() {
            Ok(panico) => std::panic::resume_unwind(panico),
            Err(cancelada) => panic!("verificação do seed cancelada: {cancelada}"),
        },
    };
    let hash = PasswordHash::new(&hash).expect("seed precisa gravar hash Argon2 PHC");
    assert!(
        Argon2::default()
            .verify_password(b"senha-correta", &hash)
            .is_ok()
    );
    assert!(
        Argon2::default()
            .verify_password(b"senha-errada", &hash)
            .is_err()
    );
}

#[tokio::test]
async fn seed_grava_cpf_protegido_sem_cpf_em_claro_em_arquivo_ou_tabela() {
    assert!(
        !include_str!("../seed/sintetico.sql").contains(CPF_SINTETICO),
        "arquivo do seed não pode conter o CPF em claro"
    );
    let base = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    let banco_teste = format!("phati020_seed_cpf_{}", std::process::id());
    let admin_url = common::url_com_banco(&base, "postgres");
    let admin = banco::conectar(&admin_url).await.unwrap();
    common::provisionar_papeis(&admin).await;
    sqlx::raw_sql(AssertSqlSafe(format!("CREATE DATABASE {banco_teste}")))
        .execute(&admin)
        .await
        .unwrap();
    admin.close().await;
    let url = common::url_com_banco(&base, &banco_teste);

    let verificacao = tokio::spawn(async move {
        banco::executar_seed(
            Some("teste"),
            Some("sinteticos"),
            Some(&url),
            Some(common::CHAVE_CPF_TESTE),
        )
        .await
        .unwrap();
        let pool = banco::conectar(&url).await.unwrap();
        let (legado, busca, cifrado) = common::ler_cpf_protegido(&pool, 1).await;
        let chave = common::chave_teste();
        assert_eq!(busca.unwrap(), chave.busca(CPF_SINTETICO));
        assert_eq!(chave.decifrar(&cifrado.unwrap()).unwrap(), CPF_SINTETICO);
        assert_ne!(legado, CPF_SINTETICO);
        let linha: String =
            sqlx::query_scalar("SELECT row_to_json(p)::text FROM app.pessoa p WHERE id = 1")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert!(
            !linha.contains(CPF_SINTETICO),
            "CPF em claro na tabela: {linha}"
        );
        pool.close().await;
    });
    let resultado = verificacao.await;

    let admin = banco::conectar(&admin_url).await.unwrap();
    sqlx::raw_sql(AssertSqlSafe(format!(
        "DROP DATABASE IF EXISTS {banco_teste} WITH (FORCE)"
    )))
    .execute(&admin)
    .await
    .unwrap();
    admin.close().await;
    if let Err(falha) = resultado {
        match falha.try_into_panic() {
            Ok(panico) => std::panic::resume_unwind(panico),
            Err(cancelada) => panic!("verificação do seed cancelada: {cancelada}"),
        }
    }
}

#[tokio::test]
async fn seed_recusa_chave_cpf_ausente_malformada_ou_fora_da_canonica() {
    const URL: &str = "postgres://u@127.0.0.1:1/phati_teste";
    assert!(matches!(
        banco::executar_seed(Some("teste"), Some("sinteticos"), Some(URL), None).await,
        Err(ErroBanco::ChaveCpfAusente)
    ));
    for malformada in ["", "curta", "Y2hhdmUtZGUtdGVzdGU=", "nao-base64!"] {
        assert!(
            matches!(
                banco::executar_seed(
                    Some("teste"),
                    Some("sinteticos"),
                    Some(URL),
                    Some(malformada)
                )
                .await,
                Err(ErroBanco::ChaveCpfInvalida)
            ),
            "chave malformada foi aceita: {malformada:?}"
        );
    }
    let mut comando = tokio::process::Command::new(env!("CARGO_BIN_EXE_banco"));
    comando.arg("seed").env_clear();
    common::preservar_perfil(&mut comando);
    let base = comando
        .env("PHATI_AMBIENTE", "teste")
        .env("PHATI_DADOS", "sinteticos")
        .env("PHATI_TEST_DATABASE_URL", URL)
        .output()
        .await
        .unwrap();
    assert!(!base.status.success());
    assert!(
        String::from_utf8_lossy(&base.stderr).contains("ChaveCpfAusente"),
        "stderr sem chave ausente: {}",
        String::from_utf8_lossy(&base.stderr)
    );
    let mut comando = tokio::process::Command::new(env!("CARGO_BIN_EXE_banco"));
    comando.arg("seed").env_clear();
    common::preservar_perfil(&mut comando);
    let malformada = comando
        .env("PHATI_AMBIENTE", "teste")
        .env("PHATI_DADOS", "sinteticos")
        .env("PHATI_TEST_DATABASE_URL", URL)
        .env("PHATI_CHAVE_CPF", "curta")
        .output()
        .await
        .unwrap();
    assert!(!malformada.status.success());
    assert!(
        String::from_utf8_lossy(&malformada.stderr).contains("ChaveCpfInvalida"),
        "stderr com chave malformada: {}",
        String::from_utf8_lossy(&malformada.stderr)
    );
}

#[test]
fn url_do_banco_temporario_preserva_query() {
    let base = "postgres://u@127.0.0.1:5432/phati?sslrootcert=/tmp/ca.pem&sslmode=require";
    assert_eq!(
        common::url_com_banco(base, "phati020_seed_1"),
        "postgres://u@127.0.0.1:5432/phati020_seed_1?sslrootcert=/tmp/ca.pem&sslmode=require"
    );
    assert_eq!(
        common::url_com_banco(base, "postgres"),
        "postgres://u@127.0.0.1:5432/postgres?sslrootcert=/tmp/ca.pem&sslmode=require"
    );
    assert_eq!(
        common::url_com_banco("postgres://u@127.0.0.1:5432/phati", "phati020_seed_1"),
        "postgres://u@127.0.0.1:5432/phati020_seed_1"
    );
}
