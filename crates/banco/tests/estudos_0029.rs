// Spec 024, T1.1 (migração 0029): índice de nome de estudo por fazenda, CHECKs de camada esperada, colunas de
// simbologia, leitura e escrita por ação sob o papel app, e concessão das ações criar_estudo e gerenciar_tipo_estudo aos
// Administradores. A regra de camada do envio fica no servidor, sem CHECK em tabela existente. Dados sintéticos; banco
// descartável (common::banco). Cada caminho infeliz compara o efeito: a linha recusada não fica no banco.
mod common;

use dominio::catalogo::camada_esperada_valida;
use dominio::catalogo::nome_de_estudo_disponivel;
use sqlx::{AssertSqlSafe, PgPool, Row};

// Migração 0029 embutida: o teste executa o bloco de concessão real do arquivo, não uma cópia dele.
const MIGRACAO: &str = include_str!("../migrations/0029_estudos.sql");

fn nome_unico(prefixo: &str) -> String {
    format!("{prefixo} {}", common::nanos())
}

async fn tipo(pool: &PgPool, empresa: i64, nome: &str) -> i64 {
    sqlx::query_scalar("INSERT INTO app.tema (empresa_id, nome) VALUES ($1, $2) RETURNING id")
        .bind(empresa)
        .bind(nome)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn camada_esperada(pool: &PgPool, empresa: i64, tema: i64, sigla: &str) -> i64 {
    sqlx::query_scalar(
        "INSERT INTO app.camada_esperada (empresa_id, tema_id, sigla, nome, geometrias, obrigatoriedade, ordem_cadastro, ordem_desenho)
         VALUES ($1, $2, $3, $3, ARRAY['poligono']::text[], 'obrigatoria', 1, 1) RETURNING id",
    )
    .bind(empresa)
    .bind(tema)
    .bind(sigla)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn estudo(pool: &PgPool, empresa: i64, fazenda: i64, tema: i64, nome: &str) -> i64 {
    sqlx::query_scalar(
        "INSERT INTO app.estudo (empresa_id, fazenda_id, tema_id, nome) VALUES ($1, $2, $3, $4) RETURNING id",
    )
    .bind(empresa)
    .bind(fazenda)
    .bind(tema)
    .bind(nome)
    .fetch_one(pool)
    .await
    .unwrap()
}

// Concede ao papel app, só dentro da transação do teste (GRANT é transacional: o rollback desfaz). A 0029 não concede:
// o GRANT vai junto da rota. Sem isto o app toma 42501 antes da regra de linha, que é o que estes testes medem.
async fn conceder_de_teste(tx: &mut sqlx::Transaction<'_, sqlx::Postgres>) {
    sqlx::query("GRANT SELECT, INSERT, UPDATE ON app.tema, app.estudo, app.camada_esperada TO app")
        .execute(&mut **tx)
        .await
        .unwrap();
    sqlx::query(
        "GRANT USAGE ON SEQUENCE app.tema_id_seq, app.estudo_id_seq, app.camada_esperada_id_seq TO app",
    )
    .execute(&mut **tx)
    .await
    .unwrap();
}

// Altera a linha `id` sob o papel app, com o contexto da pessoa; devolve as linhas que o banco atualizou.
async fn alterar_sob_contexto(
    pool: &PgPool,
    segredo: &[u8],
    pessoa: i64,
    empresa: i64,
    fazenda: i64,
    sql: &'static str,
    id: i64,
) -> u64 {
    let mut tx = banco::transacao_com_contexto(
        pool,
        pessoa,
        "",
        &empresa.to_string(),
        &empresa.to_string(),
        &fazenda.to_string(),
        segredo,
    )
    .await
    .unwrap();
    conceder_de_teste(&mut tx).await;
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let linhas = sqlx::query(sql)
        .bind(id)
        .execute(&mut *tx)
        .await
        .unwrap()
        .rows_affected();
    tx.rollback().await.unwrap();
    linhas
}

// Conta a linha `id` sob o papel app, com o contexto assinado da pessoa; a transação é descartada no fim.
async fn contar_sob_contexto(
    pool: &PgPool,
    segredo: &[u8],
    pessoa: i64,
    empresa: i64,
    fazenda: i64,
    sql: &'static str,
    id: i64,
) -> i64 {
    let mut tx = banco::transacao_com_contexto(
        pool,
        pessoa,
        "",
        &empresa.to_string(),
        &empresa.to_string(),
        &fazenda.to_string(),
        segredo,
    )
    .await
    .unwrap();
    conceder_de_teste(&mut tx).await;
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let total: i64 = sqlx::query_scalar(sql)
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    tx.rollback().await.unwrap();
    total
}

// Tenta gravar sob o papel app com o contexto da pessoa; devolve o erro do banco (a transação é descartada).
async fn gravar_sob_contexto(
    pool: &PgPool,
    segredo: &[u8],
    pessoa: i64,
    empresa: i64,
    fazenda: i64,
    sql: AssertSqlSafe<String>,
    vinculos: &[i64],
) -> sqlx::Error {
    let mut tx = banco::transacao_com_contexto(
        pool,
        pessoa,
        "",
        &empresa.to_string(),
        &empresa.to_string(),
        &fazenda.to_string(),
        segredo,
    )
    .await
    .unwrap();
    conceder_de_teste(&mut tx).await;
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let mut consulta = sqlx::query(sql);
    for valor in vinculos {
        consulta = consulta.bind(*valor);
    }
    let erro = consulta
        .execute(&mut *tx)
        .await
        .expect_err("o banco deveria recusar a gravação");
    tx.rollback().await.unwrap();
    erro
}

#[tokio::test]
async fn empresa_b_nao_le_tipo_camada_nem_estudo_da_a() {
    let pool = common::banco().await;
    let segredo = common::segredo(&pool).await;
    let a = common::empresa(&pool).await;
    let b = common::empresa(&pool).await;
    let tipo_a = tipo(&pool, a.id, &nome_unico("Tipo A")).await;
    let camada_a = camada_esperada(&pool, a.id, tipo_a, &nome_unico("CA")).await;
    let estudo_a = estudo(&pool, a.id, a.fazenda_a, tipo_a, &nome_unico("Estudo A")).await;

    // Controle positivo: o administrador de A lê os três; empresa B, com o próprio administrador, não vê nada da A.
    let alvos: [(&'static str, i64); 3] = [
        ("SELECT count(*) FROM app.tema WHERE id = $1", tipo_a),
        (
            "SELECT count(*) FROM app.camada_esperada WHERE id = $1",
            camada_a,
        ),
        ("SELECT count(*) FROM app.estudo WHERE id = $1", estudo_a),
    ];
    for (sql, id) in alvos {
        let de_a = contar_sob_contexto(&pool, &segredo, a.admin, a.id, a.fazenda_a, sql, id).await;
        assert_eq!(de_a, 1, "administrador de A não lê: {sql}");
        let de_b = contar_sob_contexto(&pool, &segredo, b.admin, b.id, b.fazenda_a, sql, id).await;
        assert_eq!(de_b, 0, "empresa B leu a linha da A: {sql}");
    }
}

#[tokio::test]
async fn contexto_ausente_le_zero_e_recusa_escrita() {
    let pool = common::banco().await;
    let a = common::empresa(&pool).await;
    let tipo_a = tipo(&pool, a.id, &nome_unico("Tipo sem contexto")).await;

    // Transação com o grant de teste; o SAVEPOINT desfaz a escrita recusada, que aborta a transação.
    let mut tx = pool.begin().await.unwrap();
    conceder_de_teste(&mut tx).await;
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let lidos: i64 = sqlx::query_scalar("SELECT count(*) FROM app.tema WHERE empresa_id = $1")
        .bind(a.id)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(
        lidos, 0,
        "sem contexto assinado, a leitura devolve zero linhas"
    );
    sqlx::query("SAVEPOINT antes_da_escrita")
        .execute(&mut *tx)
        .await
        .unwrap();
    let erro = sqlx::query("INSERT INTO app.tema (empresa_id, nome) VALUES ($1, $2)")
        .bind(a.id)
        .bind(nome_unico("Tipo sem contexto novo"))
        .execute(&mut *tx)
        .await
        .expect_err("sem contexto, a escrita é recusada");
    assert!(
        erro.to_string().contains("row-level security"),
        "erro inesperado: {erro}"
    );
    sqlx::query("ROLLBACK TO SAVEPOINT antes_da_escrita")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("RESET ROLE").execute(&mut *tx).await.unwrap();
    // O tipo da empresa A segue existindo (controle: a recusa não apagou nem alterou nada).
    let existe: i64 = sqlx::query_scalar("SELECT count(*) FROM app.tema WHERE id = $1")
        .bind(tipo_a)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    tx.rollback().await.unwrap();
    assert_eq!(existe, 1);
}

// Restritivas de UPDATE (0029): o leitor enxerga a linha pela política de escopo ('ver'), mas o UPDATE não a altera
// porque a restritiva de ação (gerenciar_tipo_estudo, criar_estudo) recusa; o Administrador altera. Sem as restritivas,
// o leitor atualizaria a linha e este teste falha.
#[tokio::test]
async fn leitor_nao_altera_tipo_camada_nem_estudo_e_administrador_altera() {
    let pool = common::banco().await;
    let segredo = common::segredo(&pool).await;
    let a = common::empresa(&pool).await;
    let tipo_a = tipo(&pool, a.id, &nome_unico("Tipo alterado")).await;
    let camada_a = camada_esperada(&pool, a.id, tipo_a, &nome_unico("CU")).await;
    let estudo_a = estudo(
        &pool,
        a.id,
        a.fazenda_a,
        tipo_a,
        &nome_unico("Estudo alterado"),
    )
    .await;
    let leitor = common::nova_pessoa(&pool, false, None).await;
    let cargo = common::cargo_base(&pool, a.id, "usuario").await;
    common::conceder(&pool, leitor, cargo, a.id, None, &[]).await;

    let alvos: [(&'static str, &'static str, i64); 3] = [
        (
            "SELECT count(*) FROM app.tema WHERE id = $1",
            "UPDATE app.tema SET nome = nome WHERE id = $1",
            tipo_a,
        ),
        (
            "SELECT count(*) FROM app.camada_esperada WHERE id = $1",
            "UPDATE app.camada_esperada SET nome = nome WHERE id = $1",
            camada_a,
        ),
        (
            "SELECT count(*) FROM app.estudo WHERE id = $1",
            "UPDATE app.estudo SET nome = nome WHERE id = $1",
            estudo_a,
        ),
    ];
    for (leitura, escrita, id) in alvos {
        // Controle: o leitor enxerga a linha, então a recusa do UPDATE vem da restritiva e não de falta de alcance.
        assert_eq!(
            contar_sob_contexto(&pool, &segredo, leitor, a.id, a.fazenda_a, leitura, id).await,
            1,
            "controle de leitura: {escrita}"
        );
        assert_eq!(
            alterar_sob_contexto(&pool, &segredo, leitor, a.id, a.fazenda_a, escrita, id).await,
            0,
            "leitor alterou linha: {escrita}"
        );
        assert_eq!(
            alterar_sob_contexto(&pool, &segredo, a.admin, a.id, a.fazenda_a, escrita, id).await,
            1,
            "administrador não alterou linha: {escrita}"
        );
    }
}

#[tokio::test]
async fn leitor_le_mas_nao_cria_tipo_nem_estudo() {
    let pool = common::banco().await;
    let segredo = common::segredo(&pool).await;
    let a = common::empresa(&pool).await;
    let tipo_a = tipo(&pool, a.id, &nome_unico("Tipo do leitor")).await;
    let leitor = common::nova_pessoa(&pool, false, None).await;
    let cargo = common::cargo_base(&pool, a.id, "usuario").await;
    common::conceder(&pool, leitor, cargo, a.id, None, &[]).await;

    // Controle positivo: o usuário (cargo com 'ver') lê o tipo.
    let sql_tipo: &'static str = "SELECT count(*) FROM app.tema WHERE id = $1";
    assert_eq!(
        contar_sob_contexto(&pool, &segredo, leitor, a.id, a.fazenda_a, sql_tipo, tipo_a).await,
        1
    );

    // Gravações recusadas pela RLS de ação: tipo, estudo e camada esperada (restritiva camada_esperada_insercao_gerenciar, 0029).
    let recusadas: [(&str, &str, &[i64]); 3] = [
        (
            "tipo",
            "INSERT INTO app.tema (empresa_id, nome) VALUES ($1, 'Tipo do leitor novo')",
            &[a.id],
        ),
        (
            "estudo",
            "INSERT INTO app.estudo (empresa_id, fazenda_id, tema_id, nome) VALUES ($1, $2, $3, 'Estudo do leitor')",
            &[a.id, a.fazenda_a, tipo_a],
        ),
        (
            "camada esperada",
            "INSERT INTO app.camada_esperada (empresa_id, tema_id, sigla, nome, geometrias, obrigatoriedade, ordem_cadastro, ordem_desenho)
             VALUES ($1, $2, 'LEI', 'Camada do leitor', ARRAY['poligono']::text[], 'obrigatoria', 1, 1)",
            &[a.id, tipo_a],
        ),
    ];
    for (rotulo, sql, vinculos) in recusadas {
        let erro = gravar_sob_contexto(
            &pool,
            &segredo,
            leitor,
            a.id,
            a.fazenda_a,
            AssertSqlSafe(sql.to_owned()),
            vinculos,
        )
        .await;
        assert!(
            erro.to_string().contains("row-level security"),
            "{rotulo}: {erro}"
        );
    }
}

#[tokio::test]
async fn administrador_cria_tipo_camada_e_estudo() {
    let pool = common::banco().await;
    let segredo = common::segredo(&pool).await;
    let a = common::empresa(&pool).await;
    let mut tx = banco::transacao_com_contexto(
        &pool,
        a.admin,
        "",
        &a.id.to_string(),
        &a.id.to_string(),
        &a.fazenda_a.to_string(),
        &segredo,
    )
    .await
    .unwrap();
    conceder_de_teste(&mut tx).await;
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let tipo_novo: i64 =
        sqlx::query_scalar("INSERT INTO app.tema (empresa_id, nome) VALUES ($1, $2) RETURNING id")
            .bind(a.id)
            .bind(nome_unico("Tipo do admin"))
            .fetch_one(&mut *tx)
            .await
            .expect("administrador cria tipo");
    let camada_nova: i64 = sqlx::query_scalar(
        "INSERT INTO app.camada_esperada (empresa_id, tema_id, sigla, nome, geometrias, obrigatoriedade, ordem_cadastro, ordem_desenho, cor, preenchimento, contorno, transparencia)
         VALUES ($1, $2, 'APR', 'Perímetro', ARRAY['poligono','raster']::text[], 'opcional', 1, 1, '#2E7D6B', '#C26A1E', '#4F6BC4', 40) RETURNING id",
    )
    .bind(a.id)
    .bind(tipo_novo)
    .fetch_one(&mut *tx)
    .await
    .expect("administrador cria camada esperada com simbologia");
    let estudo_novo: i64 = sqlx::query_scalar(
        "INSERT INTO app.estudo (empresa_id, fazenda_id, tema_id, nome) VALUES ($1, $2, $3, $4) RETURNING id",
    )
    .bind(a.id)
    .bind(a.fazenda_a)
    .bind(tipo_novo)
    .bind(nome_unico("Estudo do admin"))
    .fetch_one(&mut *tx)
    .await
    .expect("administrador cria estudo na fazenda");
    tx.rollback().await.unwrap();
    assert!(tipo_novo > 0 && camada_nova > 0 && estudo_novo > 0);
}

// Nome único entre ativos da fazenda, sem caixa: regra do servidor/domínio (spec 024 R5), sem índice único novo em
// tabela existente (spec 009 R4 e R5). Antes da correção o índice estudo_nome_ativo_unico existia e o segundo INSERT
// falhava com unique_violation.
#[tokio::test]
async fn nome_de_estudo_unico_fica_no_dominio_sem_estreitar_estudo() {
    let pool = common::banco().await;
    let a = common::empresa(&pool).await;
    let tipo_a = tipo(&pool, a.id, &nome_unico("Tipo indice")).await;

    let indice: bool = sqlx::query_scalar(
        "SELECT EXISTS (
            SELECT 1 FROM pg_indexes
             WHERE schemaname = 'app' AND indexname = 'estudo_nome_ativo_unico')",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(
        !indice,
        "migração aditiva não cria índice único novo em app.estudo"
    );

    let nome = nome_unico("Estudo Repetido");
    assert!(!nome_de_estudo_disponivel(
        &nome.to_uppercase(),
        std::slice::from_ref(&nome)
    ));
    let outro = nome_unico("Estudo Novo");
    assert!(nome_de_estudo_disponivel(
        &outro,
        std::slice::from_ref(&nome)
    ));

    // O banco não estreita a tabela existente: dois ativos com o mesmo nome entram; o domínio é a barreira.
    estudo(&pool, a.id, a.fazenda_a, tipo_a, &nome).await;
    estudo(&pool, a.id, a.fazenda_a, tipo_a, &nome.to_uppercase()).await;
    // Outra fazenda da mesma empresa também aceita o mesmo nome.
    estudo(&pool, a.id, a.fazenda_b, tipo_a, &nome).await;
}

#[tokio::test]
async fn indices_da_0029_existem_no_catalogo() {
    let pool = common::banco().await;
    let existentes: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM pg_indexes WHERE schemaname = 'app' AND indexname IN ('camada_esperada_sigla_ativa_unica', 'tema_nome_ativo_unico')",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(existentes, 2);
    let estreita: bool = sqlx::query_scalar(
        "SELECT EXISTS (
            SELECT 1 FROM pg_indexes
             WHERE schemaname = 'app' AND indexname = 'estudo_nome_ativo_unico')",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(
        !estreita,
        "0029 não pode criar índice único novo em app.estudo (migração aditiva)"
    );
}

#[tokio::test]
async fn geometrias_e_obrigatoriedade_ficam_no_dominio_sem_check_em_coluna_existente() {
    let pool = common::banco().await;
    for nome in [
        "camada_esperada_geometrias_conhecidas",
        "camada_esperada_obrigatoriedade_conhecida",
    ] {
        let existe: bool = sqlx::query_scalar(
            "SELECT EXISTS (
                SELECT 1 FROM pg_constraint
                 WHERE conrelid = 'app.camada_esperada'::regclass AND conname = $1)",
        )
        .bind(nome)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(
            !existe,
            "migração aditiva não cria CHECK em coluna existente: {nome}"
        );
    }
    assert!(!camada_esperada_valida(
        &["ponto".to_owned(), "xyz".to_owned()],
        "obrigatoria"
    ));
    assert!(!camada_esperada_valida(&["ponto".to_owned()], "talvez"));
    assert!(camada_esperada_valida(
        &["ponto".to_owned(), "raster".to_owned()],
        "quando_aplicavel"
    ));

    // O banco não estreita a tabela existente: grava valor fora da lista que o domínio recusa; o domínio é a barreira.
    let a = common::empresa(&pool).await;
    let tipo_a = tipo(&pool, a.id, &nome_unico("Tipo dominio")).await;
    inserir_camada_checada(
        &pool,
        a.id,
        tipo_a,
        "{ponto,xyz}",
        "talvez",
        "#2E7D6B",
        "#2E7D6B",
        "#2E7D6B",
        Some(0),
    )
    .await
    .expect("coluna existente sem CHECK novo aceita a linha; o domínio recusa");
}

type CasoCamada = (
    &'static str,
    &'static str,
    &'static str,
    &'static str,
    &'static str,
    &'static str,
    Option<i16>,
    &'static str,
);
const CASOS_CAMADA_RECUSADA: [CasoCamada; 5] = [
    (
        "cor sem #",
        "{ponto}",
        "opcional",
        "vermelho",
        "#2E7D6B",
        "#2E7D6B",
        Some(0),
        "camada_esperada_cor_check",
    ),
    (
        "preenchimento sem #",
        "{ponto}",
        "opcional",
        "#2E7D6B",
        "verde",
        "#2E7D6B",
        Some(0),
        "camada_esperada_preenchimento_check",
    ),
    (
        "contorno sem #",
        "{ponto}",
        "opcional",
        "#2E7D6B",
        "#2E7D6B",
        "azul",
        Some(0),
        "camada_esperada_contorno_check",
    ),
    (
        "transparência acima de 100",
        "{ponto}",
        "opcional",
        "#2E7D6B",
        "#2E7D6B",
        "#2E7D6B",
        Some(101),
        "camada_esperada_transparencia_check",
    ),
    (
        "transparência abaixo de zero",
        "{ponto}",
        "opcional",
        "#2E7D6B",
        "#2E7D6B",
        "#2E7D6B",
        Some(-1),
        "camada_esperada_transparencia_check",
    ),
];
#[tokio::test]
async fn camada_esperada_recusa_cor_preenchimento_contorno_e_transparencia_fora_da_faixa() {
    let pool = common::banco().await;
    let a = common::empresa(&pool).await;
    let tipo_a = tipo(&pool, a.id, &nome_unico("Tipo checks")).await;
    for (
        rotulo,
        geometrias,
        obrigatoriedade,
        cor,
        preenchimento,
        contorno,
        transparencia,
        restricao,
    ) in CASOS_CAMADA_RECUSADA
    {
        let erro = inserir_camada_checada(
            &pool,
            a.id,
            tipo_a,
            geometrias,
            obrigatoriedade,
            cor,
            preenchimento,
            contorno,
            transparencia,
        )
        .await
        .expect_err(rotulo);
        assert!(erro.to_string().contains(restricao), "{rotulo}: {erro}");
    }
    // Controle positivo: a mesma linha com valores válidos entra.
    inserir_camada_checada(
        &pool,
        a.id,
        tipo_a,
        "{ponto,raster}",
        "quando_aplicavel",
        "#2e7d6b",
        "#2e7d6b",
        "#2e7d6b",
        Some(100),
    )
    .await
    .expect("valores válidos entram");
}

#[tokio::test]
async fn transparencia_ausente_fica_nula_sem_zero_inferido() {
    let pool = common::banco().await;
    let (is_nullable, default): (String, Option<String>) = sqlx::query_as(
        "SELECT is_nullable::text, column_default FROM information_schema.columns
         WHERE table_schema = 'app' AND table_name = 'camada_esperada' AND column_name = 'transparencia'",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(is_nullable, "YES", "transparência ausente é NULL, não zero");
    assert!(
        default.is_none(),
        "D195 em aberto: nenhum valor é inferido como padrão: {default:?}"
    );

    let a = common::empresa(&pool).await;
    let tipo_a = tipo(&pool, a.id, &nome_unico("Tipo transparencia")).await;
    let sem_valor = camada_esperada(&pool, a.id, tipo_a, &nome_unico("SemTransp")).await;
    let lido: Option<i16> =
        sqlx::query_scalar("SELECT transparencia FROM app.camada_esperada WHERE id = $1")
            .bind(sem_valor)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(lido, None, "ausente não vira zero");

    sqlx::query("UPDATE app.camada_esperada SET transparencia = 0 WHERE id = $1")
        .bind(sem_valor)
        .execute(&pool)
        .await
        .unwrap();
    let zero: Option<i16> =
        sqlx::query_scalar("SELECT transparencia FROM app.camada_esperada WHERE id = $1")
            .bind(sem_valor)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(zero, Some(0), "zero explícito é distinto de ausente");
}

// Insere uma camada esperada com os campos checados pelo banco; a sigla sai única a cada chamada.
#[allow(clippy::too_many_arguments)]
async fn inserir_camada_checada(
    pool: &PgPool,
    empresa: i64,
    tipo: i64,
    geometrias: &str,
    obrigatoriedade: &str,
    cor: &str,
    preenchimento: &str,
    contorno: &str,
    transparencia: Option<i16>,
) -> Result<sqlx::postgres::PgQueryResult, sqlx::Error> {
    sqlx::query(
        "INSERT INTO app.camada_esperada (empresa_id, tema_id, sigla, nome, geometrias, obrigatoriedade, ordem_cadastro, ordem_desenho, cor, preenchimento, contorno, transparencia)
         VALUES ($1, $2, $3, 'Camada', $4::text[], $5, 1, 1, $6, $7, $8, $9)",
    )
    .bind(empresa)
    .bind(tipo)
    .bind(nome_unico("S"))
    .bind(geometrias)
    .bind(obrigatoriedade)
    .bind(cor)
    .bind(preenchimento)
    .bind(contorno)
    .bind(transparencia)
    .execute(pool)
    .await
}

#[tokio::test]
async fn envio_com_camada_exige_camada_esperada_no_servidor_sem_check_na_migracao() {
    use dominio::catalogo::camada_do_envio_valida;

    // Caminho infeliz: camada informada sem camada esperada é recusada pela regra do servidor.
    assert!(
        !camada_do_envio_valida(Some(42), None),
        "camada sem camada esperada é recusada"
    );
    // Controles positivos: envio solto e envio com camada esperada.
    assert!(camada_do_envio_valida(None, None));
    assert!(camada_do_envio_valida(None, Some(7)));
    assert!(camada_do_envio_valida(Some(42), Some(7)));

    // A 0029 não estreita `app.envio_camada` (tabela já existente): o CHECK não existe.
    let pool = common::banco().await;
    let tem_check: bool = sqlx::query_scalar(
        "SELECT EXISTS (
            SELECT 1 FROM pg_constraint
             WHERE conrelid = 'app.envio_camada'::regclass
               AND conname = 'envio_camada_camada_exige_esperada')",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(
        !tem_check,
        "a regra fica no servidor; a migração aditiva não cria CHECK em tabela existente"
    );
}

#[tokio::test]
async fn administrador_tem_criar_estudo_e_gerenciar_tipo_e_os_outros_cargos_nao() {
    let pool = common::banco().await;
    let a = common::empresa(&pool).await;
    let chaves_do_admin: Vec<String> = sqlx::query_scalar(
        "SELECT p.chave FROM app.cargo c JOIN app.cargo_permissao cp ON cp.cargo_id = c.id JOIN app.permissao p ON p.id = cp.permissao_id
         WHERE c.empresa_id = $1 AND c.base = 'administrador' AND p.chave IN ('criar_estudo', 'gerenciar_tipo_estudo') ORDER BY p.chave",
    )
    .bind(a.id)
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(
        chaves_do_admin,
        vec!["criar_estudo", "gerenciar_tipo_estudo"]
    );

    let outros: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM app.cargo c JOIN app.cargo_permissao cp ON cp.cargo_id = c.id JOIN app.permissao p ON p.id = cp.permissao_id
         WHERE c.empresa_id = $1 AND c.base <> 'administrador' AND p.chave IN ('criar_estudo', 'gerenciar_tipo_estudo')",
    )
    .bind(a.id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        outros, 0,
        "curador, técnico e usuário não ganham as ações novas"
    );
}

#[tokio::test]
async fn administrador_existente_recebe_as_acoes_pelo_bloco_da_migracao_sem_duplicar() {
    let pool = common::banco().await;
    let a = common::empresa(&pool).await;
    // Simula um Administrador criado antes da 0029: tira as duas ações do cargo dele.
    sqlx::query(
        "DELETE FROM app.cargo_permissao cp USING app.cargo c, app.permissao p
         WHERE cp.cargo_id = c.id AND cp.permissao_id = p.id AND c.empresa_id = $1 AND c.base = 'administrador'
           AND p.chave IN ('criar_estudo', 'gerenciar_tipo_estudo')",
    )
    .bind(a.id)
    .execute(&pool)
    .await
    .unwrap();
    let contar = "SELECT count(*) FROM app.cargo c JOIN app.cargo_permissao cp ON cp.cargo_id = c.id JOIN app.permissao p ON p.id = cp.permissao_id
                  WHERE c.empresa_id = $1 AND c.base = 'administrador' AND p.chave IN ('criar_estudo', 'gerenciar_tipo_estudo')";
    let antes: i64 = sqlx::query_scalar(contar)
        .bind(a.id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(
        antes, 0,
        "controle: o cargo ficou sem as ações antes do bloco"
    );

    // Executa o bloco de concessão do próprio arquivo 0029 (do SET LOCAL ROLE da função até o fim).
    let inicio = MIGRACAO
        .rfind("SET LOCAL ROLE phati_migracao;")
        .expect("bloco de concessão na 0029");
    let bloco = &MIGRACAO[inicio..];
    sqlx::raw_sql(AssertSqlSafe(bloco.to_owned()))
        .execute(&pool)
        .await
        .unwrap();
    let depois: i64 = sqlx::query_scalar(contar)
        .bind(a.id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(depois, 2, "o Administrador volta a ter as duas ações");

    // Rodar de novo não duplica (NOT EXISTS).
    sqlx::raw_sql(AssertSqlSafe(bloco.to_owned()))
        .execute(&pool)
        .await
        .unwrap();
    let repetido: i64 = sqlx::query_scalar(contar)
        .bind(a.id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(repetido, 2);
    let linhas: i64 = sqlx::query("SELECT count(*) AS total FROM app.cargo_permissao cp JOIN app.cargo c ON c.id = cp.cargo_id WHERE c.empresa_id = $1 AND c.base = 'administrador'")
        .bind(a.id)
        .fetch_one(&pool)
        .await
        .unwrap()
        .get("total");
    assert!(linhas > 2, "o cargo mantém o restante do catálogo");
}
