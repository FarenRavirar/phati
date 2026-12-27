// Spec 021 Fase 2, T2.1 (fatia 1): acervo de fábrica na criação de empresa. `criar_empresa_com_titular` chama
// `app.carregar_acervo_de_fabrica` (migração 0017) na mesma transação: 6 tipos de estudo com as camadas esperadas, 12
// regras (9 padrões pessoais, 2 fechamentos e 1 presença), o esquema v1 da MAT (com a marca `titularidade`) e o da AEF.
// Paridade com o Django (`servidor/territorio/cadastro.py:87-91`, `catalogo/modelo_acervo.py`,
// `catalogo/padroes_pessoais.py`, `catalogo/esquema.py`). Dados sintéticos; banco descartável (common::banco).
//
// Cada caminho infeliz compara o efeito: sem autoridade, empresa inexistente e falha da carga não deixam nada gravado.
mod common;

use banco::empresa::{EmpresaCriada, ErroCriarEmpresa, criar_empresa_com_titular};
use sqlx::PgPool;

const PLATAFORMA: i64 = 2701;
// Pessoa 30 da semente de `common::inserir_catalogo`: Administrador de empresa 10, sem a plataforma.
const ADMIN_DE_EMPRESA: i64 = 30;

// Tipos de estudo e siglas, na ordem de `TIPOS` (Django `modelo_acervo.py`): 6 tipos, 39 camadas.
const TEMAS: [(&str, &[&str]); 6] = [
    (
        "Cadastro Documental e Fundiário",
        &["APR", "GP", "MAT", "SIGEF", "SNCI"],
    ),
    (
        "Uso e Ocupação do Solo",
        &[
            "SERV",
            "HID",
            "APP",
            "ARLR",
            "ARLS",
            "ARLC",
            "AVR",
            "AEF",
            "AEF Aberta",
            "ARD",
            "AUA Consolidada",
            "AUA Antropizada",
            "TALH",
            "AUA",
        ],
    ),
    (
        "Infraestrutura",
        &[
            "SEDE", "APOI", "TORR", "PLUV", "CASC", "CALC", "EROS", "PEDR", "ESTR",
        ],
    ),
    (
        "Caracterização Topográfica",
        &["CURV", "HIPS", "DECL", "MDE", "ESCO"],
    ),
    ("Estudos Geoestatísticos", &["PAMO", "KRIG", "ARGI"]),
    ("Prevenção e Combate a Incêndios", &["ZRIN", "CAGU", "SFVI"]),
];

// Códigos das 12 regras de fábrica: 9 `classificacao` (`pessoal_*`), 2 `fechamento` e 1 `presenca`.
const REGRAS: [&str; 12] = [
    "aef_fechamento",
    "area_util_fechamento",
    "presenca_obrigatorias",
    "pessoal_cnpj",
    "pessoal_cpf",
    "pessoal_e_mail",
    "pessoal_email",
    "pessoal_endereco_pessoal",
    "pessoal_proprietario",
    "pessoal_rg",
    "pessoal_telefone",
    "pessoal_titular",
];

// Atributos do esquema v1 da MAT e da AEF, na ordem do Django (`ATRIBUTOS_MAT`, `ATRIBUTOS_AEF`).
const ATRIBUTOS_MAT: [&str; 21] = [
    "id_interno",
    "numero_matricula",
    "cartorio",
    "cns",
    "municipio",
    "uf",
    "titularidade",
    "area_registral",
    "area_espacial",
    "situacao_registral",
    "sistema",
    "codigo_parcela",
    "area_certificada",
    "situacao_certificacao",
    "data_consulta",
    "fonte",
    "origem",
    "revisao_geometria",
    "matricula_antecessora",
    "matricula_sucessora",
    "observacoes",
];
const ATRIBUTOS_AEF: [&str; 5] = [
    "processo",
    "orgao_emissor",
    "data_emissao",
    "validade",
    "condicionantes",
];

// Execuções repetidas reaproveitam o banco de teste: nome e CPF saem únicos por execução.
fn nanos() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos()
}

fn unico(prefixo: &str) -> String {
    format!("{prefixo} {}", nanos())
}

fn cpf_unico() -> String {
    cpf_valido(&format!("{:09}", nanos() % 1_000_000_000))
}

// CPF válido de 11 dígitos a partir de 9 dígitos-base (sintético): calcula os dois verificadores.
fn cpf_valido(base: &str) -> String {
    let digitos: Vec<u32> = base.bytes().map(|b| u32::from(b - b'0')).collect();
    let verificador = |itens: &[u32], peso_inicial: u32| {
        let soma: u32 = itens
            .iter()
            .enumerate()
            .map(|(i, d)| d * (peso_inicial - i as u32))
            .sum();
        let resto = (soma * 10) % 11;
        if resto == 10 { 0 } else { resto }
    };
    let primeiro = verificador(&digitos, 10);
    let mut completos = digitos.clone();
    completos.push(primeiro);
    let segundo = verificador(&completos, 11);
    format!("{base}{primeiro}{segundo}")
}

async fn criar_com(
    pool: &PgPool,
    segredo: &[u8],
    solicitante: i64,
    nome: &str,
    cpf: &str,
) -> Result<EmpresaCriada, ErroCriarEmpresa> {
    let chave = common::chave_teste();
    let busca = chave.busca(cpf);
    let cifrado = chave.cifrar(cpf).unwrap();
    let hash_segredo = banco::sha256_hex(format!("{nome}{cpf}").as_bytes());
    let nova = banco::empresa::NovaEmpresa {
        nome,
        nome_titular: "Titular Sintetico",
        email_titular: "titular@exemplo.test",
        cpf_busca: &busca,
        cpf_cifrado: &cifrado,
        hash_segredo: &hash_segredo,
    };
    criar_empresa_com_titular(pool, solicitante, &nova, segredo).await
}

async fn pessoa(pool: &PgPool, id: i64, plataforma: bool) {
    sqlx::query(
        "INSERT INTO app.pessoa (id, cpf, senha_hash, administrador_plataforma, ativo)
         VALUES ($1, $2, 'hash-sintetico', $3, true) ON CONFLICT DO NOTHING",
    )
    .bind(id)
    .bind(format!("removido:{id}"))
    .bind(plataforma)
    .execute(pool)
    .await
    .unwrap();
}

// Chama a carga de fábrica com o contexto assinado da pessoa, como a camada web faria (escopo calculado pelo banco).
async fn carregar_como(
    pool: &PgPool,
    pessoa: i64,
    segredo: &[u8],
    empresa: i64,
) -> Result<(), sqlx::Error> {
    let escopo = banco::escopo_da_pessoa(pool, pessoa, segredo)
        .await
        .map_err(|e| sqlx::Error::Protocol(e.to_string()))?;
    let mut tx = banco::transacao_com_contexto(
        pool,
        pessoa,
        &escopo.plataforma,
        &escopo.empresas,
        &escopo.empresas_de_fazendas,
        &escopo.fazendas,
        segredo,
    )
    .await
    .map_err(|e| sqlx::Error::Protocol(e.to_string()))?;
    sqlx::query("SELECT app.carregar_acervo_de_fabrica($1)")
        .bind(empresa)
        .execute(&mut *tx)
        .await?;
    tx.commit().await
}

fn codigo(erro: &sqlx::Error) -> Option<String> {
    erro.as_database_error()
        .and_then(|e| e.code().map(|c| c.into_owned()))
}

// Contagens do acervo da empresa: temas, camadas, regras, esquemas, atributos e marcas.
async fn contagens(pool: &PgPool, empresa: i64) -> (i64, i64, i64, i64, i64, i64) {
    sqlx::query_as(
        "SELECT
           (SELECT count(*) FROM app.tema WHERE empresa_id = $1),
           (SELECT count(*) FROM app.camada_esperada WHERE empresa_id = $1),
           (SELECT count(*) FROM app.regra WHERE empresa_id = $1),
           (SELECT count(*) FROM app.esquema_camada WHERE empresa_id = $1),
           (SELECT count(*) FROM app.atributo_esperado WHERE empresa_id = $1),
           (SELECT count(*) FROM app.marca_atributo WHERE empresa_id = $1)",
    )
    .bind(empresa)
    .fetch_one(pool)
    .await
    .unwrap()
}

// Atributos de uma camada, em ordem, pela sigla (a MAT e a AEF têm um esquema cada na empresa).
async fn atributos_da_camada(pool: &PgPool, empresa: i64, sigla: &str) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT a.nome FROM app.atributo_esperado a
           JOIN app.esquema_camada e ON e.id = a.esquema_id
           JOIN app.camada_esperada c ON c.id = e.camada_esperada_id
          WHERE c.empresa_id = $1 AND c.sigla = $2 AND e.versao = 1
          ORDER BY a.ordem",
    )
    .bind(empresa)
    .bind(sigla)
    .fetch_all(pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn empresa_nova_nasce_com_o_acervo_de_fabrica_do_django() {
    let pool = common::banco().await;
    let segredo = common::segredo(&pool).await;
    pessoa(&pool, PLATAFORMA, true).await;
    let nome = unico("Empresa Acervo Sintetica");

    let criada = criar_com(&pool, &segredo, PLATAFORMA, &nome, &cpf_unico())
        .await
        .expect("plataforma cria a empresa com o acervo");
    let empresa = criada.empresa_id;

    conferir_temas_e_camadas(pool.clone(), empresa).await;
    conferir_regras(pool.clone(), empresa).await;
    conferir_esquemas_e_marca(pool.clone(), empresa).await;
    assert_eq!(contagens(&pool, empresa).await, (6, 39, 12, 2, 26, 1));
}

// Temas do acervo e camadas de cada tema, em ordem de cadastro, com as duas ordens iguais à posição.
async fn conferir_temas_e_camadas(pool: PgPool, empresa: i64) {
    let temas: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM app.tema WHERE empresa_id = $1 AND arquivada_em IS NULL",
    )
    .bind(empresa)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(temas, 6, "6 tipos de estudo");

    // Camadas por tema, em ordem de cadastro, com ordem_cadastro = ordem_desenho = posição 1..n.
    for (tema, siglas) in TEMAS {
        let linhas: Vec<(String, i32, i32)> = sqlx::query_as(
            "SELECT c.sigla, c.ordem_cadastro, c.ordem_desenho
               FROM app.camada_esperada c JOIN app.tema t ON t.id = c.tema_id
              WHERE c.empresa_id = $1 AND t.nome = $2 AND c.arquivada_em IS NULL
              ORDER BY c.ordem_cadastro",
        )
        .bind(empresa)
        .bind(tema)
        .fetch_all(&pool)
        .await
        .unwrap();
        let ordens: Vec<i32> = (1..=siglas.len() as i32).collect();
        let lidas: Vec<&str> = linhas.iter().map(|(s, _, _)| s.as_str()).collect();
        assert_eq!(lidas, siglas, "siglas de {tema} em ordem");
        assert_eq!(
            linhas.iter().map(|(_, o, _)| *o).collect::<Vec<_>>(),
            ordens,
            "ordem_cadastro de {tema}"
        );
        assert_eq!(
            linhas.iter().map(|(_, _, d)| *d).collect::<Vec<_>>(),
            ordens,
            "ordem_desenho de {tema}"
        );
    }
}

// Regras de fábrica: códigos, parâmetros por valor e a contagem por tipo.
async fn conferir_regras(pool: PgPool, empresa: i64) {
    let mut codigos: Vec<String> =
        sqlx::query_scalar("SELECT codigo FROM app.regra WHERE empresa_id = $1 ORDER BY codigo")
            .bind(empresa)
            .fetch_all(&pool)
            .await
            .unwrap();
    let mut esperados: Vec<String> = REGRAS.iter().map(|c| (*c).to_owned()).collect();
    esperados.sort();
    codigos.sort();
    assert_eq!(codigos, esperados, "12 regras de fábrica");

    // Parâmetros conferidos por valor: o padrão pessoal e os dois fechamentos.
    for (codigo, parametros) in [
        ("pessoal_cpf", r#"{"padrao":"cpf"}"#),
        ("pessoal_e_mail", r#"{"padrao":"e mail"}"#),
        (
            "aef_fechamento",
            r#"{"alvo":"AEF","soma":["AEF Aberta","ARD"],"classes":["AEF Aberta","ARD"]}"#,
        ),
        (
            "area_util_fechamento",
            r#"{"alvo":["AUA Consolidada","AUA Antropizada"],"soma":["TALH","AUA"],"classes":["AUA Consolidada","AUA Antropizada","TALH","AUA"]}"#,
        ),
        ("presenca_obrigatorias", "{}"),
    ] {
        let igual: bool = sqlx::query_scalar(
            "SELECT parametros = $3::text::jsonb FROM app.regra
              WHERE empresa_id = $1 AND codigo = $2 AND versao = 1",
        )
        .bind(empresa)
        .bind(codigo)
        .bind(parametros)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(igual, "parametros de {codigo}");
    }
    let tipos: (i64, i64, i64) = sqlx::query_as(
        "SELECT
           count(*) FILTER (WHERE tipo = 'classificacao' AND severidade IS NULL),
           count(*) FILTER (WHERE tipo = 'fechamento' AND severidade = 'alerta_de_regra'),
           count(*) FILTER (WHERE tipo = 'presenca' AND severidade = 'alerta_de_regra')
           FROM app.regra WHERE empresa_id = $1",
    )
    .bind(empresa)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        tipos,
        (9, 2, 1),
        "9 padrões pessoais sem severidade, 2 fechamentos e 1 presença"
    );
}

// Esquemas v1 da MAT e da AEF, com o domínio de `sistema` e a marca `titularidade`.
async fn conferir_esquemas_e_marca(pool: PgPool, empresa: i64) {
    assert_eq!(
        atributos_da_camada(&pool, empresa, "MAT").await,
        ATRIBUTOS_MAT,
        "MAT com 21 atributos na ordem"
    );
    let dominio_sistema: bool = sqlx::query_scalar(
        "SELECT a.dominio = '[\"SIGEF\",\"SNCI\"]'::jsonb FROM app.atributo_esperado a
           JOIN app.esquema_camada e ON e.id = a.esquema_id
           JOIN app.camada_esperada c ON c.id = e.camada_esperada_id
          WHERE c.empresa_id = $1 AND c.sigla = 'MAT' AND a.nome = 'sistema'",
    )
    .bind(empresa)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(dominio_sistema, "sistema com domínio SIGEF e SNCI");

    assert_eq!(
        atributos_da_camada(&pool, empresa, "AEF").await,
        ATRIBUTOS_AEF,
        "AEF com 5 atributos na ordem"
    );

    let marcas: Vec<(String, bool)> = sqlx::query_as(
        "SELECT cd.chave, m.rotulo_do_mapa FROM app.marca_atributo m
           JOIN app.categoria_dado cd ON cd.id = m.categoria_dado_id
          WHERE m.empresa_id = $1 AND m.nome = 'titularidade'",
    )
    .bind(empresa)
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(
        marcas,
        vec![("pessoal".to_owned(), false)],
        "uma marca titularidade apontando para a categoria de chave pessoal"
    );
}

#[tokio::test]
async fn segunda_empresa_nao_altera_nem_duplica_a_primeira() {
    let pool = common::banco().await;
    let segredo = common::segredo(&pool).await;
    pessoa(&pool, PLATAFORMA, true).await;
    let primeira = criar_com(
        &pool,
        &segredo,
        PLATAFORMA,
        &unico("Empresa Iso A"),
        &cpf_unico(),
    )
    .await
    .expect("primeira empresa")
    .empresa_id;
    let antes = contagens(&pool, primeira).await;

    let segunda = criar_com(
        &pool,
        &segredo,
        PLATAFORMA,
        &unico("Empresa Iso B"),
        &cpf_unico(),
    )
    .await
    .expect("segunda empresa")
    .empresa_id;

    assert_eq!(
        contagens(&pool, primeira).await,
        antes,
        "a primeira não muda"
    );
    assert_eq!(
        contagens(&pool, segunda).await,
        (6, 39, 12, 2, 26, 1),
        "a segunda tem o acervo completo"
    );
}

#[tokio::test]
async fn carga_chamada_de_novo_como_plataforma_nao_muda_a_contagem() {
    let pool = common::banco().await;
    let segredo = common::segredo(&pool).await;
    pessoa(&pool, PLATAFORMA, true).await;
    let empresa = criar_com(
        &pool,
        &segredo,
        PLATAFORMA,
        &unico("Empresa Idem"),
        &cpf_unico(),
    )
    .await
    .expect("empresa criada")
    .empresa_id;
    let antes = contagens(&pool, empresa).await;

    carregar_como(&pool, PLATAFORMA, &segredo, empresa)
        .await
        .expect("segunda chamada como plataforma");

    assert_eq!(
        contagens(&pool, empresa).await,
        antes,
        "idempotente: nada duplicado"
    );
    assert_eq!(antes, (6, 39, 12, 2, 26, 1));
}

#[tokio::test]
async fn sem_contexto_ou_administrador_de_empresa_nao_grava_acervo() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    let segredo = common::segredo(&pool).await;
    // Empresa sem acervo: criada direto como superusuário de teste, para o caminho negado não ter o que ver.
    let empresa: i64 =
        sqlx::query_scalar("INSERT INTO app.empresa (nome) VALUES ($1) RETURNING id")
            .bind(unico("Empresa Sem Acervo"))
            .fetch_one(&pool)
            .await
            .unwrap();

    // Sem contexto assinado: o papel app não tem autoridade de plataforma.
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let sem_contexto = sqlx::query("SELECT app.carregar_acervo_de_fabrica($1)")
        .bind(empresa)
        .execute(&mut *tx)
        .await
        .expect_err("sem contexto recusa");
    assert_eq!(codigo(&sem_contexto), Some("42501".to_owned()));
    drop(tx);

    // Administrador de empresa (pessoa 30): autoridade só de plataforma cria acervo.
    let admin = carregar_como(&pool, ADMIN_DE_EMPRESA, &segredo, empresa)
        .await
        .expect_err("administrador de empresa recusado");
    assert_eq!(codigo(&admin), Some("42501".to_owned()));

    // Empresa inexistente, como plataforma: falha de chave estrangeira e nada gravado.
    let inexistente = carregar_como(&pool, PLATAFORMA, &segredo, i64::MAX)
        .await
        .expect_err("empresa inexistente recusada");
    assert!(inexistente.as_database_error().is_some(), "erro do banco");

    assert_eq!(
        contagens(&pool, empresa).await,
        (0, 0, 0, 0, 0, 0),
        "nada gravado"
    );
}

#[tokio::test]
async fn falha_na_carga_do_acervo_nao_deixa_empresa_nem_auditoria() {
    // Banco próprio: a função é substituída só aqui, para forçar a falha sem afetar os outros testes.
    let base = std::env::var("PHATI_TEST_DATABASE_URL")
        .expect("PHATI_TEST_DATABASE_URL exclusiva exigida para teste de banco descartável");
    let nome = format!("acervo_atomico_{}", std::process::id());
    common::criar_banco(&base, &nome).await;
    let pool = banco::conectar(&common::url_com_banco(&base, &nome))
        .await
        .unwrap();
    common::provisionar_papeis(&pool).await;
    banco::migrar(&pool).await.unwrap();
    sqlx::query(
        "INSERT INTO app.rls_segredo (segredo) VALUES (gen_random_bytes(32)) ON CONFLICT DO NOTHING",
    )
    .execute(&pool)
    .await
    .unwrap();
    let segredo = common::segredo(&pool).await;
    pessoa(&pool, PLATAFORMA, true).await;
    sqlx::raw_sql(
        "CREATE OR REPLACE FUNCTION app.carregar_acervo_de_fabrica(empresa bigint) RETURNS void
         LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'carga do acervo falhou (teste)' USING ERRCODE = 'XX000'; END $$",
    )
    .execute(&pool)
    .await
    .unwrap();

    let nome_empresa = unico("Empresa Atomica");
    let resultado = criar_com(&pool, &segredo, PLATAFORMA, &nome_empresa, &cpf_unico()).await;
    assert!(
        matches!(resultado, Err(ErroCriarEmpresa::Banco(_))),
        "a falha da carga chega como erro do banco"
    );
    let empresas: i64 = sqlx::query_scalar("SELECT count(*) FROM app.empresa WHERE nome = $1")
        .bind(&nome_empresa)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(empresas, 0, "sem empresa: a transação inteira voltou");
    let auditoria: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM app.evento_auditoria WHERE acao = 'empresa_criada' AND pessoa_id = $1",
    )
    .bind(PLATAFORMA)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(auditoria, 0, "sem auditoria de criação");

    pool.close().await;
    let admin = banco::conectar(&common::url_com_banco(&base, "postgres"))
        .await
        .unwrap();
    common::descartar_banco(&admin, &nome).await;
    admin.close().await;
}
