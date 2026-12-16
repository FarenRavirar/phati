use banco::{ChaveCpf, ErroBanco};
use sqlx::AssertSqlSafe;

mod common;

const CPF_A: &str = "52998224725";
const CPF_B: &str = "93541134780";

fn banco_temporario_url(base: &str, nome: &str) -> String {
    common::url_com_banco(base, nome)
}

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

#[test]
fn hmac_estavel_e_distinto_por_cpf_e_bate_com_o_algoritmo_do_python() {
    let chave = common::chave_teste();
    let a1 = chave.busca(CPF_A);
    let a2 = chave.busca(CPF_A);
    let b = chave.busca(CPF_B);
    assert_eq!(a1.len(), 64);
    assert!(a1.bytes().all(|byte| byte.is_ascii_hexdigit()));
    assert_eq!(a1, a2, "HMAC precisa ser estável para o mesmo CPF");
    assert_ne!(a1, b, "HMAC precisa mudar com o CPF");
    assert_eq!(
        a1,
        "d488fe82c77e3ab607aba83a721ba6e673d2c9880dd4ca1d041326e1165844c5"
    );
}

#[test]
fn cifra_autenticada_faz_ida_e_volta_com_nonce_aleatorio_por_cifra() {
    let chave = common::chave_teste();
    let primeira = chave.cifrar(CPF_A).unwrap();
    let segunda = chave.cifrar(CPF_A).unwrap();
    assert_ne!(
        primeira, segunda,
        "cifras do mesmo CPF precisam diferir pelo nonce aleatório"
    );
    assert!(!String::from_utf8_lossy(&primeira).contains(CPF_A));
    assert_eq!(chave.decifrar(&primeira).unwrap(), CPF_A);
    assert_eq!(chave.decifrar(&segunda).unwrap(), CPF_A);

    let mut adulterada = primeira.clone();
    let ultimo = adulterada.len() - 1;
    adulterada[ultimo] ^= 0x01;
    assert!(matches!(
        chave.decifrar(&adulterada),
        Err(ErroBanco::CifraCpfInvalida)
    ));
    assert!(matches!(
        chave.decifrar(&primeira[..9]),
        Err(ErroBanco::CifraCpfInvalida)
    ));
}

#[test]
fn chave_ausente_ou_fora_da_forma_canonica_e_recusada() {
    assert!(matches!(
        ChaveCpf::de_variavel(None),
        Err(ErroBanco::ChaveCpfAusente)
    ));
    let canonica = common::CHAVE_CPF_TESTE;
    assert!(ChaveCpf::de_texto(canonica).is_ok());
    let sem_ultimo_caractere = &canonica[..canonica.len() - 2];
    let nao_canonica = format!("{}B=", &canonica[..canonica.len().saturating_sub(2)]);
    let curta = "Y2hhdmUtZGUtdGVzdGU=";
    let proibida = format!("{}!", &canonica[..canonica.len() - 1]);
    let longa = format!("{}AAAA=", &canonica[..canonica.len() - 1]);
    for invalida in [
        String::new(),
        curta.to_owned(),
        sem_ultimo_caractere.to_owned(),
        nao_canonica,
        proibida,
        longa,
    ] {
        assert!(
            matches!(
                ChaveCpf::de_texto(&invalida),
                Err(ErroBanco::ChaveCpfInvalida)
            ),
            "chave inválida foi aceita: {invalida:?}"
        );
    }
}

#[tokio::test]
async fn preenchimento_protege_linha_legada_e_remove_cpf_em_claro() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    let nome = format!("phati020_cpf_{}", std::process::id());
    criar_banco(&base, &nome).await;
    let url = banco_temporario_url(&base, &nome);

    let verificacao = tokio::spawn(async move {
        let pool = banco::conectar(&url).await.unwrap();
        banco::migrar(&pool).await.unwrap();
        sqlx::query("INSERT INTO app.pessoa (id, cpf, senha_hash) VALUES (1, $1, 'hash')")
            .bind(CPF_A)
            .execute(&pool)
            .await
            .unwrap();
        let chave = common::chave_teste();
        let total = banco::proteger_cpfs_existentes(&pool, &chave)
            .await
            .unwrap();
        assert_eq!(total, 1);
        let segunda = banco::proteger_cpfs_existentes(&pool, &chave)
            .await
            .unwrap();
        assert_eq!(segunda, 0, "preenchimento precisa ser idempotente");
        let (legado, busca, cifrado): (String, Option<String>, Option<Vec<u8>>) =
            sqlx::query_as("SELECT cpf, cpf_busca, cpf_cifrado FROM app.pessoa WHERE id = 1")
                .fetch_one(&pool)
                .await
                .unwrap();
        let busca = busca.expect("cpf_busca preenchido");
        let cifrado = cifrado.expect("cpf_cifrado preenchido");
        assert_eq!(busca, chave.busca(CPF_A));
        assert_eq!(chave.decifrar(&cifrado).unwrap(), CPF_A);
        assert_ne!(legado, CPF_A);
        let linha: String =
            sqlx::query_scalar("SELECT row_to_json(p)::text FROM app.pessoa p WHERE id = 1")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert!(!linha.contains(CPF_A), "CPF em claro na linha: {linha}");
        pool.close().await;
    });
    let resultado = verificacao.await;
    limpar_banco(&base, &nome).await;
    if let Err(falha) = resultado {
        match falha.try_into_panic() {
            Ok(panico) => std::panic::resume_unwind(panico),
            Err(cancelada) => panic!("verificação do CPF cancelada: {cancelada}"),
        }
    }
}

#[tokio::test]
async fn preenchimento_recusa_cpf_legado_invalido_e_nao_altera_nenhuma_linha() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    let nome = format!("phati020_cpf_invalido_{}", std::process::id());
    criar_banco(&base, &nome).await;
    let url = banco_temporario_url(&base, &nome);

    let verificacao = tokio::spawn(async move {
        let pool = banco::conectar(&url).await.unwrap();
        banco::migrar(&pool).await.unwrap();
        // Uma linha válida e uma inválida: a transação inteira é desfeita, a válida não fica meio protegida.
        sqlx::query("INSERT INTO app.pessoa (id, cpf, senha_hash) VALUES (1, $1, 'hash'), (2, '123', 'hash')")
            .bind(CPF_A)
            .execute(&pool)
            .await
            .unwrap();
        let resultado = banco::proteger_cpfs_existentes(&pool, &common::chave_teste()).await;
        assert!(
            matches!(resultado, Err(ErroBanco::CpfLegadoInvalido)),
            "CPF legado inválido precisa ser recusado: {resultado:?}"
        );
        let (cpf, busca): (String, Option<String>) =
            sqlx::query_as("SELECT cpf, cpf_busca FROM app.pessoa WHERE id = 1")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(
            cpf, CPF_A,
            "linha válida não pode mudar quando o lote falha"
        );
        assert!(busca.is_none(), "cpf_busca gravado apesar do erro");
        pool.close().await;
    });
    let resultado = verificacao.await;
    limpar_banco(&base, &nome).await;
    if let Err(falha) = resultado {
        match falha.try_into_panic() {
            Ok(panico) => std::panic::resume_unwind(panico),
            Err(cancelada) => panic!("verificação do CPF cancelada: {cancelada}"),
        }
    }
}
