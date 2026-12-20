use banco::ChaveCpf;
use sqlx::{AssertSqlSafe, postgres::PgConnectOptions};
use std::str::FromStr;

mod common;

const CPF_LEGADO: &str = "52998224725";

// Banco temporário com uma pessoa legada (CPF em claro, sem cpf_busca e sem cpf_cifrado).
async fn banco_com_legado(base: &str, nome: &str) -> String {
    common::criar_banco(base, nome).await;
    let url = common::url_com_banco(base, nome);
    let pool = banco::conectar(&url).await.unwrap();
    banco::migrar(&pool).await.unwrap();
    common::inserir_pessoa_legada(&pool, CPF_LEGADO).await;
    pool.close().await;
    url
}

// `PgConnectOptions` não expõe getter de senha; extrai o userinfo cru e usa o mesmo decoder do lib.rs
// (url::Url do sqlx percent-decodifica usuário e senha e não troca `+` por espaço no userinfo).
fn senha_da_url(url: &str) -> String {
    let sem_esquema = url.split_once("://").map_or(url, |(_, resto)| resto);
    let autoridade = sem_esquema
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default();
    let credenciais = autoridade
        .rsplit_once('@')
        .map_or("", |(credenciais, _)| credenciais);
    let senha = credenciais.split_once(':').map_or("", |(_, senha)| senha);
    banco::percent_decodificar(senha)
}

// Separa a URL sintética do banco de teste nas variáveis de dono do compose (`PHATI_BANCO_*`).
fn aplicar_dono(comando: &mut tokio::process::Command, url: &str) {
    let opcoes = PgConnectOptions::from_str(url).expect("URL PostgreSQL sintética do teste");
    let usuario = opcoes.get_username();
    let host = opcoes.get_host();
    let porta = opcoes.get_port().to_string();
    let banco_nome = opcoes.get_database().expect("banco na URL sintética");
    let senha = senha_da_url(url);
    comando
        .env("PHATI_BANCO_HOST", host)
        .env("PHATI_BANCO_PORTA", porta)
        .env("PHATI_BANCO_NOME", banco_nome)
        .env("PHATI_BANCO_DONO_USUARIO", usuario)
        .env("PHATI_BANCO_DONO_SENHA", senha);
}

fn comando_migrar(url: Option<&str>, chave: Option<&str>) -> tokio::process::Command {
    let mut comando = tokio::process::Command::new(env!("CARGO_BIN_EXE_banco"));
    comando.arg("migrar").env_clear();
    common::preservar_perfil(&mut comando);
    if let Some(url) = url {
        aplicar_dono(&mut comando, url);
    }
    if let Some(chave) = chave {
        comando.env(banco::VARIAVEL_CHAVE_CPF, chave);
    }
    comando
}

#[test]
fn aplicar_dono_decodifica_usuario_e_senha_percent_encoded() {
    let url = [
        "postgres://",
        "dono%40sintetico",
        ":",
        "senha%3Acom%2Fbarra%40fim",
        "@127.0.0.1:55433/phati020_sintetico",
    ]
    .concat();
    let mut comando = tokio::process::Command::new("verdade");
    aplicar_dono(&mut comando, &url);
    let valor = |chave: &str| {
        comando
            .as_std()
            .get_envs()
            .find(|(nome, _)| nome.to_str() == Some(chave))
            .and_then(|(_, valor)| valor)
            .map(|valor| valor.to_string_lossy().into_owned())
            .unwrap_or_default()
    };
    assert_eq!(valor("PHATI_BANCO_HOST"), "127.0.0.1");
    assert_eq!(valor("PHATI_BANCO_PORTA"), "55433");
    assert_eq!(valor("PHATI_BANCO_NOME"), "phati020_sintetico");
    assert_eq!(valor("PHATI_BANCO_DONO_USUARIO"), "dono@sintetico");
    assert_eq!(valor("PHATI_BANCO_DONO_SENHA"), "senha:com/barra@fim");
}

#[test]
fn url_com_usuario_remove_parametro_user_e_preserva_os_demais() {
    let original = [
        "postgres://postgres@127.0.0.1:55433/phati020",
        "?sslmode=disable&user=postgres&application_name=teste",
    ]
    .concat();
    assert_eq!(
        common::url_com_usuario(&original, "papel_sintetico"),
        "postgres://papel_sintetico@127.0.0.1:55433/phati020?sslmode=disable&application_name=teste"
    );
    let so_user = "postgres://postgres@127.0.0.1:55433/phati020?user=postgres";
    assert_eq!(
        common::url_com_usuario(so_user, "papel_sintetico"),
        "postgres://papel_sintetico@127.0.0.1:55433/phati020"
    );
    let sem_query = "postgres://postgres@127.0.0.1:55433/phati020";
    assert_eq!(
        common::url_com_usuario(sem_query, "papel_sintetico"),
        "postgres://papel_sintetico@127.0.0.1:55433/phati020"
    );
}

#[tokio::test]
async fn migrar_com_dono_preenche_cpf_legado_sem_cpf_em_claro() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    let nome = format!("phati020_migrar_{}", std::process::id());
    let url = banco_com_legado(&base, &nome).await;

    let verificacao = tokio::spawn(async move {
        migrar_com_sucesso(&url, "migração com dono").await;
        let pool = banco::conectar(&url).await.unwrap();
        conferir_cpf_protegido(&pool, 1).await;
        pool.close().await;
    });
    let resultado = verificacao.await;
    common::limpar_banco(&base, &nome).await;
    repassar_panico(resultado);
}

fn repassar_panico(resultado: Result<(), tokio::task::JoinError>) {
    if let Err(falha) = resultado {
        match falha.try_into_panic() {
            Ok(panico) => std::panic::resume_unwind(panico),
            Err(cancelada) => panic!("verificação da migração cancelada: {cancelada}"),
        }
    }
}

async fn conferir_cpf_protegido(pool: &sqlx::PgPool, id: i64) {
    let (cpf, busca, cifrado) = common::ler_cpf_protegido(pool, id).await;
    assert_ne!(cpf, CPF_LEGADO, "CPF continua em claro na coluna legada");
    assert_eq!(cpf, banco::valor_legado(id));
    let chave = ChaveCpf::de_texto(common::CHAVE_CPF_TESTE).unwrap();
    assert_eq!(
        busca.expect("cpf_busca preenchido"),
        chave.busca(CPF_LEGADO)
    );
    assert_eq!(
        chave
            .decifrar(&cifrado.expect("cpf_cifrado preenchido"))
            .unwrap(),
        CPF_LEGADO
    );
}

#[tokio::test]
async fn migrar_sem_url_do_dono_falha_sem_conectar() {
    let saida = comando_migrar(None, Some(common::CHAVE_CPF_TESTE))
        .output()
        .await
        .unwrap();
    assert!(!saida.status.success());
    assert!(
        String::from_utf8_lossy(&saida.stderr).contains("UrlAusente"),
        "stderr sem UrlAusente: {}",
        String::from_utf8_lossy(&saida.stderr)
    );
}

#[tokio::test]
async fn migrar_sem_chave_cpf_falha_e_nao_muda_linha_legada() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    let nome = format!("phati020_migrar_sem_chave_{}", std::process::id());
    let url = banco_com_legado(&base, &nome).await;

    let verificacao = tokio::spawn(async move {
        let saida = comando_migrar(Some(&url), None).output().await.unwrap();
        assert!(!saida.status.success());
        assert!(
            String::from_utf8_lossy(&saida.stderr).contains("ChaveCpfAusente"),
            "stderr sem ChaveCpfAusente: {}",
            String::from_utf8_lossy(&saida.stderr)
        );
        let pool = banco::conectar(&url).await.unwrap();
        let cpf: String = sqlx::query_scalar("SELECT cpf FROM app.pessoa WHERE id = 1")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(cpf, CPF_LEGADO, "sem chave, a linha legada não pode mudar");
        pool.close().await;
    });
    let resultado = verificacao.await;
    common::limpar_banco(&base, &nome).await;
    repassar_panico(resultado);
}

async fn migrar_com_sucesso(url: &str, contexto: &str) {
    let saida = comando_migrar(Some(url), Some(common::CHAVE_CPF_TESTE))
        .output()
        .await
        .unwrap();
    assert!(
        saida.status.success(),
        "{contexto} falhou: {}",
        String::from_utf8_lossy(&saida.stderr)
    );
    assert!(String::from_utf8_lossy(&saida.stdout).contains("migrar_ok"));
}

async fn preparar_papel_nao_superuser(admin: &sqlx::PgPool, papel: &str, senha: &str, nome: &str) {
    common::provisionar_papeis(admin).await;
    sqlx::raw_sql(AssertSqlSafe(format!(
        "DROP DATABASE IF EXISTS {nome} WITH (FORCE)"
    )))
    .execute(admin)
    .await
    .unwrap();
    sqlx::raw_sql(AssertSqlSafe(format!("DROP ROLE IF EXISTS {papel}")))
        .execute(admin)
        .await
        .unwrap();
    sqlx::raw_sql(AssertSqlSafe(format!(
        "CREATE ROLE {papel} LOGIN PASSWORD '{senha}' CREATEDB NOSUPERUSER NOCREATEROLE NOBYPASSRLS"
    )))
    .execute(admin)
    .await
    .unwrap();
    sqlx::raw_sql(AssertSqlSafe(format!("GRANT phati_migracao TO {papel}")))
        .execute(admin)
        .await
        .unwrap();
    sqlx::raw_sql(AssertSqlSafe(format!(
        "CREATE DATABASE {nome} OWNER {papel}"
    )))
    .execute(admin)
    .await
    .unwrap();
    // Extensões são provisionamento privilegiado: o superusuário cria no banco novo antes de o dono migrar.
    let base = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    let admin_banco = banco::conectar(&common::url_com_banco(&base, nome))
        .await
        .unwrap();
    common::provisionar_extensoes(&admin_banco).await;
    admin_banco.close().await;
}

async fn limpar_papel_nao_superuser(admin_url: &str, papel: &str, nome: &str) {
    let admin = banco::conectar(admin_url).await.unwrap();
    sqlx::raw_sql(AssertSqlSafe(format!(
        "DROP DATABASE IF EXISTS {nome} WITH (FORCE)"
    )))
    .execute(&admin)
    .await
    .unwrap();
    sqlx::raw_sql(AssertSqlSafe(format!("DROP ROLE IF EXISTS {papel}")))
        .execute(&admin)
        .await
        .unwrap();
    admin.close().await;
}

async fn verificar_migracao_papel_nao_superuser(url: String, papel: String) {
    let pool = banco::conectar(&url).await.unwrap();
    let conectado: String = sqlx::query_scalar("SELECT current_user")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(
        conectado, papel,
        "o parâmetro ?user=postgres não pode prevalecer sobre o usuário da URL"
    );
    pool.close().await;

    migrar_com_sucesso(&url, "migração com papel NOSUPERUSER/NOCREATEROLE").await;
    let pool = banco::conectar(&url).await.unwrap();
    let dono_pessoa: String = sqlx::query_scalar(
        "SELECT pg_get_userbyid(c.relowner) FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'app' AND c.relname = 'pessoa'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(dono_pessoa, "phati_migracao");
    common::inserir_pessoa_legada(&pool, CPF_LEGADO).await;
    pool.close().await;

    migrar_com_sucesso(&url, "preenchimento posterior de CPF pelo dono").await;
    let pool = banco::conectar(&url).await.unwrap();
    conferir_cpf_protegido(&pool, 1).await;
    pool.close().await;
}

#[tokio::test]
async fn migrar_com_papel_dono_nao_superuser_preenche_cpf_legado() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    let pid = std::process::id();
    let papel = format!("phati020_dono_ns_{pid}");
    let nome = format!("phati020_migrar_ns_{pid}");
    let admin_url = common::url_com_banco(&base, "postgres");
    let admin = banco::conectar(&admin_url).await.unwrap();
    // Senha própria do papel: sem ela a conexão por TCP ao contêiner cai em scram-sha-256 e falha (medido).
    let senha = format!("senha-ns-{pid}");
    preparar_papel_nao_superuser(&admin, &papel, &senha, &nome).await;
    admin.close().await;

    let admin_db_url = common::url_com_banco(&base, &nome);
    let url = common::url_com_credenciais(
        &format!("{admin_db_url}?user=postgres&application_name=teste"),
        &papel,
        &senha,
    );
    assert!(
        !url.contains("user=postgres"),
        "user da query não foi removido: {url}"
    );
    let resultado = tokio::spawn(verificar_migracao_papel_nao_superuser(url, papel.clone())).await;
    limpar_papel_nao_superuser(&admin_url, &papel, &nome).await;
    repassar_panico(resultado);
}
