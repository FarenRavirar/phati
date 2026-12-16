use banco::{ErroBanco, url_do_seed};
use sqlx::AssertSqlSafe;

mod common;

const URL: &str = "postgres://u@127.0.0.1:5432/phati_teste";

#[test]
fn seed_feliz_com_ambiente_sintetico_e_url() {
    assert_eq!(
        url_do_seed(Some("teste"), Some("sinteticos"), Some(URL)).unwrap(),
        URL
    );
}

#[test]
fn seed_recusa_ambiente_ausente_ou_diferente() {
    for ambiente in [None, Some("producao"), Some("Teste"), Some("")] {
        assert!(
            matches!(
                url_do_seed(ambiente, Some("sinteticos"), Some(URL)),
                Err(ErroBanco::AmbienteSinteticoAusente)
            ),
            "ambiente {ambiente:?} deveria ser recusado"
        );
    }
}

#[test]
fn seed_recusa_dados_ausentes_ou_reais() {
    for dados in [None, Some("reais"), Some("")] {
        assert!(
            matches!(
                url_do_seed(Some("teste"), dados, Some(URL)),
                Err(ErroBanco::AmbienteSinteticoAusente)
            ),
            "dados {dados:?} deveriam ser recusados"
        );
    }
}

#[test]
fn seed_sem_url_de_teste_falha() {
    assert!(matches!(
        url_do_seed(Some("teste"), Some("sinteticos"), None),
        Err(ErroBanco::UrlAusente)
    ));
}

#[test]
fn seed_recusa_url_fora_do_destino_sintetico_local() {
    for url in [
        "postgres://u@10.0.0.5:5432/phati_teste",
        "postgres://u@exemplo.com:5432/phati_teste",
        "postgres://u@127.0.0.1:5432/phati",
        "postgres://u@127.0.0.1:5432/producao",
        "nao-e-url",
    ] {
        assert!(
            matches!(
                url_do_seed(Some("teste"), Some("sinteticos"), Some(url)),
                Err(ErroBanco::UrlNaoSintetica)
            ),
            "url {url} deveria ser recusada"
        );
    }
    for url in [
        "postgres://u@127.0.0.1:5432/phati_teste?sslmode=disable",
        "postgres://u@localhost:5432/phati020_seed_1",
        "postgres://u@[::1]:5432/phati_teste",
    ] {
        assert!(
            url_do_seed(Some("teste"), Some("sinteticos"), Some(url)).is_ok(),
            "url {url} deveria ser aceita"
        );
    }
}

// sqlx 0.9.1 não tem getter de hostaddr: qualquer hostaddr na query é recusado, mesmo local.
#[test]
fn seed_recusa_hostaddr_remoto_na_url() {
    for url in [
        "postgres://u@127.0.0.1:5432/phati_teste?hostaddr=10.0.0.5",
        "postgres://u@localhost:5432/phati_teste?sslmode=disable&hostaddr=10.0.0.5",
        "postgres://u@[::1]:5432/phati_teste?%68ostaddr=10.0.0.5",
    ] {
        assert!(
            matches!(
                url_do_seed(Some("teste"), Some("sinteticos"), Some(url)),
                Err(ErroBanco::UrlNaoSintetica)
            ),
            "url {url} deveria ser recusada"
        );
    }
}

// PGHOSTADDR herdado do ambiente pode redirecionar a conexão mesmo com a URL local.
#[test]
fn binario_seed_recusa_pghostaddr_remoto() {
    let saida = std::process::Command::new(env!("CARGO_BIN_EXE_banco"))
        .arg("seed")
        .env_clear()
        .env("PHATI_AMBIENTE", "teste")
        .env("PHATI_DADOS", "sinteticos")
        .env(
            "PHATI_TEST_DATABASE_URL",
            "postgres://u@127.0.0.1:1/phati_teste",
        )
        .env("PGHOSTADDR", "10.0.0.5")
        .env("PHATI_CHAVE_CPF", common::CHAVE_CPF_TESTE)
        .output()
        .unwrap();
    assert!(!saida.status.success());
    let erro = String::from_utf8_lossy(&saida.stderr);
    assert!(erro.contains("UrlNaoSintetica"), "stderr: {erro}");
}

#[test]
fn binario_seed_aceita_pghostaddr_local() {
    let saida = std::process::Command::new(env!("CARGO_BIN_EXE_banco"))
        .arg("seed")
        .env_clear()
        .env("PHATI_AMBIENTE", "teste")
        .env("PHATI_DADOS", "sinteticos")
        .env(
            "PHATI_TEST_DATABASE_URL",
            "postgres://u@127.0.0.1:1/phati_teste",
        )
        .env("PGHOSTADDR", "127.0.0.1")
        .env("PHATI_CHAVE_CPF", common::CHAVE_CPF_TESTE)
        .output()
        .unwrap();
    assert!(!saida.status.success());
    let erro = String::from_utf8_lossy(&saida.stderr);
    assert!(!erro.contains("UrlNaoSintetica"), "stderr: {erro}");
}

// Binário de ponta a ponta com ambiente limpo: a trava tem que recusar antes de qualquer conexão.
#[test]
fn binario_seed_sem_ambiente_recusa() {
    let saida = std::process::Command::new(env!("CARGO_BIN_EXE_banco"))
        .arg("seed")
        .env_clear()
        .output()
        .unwrap();
    assert!(!saida.status.success());
    let erro = String::from_utf8_lossy(&saida.stderr);
    assert!(erro.contains("AmbienteSinteticoAusente"), "stderr: {erro}");
}

fn executar_binario(url: &str) -> (std::process::Output, std::process::Output) {
    let executar = || {
        std::process::Command::new(env!("CARGO_BIN_EXE_banco"))
            .arg("seed")
            .env_clear()
            .env("PHATI_AMBIENTE", "teste")
            .env("PHATI_DADOS", "sinteticos")
            .env("PHATI_TEST_DATABASE_URL", url)
            .env("PHATI_CHAVE_CPF", common::CHAVE_CPF_TESTE)
            .output()
            .unwrap()
    };
    (executar(), executar())
}

async fn verificar_binario(url: String) -> (i64, i64, i64, i64) {
    let url_comandos = url.clone();
    let (primeira, segunda) = tokio::task::spawn_blocking(move || executar_binario(&url_comandos))
        .await
        .unwrap();
    let pool = banco::conectar(&url).await.unwrap();
    let contagens: (i64, i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM app.empresa), (SELECT count(*) FROM app.fazenda), (SELECT count(*) FROM app.feicao), (SELECT count(*) FROM app.valor_atributo)",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    pool.close().await;
    for (rotulo, saida) in [("primeira", &primeira), ("segunda", &segunda)] {
        assert!(
            saida.status.success(),
            "{rotulo} execução falhou: {}",
            String::from_utf8_lossy(&saida.stderr)
        );
        let stdout = String::from_utf8_lossy(&saida.stdout);
        assert!(stdout.contains("seed_ok"), "{rotulo} stdout: {stdout:?}");
        assert!(
            !stdout.contains("52998224725"),
            "{rotulo} vazou CPF em claro: {stdout:?}"
        );
        let stderr = String::from_utf8_lossy(&saida.stderr);
        assert!(
            !stderr.contains("52998224725"),
            "{rotulo} vazou CPF em claro no stderr: {stderr:?}"
        );
    }
    contagens
}

// Caminho válido do binário: ambiente teste + sintéticos + URL de banco temporário com prefixo
// sintético; executa o seed, é idempotente e sai com seed_ok. O banco temporário é descartado
// antes de propagar falha da verificação.
#[tokio::test]
async fn binario_seed_valido_executa_e_e_idempotente() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    let banco_teste = format!("phati020_seed_{}_bin", std::process::id());
    let admin_url = common::url_com_banco(&base, "postgres");
    let admin_pool = banco::conectar(&admin_url).await.unwrap();
    sqlx::raw_sql(AssertSqlSafe(format!("CREATE DATABASE {banco_teste}")))
        .execute(&admin_pool)
        .await
        .unwrap();
    admin_pool.close().await;
    let url = common::url_com_banco(&base, &banco_teste);

    let verificacao = tokio::spawn(verificar_binario(url));
    let resultado = verificacao.await;

    let admin_pool = banco::conectar(&admin_url).await.unwrap();
    sqlx::raw_sql(AssertSqlSafe(format!(
        "DROP DATABASE IF EXISTS {banco_teste} WITH (FORCE)"
    )))
    .execute(&admin_pool)
    .await
    .unwrap();
    admin_pool.close().await;

    let contagens = match resultado {
        Ok(valor) => valor,
        Err(falha) => match falha.try_into_panic() {
            Ok(panico) => std::panic::resume_unwind(panico),
            Err(cancelada) => panic!("verificação do binário cancelada: {cancelada}"),
        },
    };
    assert_eq!(contagens, (1, 2, 2, 3));
}
