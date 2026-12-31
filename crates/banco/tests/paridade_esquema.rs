// Spec 020 T5.12 (R33, R2, R14, R20): a migração 0003 cria as tabelas de paridade com FORCE RLS,
// política por escopo e CHECKs. Dados sintéticos; o banco é descartável (common::banco).
mod common;

use sqlx::{AssertSqlSafe, PgPool};

// Tabelas de escopo de empresa ou fazenda, criadas pela 0003. Todas com coluna `empresa_id`.
const TABELAS_ESCOPO: [&str; 11] = [
    "convite",
    "tema",
    "estudo",
    "camada_esperada",
    "regra",
    "marca_atributo",
    "esquema_camada",
    "atributo_esperado",
    "categoria_documento",
    "documento",
    "envio_camada",
];
// Tabelas da pessoa (própria ou plataforma): coluna `pessoa_id`.
const TABELAS_PESSOA: [&str; 2] = ["pedido_redefinicao", "uso_acao"];
// Origem da importação: só plataforma, sem coluna de escopo.
const TABELA_PLATAFORMA: &str = "importacao_origem";

fn codigo_erro(resultado: Result<sqlx::postgres::PgQueryResult, sqlx::Error>) -> String {
    match resultado {
        Ok(_) => panic!("esperava erro e a inserção passou"),
        Err(erro) => codigo_de(erro),
    }
}

fn codigo_de(erro: sqlx::Error) -> String {
    erro.as_database_error()
        .and_then(|e| e.code().map(|c| c.to_string()))
        .unwrap_or_else(|| format!("sem código: {erro}"))
}

async fn inserir_tema(pool: &PgPool, empresa: i64) -> i64 {
    sqlx::query_scalar(
        "INSERT INTO app.tema (empresa_id, nome) VALUES ($1, 'Tema sintetico ' || gen_random_uuid()::text) RETURNING id",
    )
    .bind(empresa)
    .fetch_one(pool)
    .await
    .unwrap()
}

// Só o teste concede leitura ao papel app, dentro da própria transação (GRANT é transacional: o rollback desfaz).
// Assim o grant não vaza para outros testes do banco compartilhado. A política de linha é o que se mede; a produção
// não concede (ver `papel_app_sem_grant_nas_tabelas_sem_rota`).
async fn conceder_leitura_de_teste(tx: &mut sqlx::Transaction<'_, sqlx::Postgres>, tabela: &str) {
    sqlx::query(AssertSqlSafe(format!(
        "GRANT SELECT ON app.{tabela} TO app"
    )))
    .execute(&mut **tx)
    .await
    .unwrap();
}

// Conta linhas da tabela com o escopo de `pessoa` (plataforma ou empresa/fazenda), como papel app.
struct Alcance<'a> {
    plataforma: &'a str,
    empresas: &'a str,
    fazendas: &'a str,
}

async fn contar_com_escopo(
    pool: &PgPool,
    pessoa: i64,
    alcance: Alcance<'_>,
    tabela: &str,
    coluna: &str,
    valor: i64,
) -> i64 {
    let segredo = common::segredo(pool).await;
    let mut tx = banco::transacao_com_contexto(
        pool,
        pessoa,
        alcance.plataforma,
        alcance.empresas,
        alcance.empresas,
        alcance.fazendas,
        &segredo,
    )
    .await
    .unwrap();
    conceder_leitura_de_teste(&mut tx, tabela).await;
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let total: i64 = sqlx::query_scalar(AssertSqlSafe(format!(
        "SELECT count(*) FROM app.{tabela} WHERE {coluna} = $1"
    )))
    .bind(valor)
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    // Rollback: o GRANT de teste some com a transação.
    tx.rollback().await.unwrap();
    total
}

#[tokio::test]
async fn tabelas_novas_tem_force_rls_e_dono_phati_migracao() {
    let pool = common::banco().await;
    let todas: Vec<&str> = TABELAS_ESCOPO
        .iter()
        .chain(TABELAS_PESSOA.iter())
        .copied()
        .chain([TABELA_PLATAFORMA])
        .collect();
    let com_force: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'app' AND c.relname = ANY($1) AND c.relforcerowsecurity AND c.relrowsecurity",
    )
    .bind(&todas)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        com_force, 14,
        "toda tabela nova precisa de FORCE e ENABLE RLS"
    );
    let dono_certo: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'app' AND c.relname = ANY($1) AND pg_get_userbyid(c.relowner) = 'phati_migracao'",
    )
    .bind(&todas)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(dono_certo, 14);
}

// Sem rota que leia as tabelas novas, o papel app não recebe SELECT (42501: negado, não vazio). Mutação: um GRANT
// SELECT de volta em `documento` faz este teste falhar.
#[tokio::test]
async fn papel_app_sem_grant_nas_tabelas_sem_rota() {
    let pool = common::banco().await;
    let todas: Vec<&str> = TABELAS_ESCOPO
        .iter()
        .chain(TABELAS_PESSOA.iter())
        .copied()
        .chain([TABELA_PLATAFORMA])
        .collect();
    // `pedido_redefinicao` tem rota desde a 0009 (esqueci e redefinir a senha): o papel `app` lê só com o contexto
    // da própria pessoa, com RLS. Essa prova fica em `crates/web/tests/redefinicao_envio.rs`, fora desta lista.
    // `envio_camada` tem rota desde a 0028 (lista de pendências): o GRANT é por coluna, provado em
    // `app_le_envio_camada_so_nas_colunas_da_lista` abaixo.
    for tabela in todas
        .into_iter()
        .filter(|tabela| !matches!(*tabela, "pedido_redefinicao" | "envio_camada"))
    {
        let mut conn = pool.acquire().await.unwrap();
        sqlx::query("SET ROLE app")
            .execute(&mut *conn)
            .await
            .unwrap();
        let negada = sqlx::query_scalar::<_, i64>(AssertSqlSafe(format!(
            "SELECT count(*) FROM app.{tabela}"
        )))
        .fetch_one(&mut *conn)
        .await
        .unwrap_err();
        assert_eq!(codigo_de(negada), "42501", "app não pode ler {tabela}");
        sqlx::query("RESET ROLE").execute(&mut *conn).await.unwrap();
    }
}

// Spec 023 R9 (migração 0028): o papel `app` lê `app.envio_camada` só nas colunas que a lista usa. Caminho do arquivo
// temporário e hash ficam negados (42501), mesmo com a tabela liberada por coluna. Mutação: um GRANT de tabela inteira
// faz a segunda parte falhar.
#[tokio::test]
async fn app_le_envio_camada_so_nas_colunas_da_lista() {
    let pool = common::banco().await;
    // Linha semeada: sem ela o zero seria tabela vazia, não RLS; e o controle positivo prova que a linha existe.
    let envio: i64 = sqlx::query_scalar(
        "INSERT INTO app.envio_camada (criado_por_id, empresa_id, fazenda_id, arquivo_temporario, hash_original, expira_em)
         VALUES (30, 10, 20, 'tmp/semeado', repeat('a', 64), now() + interval '1 day') RETURNING id",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    let total_sem_rls: i64 =
        sqlx::query_scalar("SELECT count(*) FROM app.envio_camada WHERE id = $1")
            .bind(envio)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(
        total_sem_rls, 1,
        "controle positivo: a linha existe no banco"
    );

    let mut conn = pool.acquire().await.unwrap();
    sqlx::query("SET ROLE app")
        .execute(&mut *conn)
        .await
        .unwrap();
    let lista: i64 = sqlx::query_scalar("SELECT count(publico_id) FROM app.envio_camada")
        .fetch_one(&mut *conn)
        .await
        .unwrap();
    assert_eq!(
        lista, 0,
        "sem contexto, a RLS de envio_camada devolve zero linhas mesmo com linha semeada"
    );
    for coluna in ["arquivo_temporario", "hash_original"] {
        let negada = sqlx::query_scalar::<_, String>(AssertSqlSafe(format!(
            "SELECT {coluna} FROM app.envio_camada"
        )))
        .fetch_all(&mut *conn)
        .await
        .unwrap_err();
        assert_eq!(codigo_de(negada), "42501", "app não pode ler {coluna}");
    }
    sqlx::query("RESET ROLE").execute(&mut *conn).await.unwrap();
    sqlx::query("DELETE FROM app.envio_camada WHERE id = $1")
        .bind(envio)
        .execute(&pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn contexto_da_empresa_ve_tema_e_sem_escopo_nao_ve() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    inserir_tema(&pool, 10).await;
    let segredo = common::segredo(&pool).await;

    // Caminho feliz: contexto da empresa 10 com concessão de leitura vê o tema.
    let mut tx = banco::transacao_com_contexto(&pool, 30, "", "10", "10", "20", &segredo)
        .await
        .unwrap();
    conceder_leitura_de_teste(&mut tx, "tema").await;
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let visiveis: i64 = sqlx::query_scalar("SELECT count(*) FROM app.tema")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert!(visiveis >= 1, "contexto da empresa deveria ver o tema");
    tx.rollback().await.unwrap();

    // Caminho infeliz: contexto sem empresa devolve zero linhas, sem erro.
    let mut tx = banco::transacao_com_contexto(&pool, 30, "", "", "", "", &segredo)
        .await
        .unwrap();
    conceder_leitura_de_teste(&mut tx, "tema").await;
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let sem_escopo: i64 = sqlx::query_scalar("SELECT count(*) FROM app.tema")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(sem_escopo, 0);
    tx.rollback().await.unwrap();
}

// Cada tabela nova com linha de outra empresa (e de outra pessoa, nas de pessoa): a pessoa da empresa 10 não vê.
// Controle positivo: a mesma linha aparece para o dono do escopo (plataforma ou a própria pessoa), senão o zero
// seria só linha que não entrou. Sem dado real: CPF e nomes são UUIDs gerados aqui.
#[tokio::test]
async fn negativo_entre_empresas_e_pessoas_em_todas_as_tabelas_novas() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    let (eo, fo, po, co, cdo) = semear_outra_empresa(&pool).await;
    let linhas = inserir_linhas_novas(&pool, eo, fo, po, co, cdo).await;
    let admin = administrador_de_teste(&pool).await;
    for tabela in TABELAS_ESCOPO {
        assert!(
            linhas.de(tabela) >= 1,
            "{tabela}: linha de outra empresa não foi inserida"
        );
        negar_por_empresa(&pool, admin, eo, tabela).await;
    }
    for tabela in TABELAS_PESSOA {
        negar_por_pessoa(&pool, admin, po, tabela).await;
    }
    // Importação: sem plataforma, zero; a plataforma enxerga a linha de teste gravada.
    let sem_plataforma = contar_com_escopo(
        &pool,
        30,
        Alcance {
            plataforma: "",
            empresas: "10",
            fazendas: "20",
        },
        TABELA_PLATAFORMA,
        "destino_id",
        linhas.origem,
    )
    .await;
    assert_eq!(sem_plataforma, 0, "importação visível sem plataforma");
    let com_plataforma = contar_com_escopo(
        &pool,
        admin,
        Alcance {
            plataforma: "1",
            empresas: "",
            fazendas: "",
        },
        TABELA_PLATAFORMA,
        "destino_id",
        linhas.origem,
    )
    .await;
    assert!(
        com_plataforma >= 1,
        "importação sem linha para a plataforma"
    );
}

// Pessoa 30 da empresa 10 (concessão de leitura, fazenda 20) não vê a linha da outra empresa; o administrador vê.
async fn negar_por_empresa(pool: &PgPool, admin: i64, eo: i64, tabela: &str) {
    let negativo = contar_com_escopo(
        pool,
        30,
        Alcance {
            plataforma: "",
            empresas: "10",
            fazendas: "20",
        },
        tabela,
        "empresa_id",
        eo,
    )
    .await;
    assert_eq!(
        negativo, 0,
        "{tabela}: pessoa da empresa 10 viu linha da outra empresa"
    );
    let positivo = contar_com_escopo(
        pool,
        admin,
        Alcance {
            plataforma: "1",
            empresas: "",
            fazendas: "",
        },
        tabela,
        "empresa_id",
        eo,
    )
    .await;
    assert!(
        positivo >= 1,
        "{tabela}: controle positivo da plataforma sem a linha"
    );
}

// Linha da pessoa `po` (outra empresa): a pessoa 30 não vê; o administrador vê.
async fn negar_por_pessoa(pool: &PgPool, admin: i64, po: i64, tabela: &str) {
    let negativo = contar_com_escopo(
        pool,
        30,
        Alcance {
            plataforma: "",
            empresas: "10",
            fazendas: "20",
        },
        tabela,
        "pessoa_id",
        po,
    )
    .await;
    assert_eq!(negativo, 0, "{tabela}: pessoa 30 viu linha de outra pessoa");
    let positivo = contar_com_escopo(
        pool,
        admin,
        Alcance {
            plataforma: "1",
            empresas: "",
            fazendas: "",
        },
        tabela,
        "pessoa_id",
        po,
    )
    .await;
    assert!(
        positivo >= 1,
        "{tabela}: controle positivo da plataforma sem a linha"
    );
}

struct LinhasOutraEmpresa {
    convite: i64,
    tema: i64,
    estudo: i64,
    camada_esperada: i64,
    regra: i64,
    marca_atributo: i64,
    esquema_camada: i64,
    atributo_esperado: i64,
    categoria_documento: i64,
    documento: i64,
    envio_camada: i64,
    origem: i64,
}

impl LinhasOutraEmpresa {
    // Id da linha de teste inserida nesta tabela (>= 1 quando a linha existe).
    fn de(&self, tabela: &str) -> i64 {
        match tabela {
            "convite" => self.convite,
            "tema" => self.tema,
            "estudo" => self.estudo,
            "camada_esperada" => self.camada_esperada,
            "regra" => self.regra,
            "marca_atributo" => self.marca_atributo,
            "esquema_camada" => self.esquema_camada,
            "atributo_esperado" => self.atributo_esperado,
            "categoria_documento" => self.categoria_documento,
            "documento" => self.documento,
            "envio_camada" => self.envio_camada,
            outra => panic!("tabela sem linha de teste: {outra}"),
        }
    }
}

// Administrador de plataforma sintético (a flag fica no banco; o contexto de plataforma só vale com ela).
async fn administrador_de_teste(pool: &PgPool) -> i64 {
    sqlx::query_scalar(
        "INSERT INTO app.pessoa (cpf, cpf_busca, senha_hash, administrador_plataforma) VALUES (gen_random_uuid()::text, gen_random_uuid()::text, 'hash', true) RETURNING id",
    )
    .fetch_one(pool)
    .await
    .unwrap()
}

// Empresa, fazenda, pessoa, cargo e categoria de dado de uma empresa outra (ids gerados pelo banco).
async fn semear_outra_empresa(pool: &PgPool) -> (i64, i64, i64, i64, i64) {
    let eo: i64 = sqlx::query_scalar("INSERT INTO app.empresa (nome) VALUES ('Empresa outra ' || gen_random_uuid()::text) RETURNING id")
        .fetch_one(pool)
        .await
        .unwrap();
    let fo: i64 = sqlx::query_scalar(
        "INSERT INTO app.fazenda (empresa_id, nome) VALUES ($1, 'Fazenda outra') RETURNING id",
    )
    .bind(eo)
    .fetch_one(pool)
    .await
    .unwrap();
    let po: i64 = sqlx::query_scalar(
        "INSERT INTO app.pessoa (cpf, cpf_busca, senha_hash) VALUES (gen_random_uuid()::text, gen_random_uuid()::text, 'hash') RETURNING id",
    )
    .fetch_one(pool)
    .await
    .unwrap();
    let co: i64 = sqlx::query_scalar(
        "INSERT INTO app.cargo (empresa_id, nome) VALUES ($1, 'Cargo outro') RETURNING id",
    )
    .bind(eo)
    .fetch_one(pool)
    .await
    .unwrap();
    let cdo: i64 = sqlx::query_scalar(
        "INSERT INTO app.categoria_dado (empresa_id, nome) VALUES ($1, 'Dado outro') RETURNING id",
    )
    .bind(eo)
    .fetch_one(pool)
    .await
    .unwrap();
    (eo, fo, po, co, cdo)
}

// Uma linha por tabela nova da outra empresa. Devolve o id de cada uma (a `origem` é o destino da importação).
async fn inserir_linhas_novas(
    pool: &PgPool,
    eo: i64,
    fo: i64,
    po: i64,
    co: i64,
    cdo: i64,
) -> LinhasOutraEmpresa {
    let tema: i64 = sqlx::query_scalar("INSERT INTO app.tema (empresa_id, nome) VALUES ($1, 'Tema outro ' || gen_random_uuid()::text) RETURNING id")
        .bind(eo).fetch_one(pool).await.unwrap();
    let estudo: i64 = sqlx::query_scalar("INSERT INTO app.estudo (empresa_id, fazenda_id, tema_id, nome) VALUES ($1, $2, $3, 'Estudo outro') RETURNING id")
        .bind(eo).bind(fo).bind(tema).fetch_one(pool).await.unwrap();
    let camada_esperada: i64 = sqlx::query_scalar("INSERT INTO app.camada_esperada (empresa_id, tema_id, sigla, nome, geometrias, obrigatoriedade, ordem_cadastro, ordem_desenho) VALUES ($1, $2, 'S' || gen_random_uuid()::text, 'Camada outra', ARRAY['poligono'], 'obrigatoria', 1, 1) RETURNING id")
        .bind(eo).bind(tema).fetch_one(pool).await.unwrap();
    let regra: i64 = sqlx::query_scalar("INSERT INTO app.regra (empresa_id, codigo, tipo) VALUES ($1, 'R-' || gen_random_uuid()::text, 'tipo_outro') RETURNING id")
        .bind(eo).fetch_one(pool).await.unwrap();
    let marca_atributo: i64 = sqlx::query_scalar("INSERT INTO app.marca_atributo (empresa_id, camada_esperada_id, nome) VALUES ($1, $2, 'atributo outro') RETURNING id")
        .bind(eo).bind(camada_esperada).fetch_one(pool).await.unwrap();
    let esquema_camada: i64 = sqlx::query_scalar("INSERT INTO app.esquema_camada (empresa_id, camada_esperada_id, versao) VALUES ($1, $2, 1) RETURNING id")
        .bind(eo).bind(camada_esperada).fetch_one(pool).await.unwrap();
    let atributo_esperado: i64 = sqlx::query_scalar("INSERT INTO app.atributo_esperado (esquema_id, empresa_id, nome, rotulo, tipo) VALUES ($1, $2, 'a', 'a', 'numero') RETURNING id")
        .bind(esquema_camada).bind(eo).fetch_one(pool).await.unwrap();
    let categoria_documento: i64 = sqlx::query_scalar("INSERT INTO app.categoria_documento (empresa_id, nome) VALUES ($1, 'Contrato outro') RETURNING id")
        .bind(eo).fetch_one(pool).await.unwrap();
    let documento: i64 = sqlx::query_scalar("INSERT INTO app.documento (empresa_id, fazenda_id, categoria_documento_id, categoria_dado_id, criado_por_id) VALUES ($1, $2, $3, $4, $5) RETURNING id")
        .bind(eo).bind(fo).bind(categoria_documento).bind(cdo).bind(po).fetch_one(pool).await.unwrap();
    let envio_camada: i64 = sqlx::query_scalar("INSERT INTO app.envio_camada (criado_por_id, empresa_id, fazenda_id, arquivo_temporario, hash_original, expira_em) VALUES ($1, $2, $3, 'tmp/outro', repeat('c', 64), now() + interval '1 day') RETURNING id")
        .bind(po).bind(eo).bind(fo).fetch_one(pool).await.unwrap();
    let convite: i64 = sqlx::query_scalar("INSERT INTO app.convite (pessoa_id, convidado_por_id, cargo_id, empresa_id, empresa_nome, cargo_nome, expira_em) VALUES ($1, $1, $2, $3, 'Empresa outra', 'Cargo outro', now() + interval '1 day') RETURNING id")
        .bind(po).bind(co).bind(eo).fetch_one(pool).await.unwrap();
    sqlx::query("INSERT INTO app.pedido_redefinicao (pessoa_id, hash_segredo, expira_em, tentativas) VALUES ($1, encode(sha256(gen_random_uuid()::text::bytea), 'hex'), now() + interval '1 day', 0)")
        .bind(po).execute(pool).await.unwrap();
    sqlx::query("INSERT INTO app.uso_acao (pessoa_id, acao, contagem, ultimo_uso) VALUES ($1, 'acao_' || gen_random_uuid()::text, 1, now())")
        .bind(po).execute(pool).await.unwrap();
    let origem: i64 = (random_destino(pool).await).max(1);
    sqlx::query("INSERT INTO app.importacao_origem (fonte_tabela, fonte_id, destino_tabela, destino_id) VALUES ('pessoa', gen_random_uuid()::text, 'app.pessoa', $1)")
        .bind(origem).execute(pool).await.unwrap();
    LinhasOutraEmpresa {
        convite,
        tema,
        estudo,
        camada_esperada,
        regra,
        marca_atributo,
        esquema_camada,
        atributo_esperado,
        categoria_documento,
        documento,
        envio_camada,
        origem,
    }
}

async fn random_destino(pool: &PgPool) -> i64 {
    sqlx::query_scalar("SELECT (random() * 9000000000000)::bigint + 1")
        .fetch_one(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn contexto_de_pessoa_sem_plataforma_nao_ve_pedido_de_outra_pessoa() {
    let pool = common::banco().await;
    let (eo, fo, po, co, cdo) = semear_outra_empresa(&pool).await;
    inserir_linhas_novas(&pool, eo, fo, po, co, cdo).await;
    let visiveis = contar_com_escopo(
        &pool,
        30,
        Alcance {
            plataforma: "",
            empresas: "10",
            fazendas: "20",
        },
        "pedido_redefinicao",
        "pessoa_id",
        po,
    )
    .await;
    assert_eq!(visiveis, 0);
}

#[tokio::test]
async fn checks_recusam_dado_invalido() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    // Uso com contagem e sem data do último uso.
    let uso = sqlx::query("INSERT INTO app.uso_acao (pessoa_id, acao, contagem) VALUES (30, 'sem_data_' || gen_random_uuid()::text, 2)")
        .execute(&pool)
        .await;
    assert_eq!(codigo_erro(uso), "23514");
    // Tema com nome vazio.
    let tema = sqlx::query("INSERT INTO app.tema (empresa_id, nome) VALUES (10, '   ')")
        .execute(&pool)
        .await;
    assert_eq!(codigo_erro(tema), "23514");
    // Hash de envio que não é SHA-256 hexadecimal.
    let envio = sqlx::query("INSERT INTO app.envio_camada (criado_por_id, empresa_id, fazenda_id, arquivo_temporario, hash_original, expira_em) VALUES (30, 10, 20, 'x', 'nao-hash', now() + interval '1 day')")
        .execute(&pool)
        .await;
    assert_eq!(codigo_erro(envio), "23514");
    // Faixa mínima maior que a máxima no atributo de um esquema real (tema -> camada -> esquema).
    let tema = inserir_tema(&pool, 10).await;
    let camada: i64 = sqlx::query_scalar(
        "INSERT INTO app.camada_esperada (empresa_id, tema_id, sigla, nome, geometrias, obrigatoriedade, ordem_cadastro, ordem_desenho)
         VALUES (10, $1, 'S' || gen_random_uuid()::text, 'Camada sintetica', ARRAY['poligono'], 'obrigatoria', 1, 1) RETURNING id",
    )
    .bind(tema)
    .fetch_one(&pool)
    .await
    .unwrap();
    let esquema: i64 = sqlx::query_scalar(
        "INSERT INTO app.esquema_camada (empresa_id, camada_esperada_id, versao) VALUES (10, $1, 1) RETURNING id",
    )
    .bind(camada)
    .fetch_one(&pool)
    .await
    .unwrap();
    let faixa = sqlx::query("INSERT INTO app.atributo_esperado (esquema_id, empresa_id, nome, rotulo, tipo, faixa_minima, faixa_maxima) VALUES ($1, 10, 'a', 'a', 'numero', 5, 1)")
        .bind(esquema)
        .execute(&pool)
        .await;
    assert_eq!(codigo_erro(faixa), "23514");
    // Caminho feliz do mesmo esquema: faixa coerente passa.
    sqlx::query("INSERT INTO app.atributo_esperado (esquema_id, empresa_id, nome, rotulo, tipo, faixa_minima, faixa_maxima) VALUES ($1, 10, 'b', 'b', 'numero', 1, 5)")
        .bind(esquema)
        .execute(&pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn importacao_origem_nao_duplica_destino() {
    let pool = common::banco().await;
    // Valores aleatórios: o banco de teste é compartilhado entre execuções.
    let destino: i64 = sqlx::query_scalar("SELECT (random() * 9000000000000)::bigint + 1")
        .fetch_one(&pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO app.importacao_origem (fonte_tabela, fonte_id, destino_tabela, destino_id) VALUES ('pessoa', gen_random_uuid()::text, 'app.pessoa', $1)")
        .bind(destino)
        .execute(&pool)
        .await
        .unwrap();
    // Mesmo destino de outra origem: recusado pela UNIQUE (destino_tabela, destino_id).
    let duplicado = sqlx::query("INSERT INTO app.importacao_origem (fonte_tabela, fonte_id, destino_tabela, destino_id) VALUES ('pessoa', gen_random_uuid()::text, 'app.pessoa', $1)")
        .bind(destino)
        .execute(&pool)
        .await;
    assert_eq!(codigo_erro(duplicado), "23505");
}

// Pessoa: o papel app lê só as colunas do login, mais nome e e-mail (GRANT da 0009, envio do link). CPF legado,
// CPF cifrado e flag de plataforma ficam sem GRANT (42501 negado). Mutação: voltar ao `GRANT SELECT` de tabela inteira
// faz este teste falhar.
#[tokio::test]
async fn papel_app_le_so_colunas_do_login_em_pessoa() {
    let pool = common::banco().await;
    for coluna in [
        "id",
        "cpf_busca",
        "senha_hash",
        "ativo",
        "falhas_login",
        "bloqueado_ate",
        "deve_trocar_senha",
        "nome",
        "email",
    ] {
        let mut conn = pool.acquire().await.unwrap();
        sqlx::query("SET ROLE app")
            .execute(&mut *conn)
            .await
            .unwrap();
        let lida = sqlx::query_scalar::<_, i64>(AssertSqlSafe(format!(
            "SELECT count({coluna}) FROM app.pessoa"
        )))
        .fetch_one(&mut *conn)
        .await;
        assert!(lida.is_ok(), "app deveria ler {coluna}: {lida:?}");
        sqlx::query("RESET ROLE").execute(&mut *conn).await.unwrap();
    }
    // `nome` e `email` ganharam GRANT na 0009 (envio do link de redefinição, spec 020 T6.1): saem desta lista.
    for coluna in ["cpf", "administrador_plataforma", "ultimo_acesso"] {
        let mut conn = pool.acquire().await.unwrap();
        sqlx::query("SET ROLE app")
            .execute(&mut *conn)
            .await
            .unwrap();
        let negada = sqlx::query_scalar::<_, i64>(AssertSqlSafe(format!(
            "SELECT count({coluna}) FROM app.pessoa"
        )))
        .fetch_one(&mut *conn)
        .await
        .unwrap_err();
        assert_eq!(codigo_de(negada), "42501", "app não pode ler {coluna}");
        sqlx::query("RESET ROLE").execute(&mut *conn).await.unwrap();
    }
}
