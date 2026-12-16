use banco::ChaveCpf;
use sqlx::AssertSqlSafe;

mod common;

const CPF_LEGADO: &str = "52998224725";

async fn criar_banco(base: &str, nome: &str) {
    let admin = banco::conectar(&common::url_com_banco(base, "postgres"))
        .await
        .unwrap();
    sqlx::raw_sql(AssertSqlSafe(format!("CREATE DATABASE {nome}")))
        .execute(&admin)
        .await
        .unwrap();
    admin.close().await;
}

async fn limpar_banco(base: &str, nome: &str) {
    let admin = banco::conectar(&common::url_com_banco(base, "postgres"))
        .await
        .unwrap();
    sqlx::raw_sql(AssertSqlSafe(format!(
        "DROP DATABASE IF EXISTS {nome} WITH (FORCE)"
    )))
    .execute(&admin)
    .await
    .unwrap();
    admin.close().await;
}

// Banco temporário com uma pessoa legada (CPF em claro, sem cpf_busca e sem cpf_cifrado).
async fn banco_com_legado(base: &str, nome: &str) -> String {
    criar_banco(base, nome).await;
    let url = common::url_com_banco(base, nome);
    let pool = banco::conectar(&url).await.unwrap();
    banco::migrar(&pool).await.unwrap();
    sqlx::query("INSERT INTO app.pessoa (id, cpf, senha_hash) VALUES (1, $1, 'hash')")
        .bind(CPF_LEGADO)
        .execute(&pool)
        .await
        .unwrap();
    pool.close().await;
    url
}

// Separa a URL sintética do banco de teste nas variáveis de dono do compose (`PHATI_BANCO_*`).
fn aplicar_dono(comando: &mut tokio::process::Command, url: &str) {
    let sem_esquema = url
        .strip_prefix("postgres://")
        .expect("URL PostgreSQL sintética do teste");
    let (autoridade, resto) = sem_esquema.split_once('/').expect("banco na URL");
    let (credenciais, host_porta) = autoridade
        .rsplit_once('@')
        .expect("usuário na URL sintética");
    let (usuario, senha) = credenciais.split_once(':').unwrap_or((credenciais, ""));
    let (host, porta) = host_porta.split_once(':').unwrap_or((host_porta, "5432"));
    let banco_nome = resto.split('?').next().unwrap_or(resto);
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
    if let Some(url) = url {
        aplicar_dono(&mut comando, url);
    }
    if let Some(chave) = chave {
        comando.env(banco::VARIAVEL_CHAVE_CPF, chave);
    }
    comando
}

#[tokio::test]
async fn migrar_com_dono_preenche_cpf_legado_sem_cpf_em_claro() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    let nome = format!("phati020_migrar_{}", std::process::id());
    let url = banco_com_legado(&base, &nome).await;

    let saida = comando_migrar(Some(&url), Some(common::CHAVE_CPF_TESTE))
        .output()
        .await
        .unwrap();
    let verificacao = async {
        assert!(
            saida.status.success(),
            "{}",
            String::from_utf8_lossy(&saida.stderr)
        );
        assert!(String::from_utf8_lossy(&saida.stdout).contains("migrar_ok"));
        let pool = banco::conectar(&url).await.unwrap();
        let (cpf, busca, cifrado): (String, Option<String>, Option<Vec<u8>>) =
            sqlx::query_as("SELECT cpf, cpf_busca, cpf_cifrado FROM app.pessoa WHERE id = 1")
                .fetch_one(&pool)
                .await
                .unwrap();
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
        assert_ne!(cpf, CPF_LEGADO, "CPF continua em claro na coluna legada");
        pool.close().await;
    }
    .await;
    limpar_banco(&base, &nome).await;
    verificacao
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

    let saida = comando_migrar(Some(&url), None).output().await.unwrap();
    let verificacao = async {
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
    }
    .await;
    limpar_banco(&base, &nome).await;
    verificacao
}
