use banco::{ChaveCpf, ErroBanco};

mod common;

const CPF_A: &str = "52998224725";
const CPF_B: &str = "93541134780";
const CPF_C: &str = "11144477735";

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
    // Vetor do algoritmo do Python (HKDF-SHA256 com salt zero, rótulo `phati/cpf/busca`, HMAC-SHA256 do CPF) com a
    // raiz `chave_cpf_teste()` (SHA-256 do rótulo `chave-cpf-destino-teste`). Recalculado com python3 -I e conferido:
    // a mesma conta com a raiz antiga (literal) dá d488fe82…, que era o vetor anterior.
    assert_eq!(
        a1,
        "e22e274e630ccfabd43f7e0caa9e447825e2c505167793bf01d75b337a3ef60e"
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
    let canonica = common::chave_cpf_teste();
    assert!(ChaveCpf::de_texto(&canonica).is_ok());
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

#[test]
#[serial_test::serial]
fn chave_do_ambiente_le_variavel_e_ausente_falha() {
    unsafe { std::env::remove_var(banco::VARIAVEL_CHAVE_CPF) };
    assert!(matches!(
        ChaveCpf::do_ambiente(),
        Err(ErroBanco::ChaveCpfAusente)
    ));
    unsafe { std::env::set_var(banco::VARIAVEL_CHAVE_CPF, common::chave_cpf_teste()) };
    assert!(ChaveCpf::do_ambiente().is_ok());
    unsafe { std::env::remove_var(banco::VARIAVEL_CHAVE_CPF) };
}

#[tokio::test]
async fn preenchimento_protege_linha_legada_e_remove_cpf_em_claro() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    let nome = format!("phati020_cpf_{}", std::process::id());
    common::criar_banco(&base, &nome).await;
    let url = common::url_com_banco(&base, &nome);

    let verificacao = tokio::spawn(async move {
        let pool = banco::conectar(&url).await.unwrap();
        banco::migrar(&pool).await.unwrap();
        common::inserir_pessoa_legada(&pool, CPF_A).await;
        let chave = common::chave_teste();
        let total = banco::proteger_cpfs_existentes(&pool, &chave)
            .await
            .unwrap();
        assert_eq!(total, 1);
        let segunda = banco::proteger_cpfs_existentes(&pool, &chave)
            .await
            .unwrap();
        assert_eq!(segunda, 0, "preenchimento precisa ser idempotente");
        let (legado, busca, cifrado) = common::ler_cpf_protegido(&pool, 1).await;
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
    common::limpar_banco(&base, &nome).await;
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
    common::criar_banco(&base, &nome).await;
    let url = common::url_com_banco(&base, &nome);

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
    common::limpar_banco(&base, &nome).await;
    if let Err(falha) = resultado {
        match falha.try_into_panic() {
            Ok(panico) => std::panic::resume_unwind(panico),
            Err(cancelada) => panic!("verificação do CPF cancelada: {cancelada}"),
        }
    }
}

async fn conferir_linha_protegida(
    pool: &sqlx::PgPool,
    id: i64,
    chave: &ChaveCpf,
    busca: &str,
    cpf: &str,
    cifrado_esperado: Option<&[u8]>,
) {
    let (legado, busca_gravada, cifrado) = common::ler_cpf_protegido(pool, id).await;
    let busca_gravada = busca_gravada.expect("cpf_busca preenchido");
    let cifrado = cifrado.expect("cpf_cifrado preenchido");
    assert_eq!(legado, banco::valor_legado(id));
    assert_eq!(busca_gravada, busca);
    if let Some(esperado) = cifrado_esperado {
        assert_eq!(cifrado, esperado, "cifra existente precisa ser preservada");
    } else {
        assert_eq!(chave.decifrar(&cifrado).unwrap(), cpf);
    }
}

async fn verificar_estados_parciais(pool: &sqlx::PgPool, chave: &ChaveCpf) {
    let busca_a = chave.busca(CPF_A);
    let busca_c = chave.busca(CPF_C);
    let cifrado_a = chave.cifrar(CPF_A).unwrap();
    let cifrado_b = chave.cifrar(CPF_B).unwrap();
    sqlx::query(
        "INSERT INTO app.pessoa (id, cpf, cpf_busca, cpf_cifrado, senha_hash) VALUES
         (1, $1, $2, $3, 'hash'), (2, $4, NULL, $5, 'hash'), (3, $6, $7, NULL, 'hash')",
    )
    .bind(CPF_A)
    .bind(&busca_a)
    .bind(&cifrado_a)
    .bind(CPF_B)
    .bind(&cifrado_b)
    .bind(CPF_C)
    .bind(&busca_c)
    .execute(pool)
    .await
    .unwrap();
    let total = banco::proteger_cpfs_existentes(pool, chave).await.unwrap();
    assert_eq!(total, 3, "as três linhas legadas precisam ser atualizadas");
    let segunda = banco::proteger_cpfs_existentes(pool, chave).await.unwrap();
    assert_eq!(
        segunda, 0,
        "segunda execução parcial precisa ser idempotente"
    );
    conferir_linha_protegida(pool, 1, chave, &busca_a, CPF_A, Some(&cifrado_a)).await;
    conferir_linha_protegida(pool, 2, chave, &chave.busca(CPF_B), CPF_B, Some(&cifrado_b)).await;
    conferir_linha_protegida(pool, 3, chave, &busca_c, CPF_C, None).await;
}

#[tokio::test]
async fn preenchimento_completa_so_o_que_falta_e_atualiza_legado_ainda_em_claro() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    let nome = format!("phati020_cpf_parcial_{}", std::process::id());
    common::criar_banco(&base, &nome).await;
    let url = common::url_com_banco(&base, &nome);
    let chave = common::chave_teste();
    let verificacao = tokio::spawn(async move {
        let pool = banco::conectar(&url).await.unwrap();
        banco::migrar(&pool).await.unwrap();
        verificar_estados_parciais(&pool, &chave).await;
        pool.close().await;
    });
    let resultado = verificacao.await;
    common::limpar_banco(&base, &nome).await;
    if let Err(falha) = resultado {
        match falha.try_into_panic() {
            Ok(panico) => std::panic::resume_unwind(panico),
            Err(cancelada) => panic!("verificação do CPF cancelada: {cancelada}"),
        }
    }
}
