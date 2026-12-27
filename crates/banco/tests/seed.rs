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
        Some(&common::chave_cpf_teste()),
    )
    .await
    .unwrap();
    banco::executar_seed(
        Some("teste"),
        Some("sinteticos"),
        Some(&url),
        Some(&common::chave_cpf_teste()),
    )
    .await
    .unwrap();
    let pool = banco::conectar(&url).await.unwrap();
    let contagens: (i64, i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM app.empresa), (SELECT count(*) FROM app.fazenda), (SELECT count(*) FROM app.feicao), (SELECT count(*) FROM app.valor_atributo)",
    ).fetch_one(&pool).await.unwrap();
    // Empresa 2 e fazenda 3 (de outra empresa, sem concessão) são o caso negativo de acesso dos specs de navegador.
    assert_eq!(contagens, (2, 3, 4, 6));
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
    common::criar_banco(&base, &banco_teste).await;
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
    common::criar_banco(&base, &banco_teste).await;
    let url = common::url_com_banco(&base, &banco_teste);

    let verificacao = tokio::spawn(async move {
        banco::executar_seed(
            Some("teste"),
            Some("sinteticos"),
            Some(&url),
            Some(&common::chave_cpf_teste()),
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
    common::criar_banco(&base, &banco_teste).await;
    let url = common::url_com_banco(&base, &banco_teste);

    let verificacao = tokio::spawn(async move {
        banco::executar_seed(
            Some("teste"),
            Some("sinteticos"),
            Some(&url),
            Some(&common::chave_cpf_teste()),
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

// Repositório público: a lista abaixo guarda só literais sintéticos do seed. Nenhum nome real de cliente,
// fazenda ou pessoa entra aqui. Todo literal de crates/banco/seed/sintetico.sql precisa estar nela; um nome
// fora da lista reprova até ser acrescentado de propósito, em revisão (mutação citada no relatório da T1.5).
const LITERAIS_SINTETICOS: &[&str] = &[
    "%",
    "0",
    "12.5",
    "2026-01-15",
    "32",
    "5.8",
    "Camada Sintetica Dois",
    "Camada Sintetica Sobreposta A",
    "Camada Sintetica Sobreposta B",
    "Camada Sintetica Um",
    "Dado sintetico ausente.",
    "Dado sintetico de teste de layout.",
    "Dado sintetico de teste de sobreposicao.",
    "Empresa Sintetica",
    "Empresa Sintetica Dois",
    "Fazenda Sintetica Dois",
    "Fazenda Sintetica Um",
    "Fonte sintetica",
    "Interpolacao sintetica",
    "Leitura",
    "Levantamento sintetico",
    "Municipio Sintetico",
    "Outro Municipio Sintetico",
    "POINT(-47 -15)",
    "POINT(-48 -16)",
    "POLYGON((-47.05 -15.05,-46.95 -15.05,-46.95 -14.95,-47.05 -14.95,-47.05 -15.05))",
    "POLYGON((-47.1 -15.1,-46.9 -15.1,-46.9 -14.9,-47.1 -14.9,-47.1 -15.1))",
    "Subarea Sintetica Dois",
    "Subarea Sintetica Filha",
    "Subarea Sintetica Neta",
    "Subarea Sintetica Raiz",
    "acidez_solo",
    "app.camada",
    "app.cargo",
    "app.concessao",
    "app.empresa",
    "app.fazenda",
    "app.feicao",
    "app.permissao",
    "app.pessoa",
    "app.sub_area",
    "app.valor_atributo",
    "app.versao_camada",
    "area",
    "campo",
    "declividade",
    "em analise",
    "estimativa",
    "feicao-sintetica-dois",
    "feicao-sintetica-sobreposta-a",
    "feicao-sintetica-sobreposta-b",
    "feicao-sintetica-um",
    "ha",
    "id",
    "medicao",
    "modelo",
    "pH",
    "teor_argila",
    "usuario",
    "ver",
    "ver_tabela_atributos",
    "Ver a tabela de atributos da fazenda, como dado estratégico",
    "Ver o território e seus dados",
    "vigente",
];

// CPF de exemplo público, com dígitos verificadores válidos: não pertence a pessoa real.
const CPFS_SINTETICOS: &[&str] = &["52998224725"];

// Literais entre aspas simples e em dollar quoting `$$...$$` (o seed não usa aspas escapadas). Dollar quoting com tag
// (`$tag$...$tag$`) não é suportado: reprova a varredura em vez de deixar o literal de fora.
fn literais_do_seed(sql: &str) -> Vec<&str> {
    assert!(
        !sql.replace("$$", "").contains('$'),
        "dollar quoting com tag não é suportado pela varredura do seed"
    );
    let mut literais: Vec<&str> = sql.split('\'').skip(1).step_by(2).collect();
    literais.extend(sql.split("$$").skip(1).step_by(2));
    literais
}

fn fora_da_lista<'a>(valores: impl Iterator<Item = &'a str>) -> Vec<String> {
    valores
        .filter(|valor| !LITERAIS_SINTETICOS.contains(valor))
        .map(str::to_owned)
        .collect()
}

// Sequência de 11 ou mais dígitos seguidos: o formato de CPF sem máscara ou com máscara removida.
// Também pega o CPF com máscara (000.000.000-00): janelas de 14 caracteres no formato da máscara.
fn sequencias_longas_de_digitos(texto: &str) -> Vec<String> {
    let mut achados = Vec::new();
    let mut atual = String::new();
    for caractere in texto.chars().chain(std::iter::once(' ')) {
        if caractere.is_ascii_digit() {
            atual.push(caractere);
        } else {
            if atual.len() >= 11 {
                achados.push(std::mem::take(&mut atual));
            }
            atual.clear();
        }
    }
    let caracteres: Vec<char> = texto.chars().collect();
    for janela in caracteres.windows(14) {
        let mascara_cpf = janela.iter().enumerate().all(|(i, c)| match i {
            3 | 7 => *c == '.',
            11 => *c == '-',
            _ => c.is_ascii_digit(),
        });
        if mascara_cpf {
            achados.push(janela.iter().collect());
        }
    }
    achados
}

fn cpf_com_digitos_validos(cpf: &str) -> bool {
    let digitos: Vec<u32> = cpf.chars().filter_map(|c| c.to_digit(10)).collect();
    if cpf.len() != 11 || digitos.len() != 11 || digitos.iter().all(|d| *d == digitos[0]) {
        return false;
    }
    let dv = |n: usize| {
        let soma: u32 = (0..n).map(|i| digitos[i] * (n as u32 + 1 - i as u32)).sum();
        let resto = (soma * 10) % 11;
        if resto == 10 { 0 } else { resto }
    };
    dv(9) == digitos[9] && dv(10) == digitos[10]
}

#[test]
fn seed_arquivo_so_tem_literais_da_lista_sintetica() {
    let sql = include_str!("../seed/sintetico.sql");
    assert!(
        literais_do_seed(sql).contains(&"Empresa Sintetica"),
        "varredura não leu o seed"
    );
    let fora = fora_da_lista(literais_do_seed(sql).into_iter());
    assert!(
        fora.is_empty(),
        "literais fora da lista sintética: {fora:?}"
    );
    // Caso infeliz: um nome fora da lista é apontado (é o que a mutação do seed dispara).
    assert_eq!(
        fora_da_lista(["Nome Fora Da Lista"].into_iter()),
        vec!["Nome Fora Da Lista".to_owned()]
    );
    // Caso negativo: o mesmo nome fora da lista em dollar quoting não pode passar sem ser visto.
    let mutado = sql.replacen("'Empresa Sintetica'", "$$Nome Fora Da Lista$$", 1);
    assert_ne!(mutado, sql, "mutação não aplicou");
    assert_eq!(
        fora_da_lista(literais_do_seed(&mutado).into_iter()),
        vec!["Nome Fora Da Lista".to_owned()]
    );
}

#[test]
fn literais_do_seed_pega_documento_em_dollar_quoting_e_reprova_tag() {
    // Documento de `app.feicao.chave` escrito em dollar quoting entra na varredura (CPF de exemplo, não é de pessoa real).
    let sql = "INSERT INTO app.feicao (chave) VALUES ($$52998224725$$);";
    assert_eq!(
        fora_da_lista(literais_do_seed(sql).into_iter()),
        vec!["52998224725".to_owned()]
    );
    // Tag não suportada reprova a varredura, em vez de ignorar o literal.
    assert!(std::panic::catch_unwind(|| literais_do_seed("SELECT $tag$x$tag$")).is_err());
}

#[test]
fn seed_arquivo_nao_tem_sequencia_de_digitos_de_documento() {
    let sql = include_str!("../seed/sintetico.sql");
    assert!(
        sequencias_longas_de_digitos(sql).is_empty(),
        "sequência de 11+ dígitos no seed"
    );
    assert_eq!(
        sequencias_longas_de_digitos("cpf 52998224725 fim"),
        vec!["52998224725".to_owned()]
    );
    assert_eq!(
        sequencias_longas_de_digitos("-- 529.982.247-25"),
        vec!["529.982.247-25".to_owned()],
        "CPF com máscara passou"
    );
    assert!(sequencias_longas_de_digitos("POINT(-47.05 -15.05) 2026-01-15").is_empty());
}

#[test]
fn cpf_do_seed_e_sintetico_com_digitos_validos() {
    assert!(CPFS_SINTETICOS.contains(&CPF_SINTETICO));
    assert!(cpf_com_digitos_validos(CPF_SINTETICO));
    assert!(
        !cpf_com_digitos_validos("12345678901"),
        "dígitos verificadores errados aceitos"
    );
    assert!(
        !cpf_com_digitos_validos("11111111111"),
        "CPF com dígitos iguais aceito"
    );
}

#[tokio::test]
async fn seed_banco_gravado_so_tem_nomes_da_lista_sintetica() {
    let base = std::env::var("PHATI_TEST_DATABASE_URL").expect("URL sintética do teste");
    let banco_teste = format!("phati020_seed_nomes_{}", std::process::id());
    let admin_url = common::url_com_banco(&base, "postgres");
    common::criar_banco(&base, &banco_teste).await;
    let url = common::url_com_banco(&base, &banco_teste);

    let verificacao = tokio::spawn(async move {
        banco::executar_seed(
            Some("teste"),
            Some("sinteticos"),
            Some(&url),
            Some(&common::chave_cpf_teste()),
        )
        .await
        .unwrap();
        let pool = banco::conectar(&url).await.unwrap();
        let nomes: Vec<Option<String>> = sqlx::query_scalar(
            "SELECT nome FROM app.empresa UNION ALL SELECT nome FROM app.fazenda \
             UNION ALL SELECT municipio FROM app.fazenda UNION ALL SELECT nome FROM app.sub_area \
             UNION ALL SELECT nome FROM app.camada UNION ALL SELECT nome FROM app.cargo",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        pool.close().await;
        nomes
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
    let nomes = match resultado {
        Ok(valor) => valor,
        Err(falha) => match falha.try_into_panic() {
            Ok(panico) => std::panic::resume_unwind(panico),
            Err(cancelada) => panic!("verificação do seed cancelada: {cancelada}"),
        },
    };
    let nomes: Vec<String> = nomes.into_iter().flatten().collect();
    assert!(
        nomes.len() >= 10,
        "poucos nomes lidos do banco: {}",
        nomes.len()
    );
    let fora = fora_da_lista(nomes.iter().map(String::as_str));
    assert!(
        fora.is_empty(),
        "nomes gravados fora da lista sintética: {fora:?}"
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
