//! Migração 0011 (spec 021 T1.2): `app.convite_categoria` (Django `convite_categoria`), índices de chave estrangeira de
//! `convite` e `pedido_redefinicao`, e a ação `ver_tabela_atributos` no catálogo. Ids próprios deste arquivo (pessoas 9630
//! e 9631, convites 9610 e 9611, categorias 9620 a 9622, empresa 9610). A pessoa 30 e o cargo 40 vêm da semente comum.
mod common;

use sqlx::PgPool;

const CONVIDADO_SEM_CONCESSAO: i64 = 9630;
const CONVIDADO_COM_CATEGORIA: i64 = 30;

async fn semear(pool: &PgPool) {
    common::inserir_catalogo(pool).await;
    let comandos = [
        "INSERT INTO app.empresa (id, nome) VALUES (9610, 'Empresa Sintetica Convite Outra') ON CONFLICT DO NOTHING",
        "INSERT INTO app.pessoa (id, cpf, senha_hash) VALUES (9630, 'removido:9630', 'hash') ON CONFLICT DO NOTHING",
        "INSERT INTO app.categoria_dado (id, empresa_id, nome) VALUES (9620, 10, 'Categoria Sintetica Convite'), (9622, 9610, 'Categoria Sintetica Outra Empresa') ON CONFLICT DO NOTHING",
        "INSERT INTO app.convite (id, pessoa_id, convidado_por_id, cargo_id, empresa_id, empresa_nome, cargo_nome, expira_em) VALUES (9610, 9630, 30, 40, 10, 'Empresa Sintetica', 'Cargo Sintetico', now() + interval '1 day') ON CONFLICT DO NOTHING",
        "INSERT INTO app.convite_categoria (empresa_id, convite_id, categoria_id) VALUES (10, 9610, 9620) ON CONFLICT DO NOTHING",
    ];
    for comando in comandos {
        sqlx::query(comando).execute(pool).await.unwrap();
    }
}

/// Conta as categorias de convite vistas pelo papel `app`, com o contexto da pessoa dada (ou sem contexto).
async fn contagem_como_app(pool: &PgPool, pessoa: Option<i64>) -> i64 {
    let mut tx = match pessoa {
        Some(pessoa) => {
            let segredo = common::segredo(pool).await;
            banco::transacao_com_contexto(pool, pessoa, "", "10", "10", "20", &segredo)
                .await
                .unwrap()
        }
        None => pool.begin().await.unwrap(),
    };
    // Sem GRANT ao app na migração (como app.convite): a concessão de teste vale só nesta transação, que é desfeita.
    sqlx::query("GRANT SELECT ON app.convite_categoria TO app")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let total: i64 = sqlx::query_scalar("SELECT count(*) FROM app.convite_categoria")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    tx.rollback().await.unwrap();
    total
}

#[tokio::test]
async fn convite_categoria_so_aparece_para_quem_ve_a_empresa_do_convite() {
    let pool = common::banco().await;
    semear(&pool).await;
    // Caminho feliz: a pessoa 30 tem concessão na empresa 10 e vê a categoria do convite.
    assert_eq!(
        contagem_como_app(&pool, Some(CONVIDADO_COM_CATEGORIA)).await,
        1
    );
    // Negativo: pessoa sem concessão na empresa do convite vê zero linhas.
    assert_eq!(
        contagem_como_app(&pool, Some(CONVIDADO_SEM_CONCESSAO)).await,
        0
    );
    // Negativo: sem contexto de acesso, zero linhas.
    assert_eq!(contagem_como_app(&pool, None).await, 0);
}

#[tokio::test]
async fn convite_categoria_recusa_categoria_de_outra_empresa_pela_chave_composta() {
    let pool = common::banco().await;
    semear(&pool).await;
    // Categoria 9622 é da empresa 9610; o convite 9610 é da empresa 10. A FK composta recusa.
    let erro = sqlx::query("INSERT INTO app.convite_categoria (empresa_id, convite_id, categoria_id) VALUES (10, 9610, 9622)")
        .execute(&pool)
        .await
        .unwrap_err();
    assert!(
        erro.to_string().contains("violates foreign key constraint"),
        "{erro}"
    );
}

#[tokio::test]
async fn convite_categoria_tem_force_rls_e_indices_de_chave_estrangeira() {
    let pool = common::banco().await;
    let forcado: bool = sqlx::query_scalar(
        "SELECT relforcerowsecurity FROM pg_class WHERE oid = 'app.convite_categoria'::regclass",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(forcado, "convite_categoria sem FORCE ROW LEVEL SECURITY");
    // Mutação citada: sem um destes índices, a contagem cai abaixo de 6 e o teste reprova.
    let indices: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM pg_indexes WHERE schemaname = 'app' AND indexname IN (
            'convite_categoria_categoria_idx', 'convite_pessoa_idx', 'convite_convidado_por_idx',
            'convite_cargo_idx', 'convite_fazenda_idx', 'pedido_redefinicao_solicitado_por_idx')",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(indices, 6, "índices de chave estrangeira ausentes");
}

#[tokio::test]
async fn ver_tabela_atributos_entra_no_catalogo_como_delegavel() {
    let pool = common::banco().await;
    let delegavel: Option<bool> = sqlx::query_scalar(
        "SELECT delegavel FROM app.permissao WHERE chave = 'ver_tabela_atributos'",
    )
    .fetch_optional(&pool)
    .await
    .unwrap();
    assert_eq!(
        delegavel,
        Some(true),
        "ação ver_tabela_atributos ausente ou não delegável"
    );
}

const MIGRACAO_0011: &str =
    include_str!("../migrations/0011_convite_categoria_catalogo_pessoal.sql");

/// Texto de um bloco da própria migração 0011 (o arquivo, não uma cópia): do marcador até o próximo, ou até o fim.
fn trecho_da_0011(inicio_marca: &str, fim_marca: Option<&str>) -> &'static str {
    let inicio = MIGRACAO_0011
        .find(inicio_marca)
        .unwrap_or_else(|| panic!("marcador ausente na 0011: {inicio_marca}"));
    let fim = match fim_marca {
        Some(marca) => MIGRACAO_0011[inicio..]
            .find(marca)
            .map_or(MIGRACAO_0011.len(), |deslocamento| inicio + deslocamento),
        None => MIGRACAO_0011.len(),
    };
    &MIGRACAO_0011[inicio..fim]
}

async fn rodar_bloco(pool: &PgPool, inicio_marca: &str, fim_marca: Option<&str>) {
    sqlx::raw_sql(sqlx::AssertSqlSafe(trecho_da_0011(inicio_marca, fim_marca)))
        .execute(pool)
        .await
        .unwrap();
}

/// Semeia e roda o bloco de backfill da categoria "Dado pessoal" da própria migração 0011, tudo numa transação com a
/// trava de advisory. Os testes de backfill rodam em paralelo no mesmo banco e o bloco insere uma categoria por empresa:
/// sem a trava, os dois disputam a mesma chave (23505), e a semente em autocommit ficaria fora dela.
async fn semear_e_rodar_backfill(pool: &PgPool, sementes: &[&str]) {
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext('phati_backfill_categoria_pessoal_0011'))")
        .execute(&mut *tx)
        .await
        .unwrap();
    for semente in sementes {
        sqlx::query(sqlx::AssertSqlSafe(*semente))
            .execute(&mut *tx)
            .await
            .unwrap();
    }
    sqlx::raw_sql(sqlx::AssertSqlSafe(trecho_da_0011(
        "-- ===== Categoria de fábrica",
        None,
    )))
    .execute(&mut *tx)
    .await
    .unwrap();
    tx.commit().await.unwrap();
}

/// Cargos sintéticos desta bateria: base administrador, curador de fábrica, curador personalizado, técnico.
async fn semear_cargos_de_base(pool: &PgPool) {
    // O banco de teste é reaproveitado entre execuções: sem limpar, a concessão da execução anterior já estaria lá.
    sqlx::query("DELETE FROM app.cargo_permissao WHERE cargo_id BETWEEN 9650 AND 9653")
        .execute(pool)
        .await
        .unwrap();
    let comandos = [
        "INSERT INTO app.cargo (id, empresa_id, nome, nivel, base, de_base) VALUES
            (9650, 10, 'Cargo Sintetico Administrador', 0, 'administrador', true),
            (9651, 10, 'Cargo Sintetico Curador de fabrica', 0, 'curador', true),
            (9652, 10, 'Cargo Sintetico Curador personalizado', 0, 'curador', false),
            (9653, 10, 'Cargo Sintetico Tecnico', 0, 'tecnico', true)
         ON CONFLICT DO NOTHING",
    ];
    for comando in comandos {
        sqlx::query(comando).execute(pool).await.unwrap();
    }
}

async fn tem_ver_tabela(pool: &PgPool, cargo: i64) -> bool {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM app.cargo_permissao WHERE cargo_id = $1 AND permissao_id = 900)",
    )
    .bind(cargo)
    .fetch_one(pool)
    .await
    .unwrap()
}

#[tokio::test]
async fn ver_tabela_atributos_vai_so_a_administrador_e_curador_de_fabrica() {
    let pool = common::banco().await;
    semear_cargos_de_base(&pool).await;
    // Antes da concessão do bloco, nenhum dos cargos sintéticos tem a ação.
    assert!(!tem_ver_tabela(&pool, 9650).await);
    rodar_bloco(
        &pool,
        "-- Concessão aos cargos de base",
        Some("-- ===== Categoria de fábrica"),
    )
    .await;
    // Caminho feliz: Administrador e Curador de fábrica recebem a ação (spec 021 R5: leem a tabela sempre).
    assert!(
        tem_ver_tabela(&pool, 9650).await,
        "administrador sem ver_tabela_atributos"
    );
    assert!(
        tem_ver_tabela(&pool, 9651).await,
        "curador de fábrica sem ver_tabela_atributos"
    );
    // Negativos: Técnico e curador personalizado não herdam por base; recebem só por concessão.
    assert!(
        !tem_ver_tabela(&pool, 9652).await,
        "curador personalizado herdou por base"
    );
    assert!(
        !tem_ver_tabela(&pool, 9653).await,
        "técnico recebeu ver_tabela_atributos sem concessão"
    );
    // Idempotente: rodar de novo não duplica a linha da concessão.
    rodar_bloco(
        &pool,
        "-- Concessão aos cargos de base",
        Some("-- ===== Categoria de fábrica"),
    )
    .await;
    let linhas: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM app.cargo_permissao WHERE cargo_id = 9650 AND permissao_id = 900",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(linhas, 1);
}

#[tokio::test]
async fn app_sem_grant_nao_le_convite_categoria() {
    // Caminho infeliz: sem o GRANT (que a 0011 não dá, como app.convite), o papel app é recusado, não só vê zero linhas.
    let pool = common::banco().await;
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let erro = sqlx::query_scalar::<_, i64>("SELECT count(*) FROM app.convite_categoria")
        .fetch_one(&mut *tx)
        .await
        .unwrap_err();
    tx.rollback().await.unwrap();
    assert!(erro.to_string().contains("permission denied"), "{erro}");
}

/// Lê (nome, chave) das categorias de uma empresa, em ordem estável.
async fn categorias_da_empresa(pool: &PgPool, empresa: i64) -> Vec<(String, Option<String>)> {
    sqlx::query_as("SELECT nome, chave FROM app.categoria_dado WHERE empresa_id = $1 ORDER BY id")
        .bind(empresa)
        .fetch_all(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn backfill_pessoal_da_chave_a_categoria_sem_chave_e_cria_onde_nao_existe() {
    let pool = common::banco().await;
    // Empresa 9640: já tem "Dado pessoal" sem chave, que deve ganhar a chave 'pessoal' sem duplicar.
    // Empresa 9641: não tem categoria pessoal, que deve ser criada com nome e chave.
    semear_e_rodar_backfill(&pool, &[
        "INSERT INTO app.empresa (id, nome) VALUES (9640, 'Empresa Backfill Chave'), (9641, 'Empresa Backfill Nova') ON CONFLICT DO NOTHING",
        "INSERT INTO app.categoria_dado (id, empresa_id, nome, chave) VALUES (9640, 9640, 'Dado pessoal', NULL) ON CONFLICT DO NOTHING",
    ])
    .await;
    // Caminho feliz: a categoria existente ganha a chave; a empresa sem categoria ganha uma nova com a chave.
    assert_eq!(
        categorias_da_empresa(&pool, 9640).await,
        vec![("Dado pessoal".to_owned(), Some("pessoal".to_owned()))]
    );
    assert_eq!(
        categorias_da_empresa(&pool, 9641).await,
        vec![("Dado pessoal".to_owned(), Some("pessoal".to_owned()))]
    );
    // Idempotente: rodar de novo não duplica nem troca a chave.
    semear_e_rodar_backfill(&pool, &[]).await;
    assert_eq!(categorias_da_empresa(&pool, 9640).await.len(), 1);
    assert_eq!(categorias_da_empresa(&pool, 9641).await.len(), 1);
}

#[tokio::test]
async fn backfill_pessoal_nao_mexe_quando_ja_ha_chave_pessoal_ou_nome_de_outra_categoria() {
    let pool = common::banco().await;
    // Empresa 9642: já tem chave 'pessoal' em outra categoria; a de nome "Dado pessoal" sem chave não é tocada
    // (não ganha chave, e não se cria uma segunda 'pessoal').
    // Empresa 9643: a categoria 'pessoal' foi renomeada; o backfill não cria nem renomeia nada por nome sozinho.
    semear_e_rodar_backfill(&pool, &[
        "INSERT INTO app.empresa (id, nome) VALUES (9642, 'Empresa Backfill Duplicada'), (9643, 'Empresa Backfill Renomeada') ON CONFLICT DO NOTHING",
        "INSERT INTO app.categoria_dado (id, empresa_id, nome, chave) VALUES (9642, 9642, 'Pessoal antiga', 'pessoal'), (9643, 9642, 'Dado pessoal', NULL), (9644, 9643, 'Pessoal renomeada', 'pessoal') ON CONFLICT DO NOTHING",
    ])
    .await;
    // Infeliz: a empresa 9642 mantém uma única 'pessoal' e a categoria "Dado pessoal" continua sem chave.
    assert_eq!(
        categorias_da_empresa(&pool, 9642).await,
        vec![
            ("Pessoal antiga".to_owned(), Some("pessoal".to_owned())),
            ("Dado pessoal".to_owned(), None),
        ]
    );
    // Infeliz: a empresa 9643 não ganha segunda categoria 'pessoal' nem nome novo.
    assert_eq!(
        categorias_da_empresa(&pool, 9643).await,
        vec![("Pessoal renomeada".to_owned(), Some("pessoal".to_owned()))]
    );
}
