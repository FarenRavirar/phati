//! Migração 0025 (spec 022, Fases 1 e 2): cadastro de empresa, fazenda e sub-área pelo papel `app`, com a regra do Django
//! (`criar_fazenda`, `criar_sub_area`, `renomear`) e as travas de nome e de nível. Ids próprios (9701 a 9753); os nomes
//! usam o sufixo "J022" para não colidir com outros testes do banco compartilhado.
mod common;

use sqlx::PgPool;

const EMPRESA_A: i64 = 9701;
const EMPRESA_B: i64 = 9702;
const FAZENDA_A: i64 = 9711;
const SUB_RAIZ_A: i64 = 9721;
const PESSOA_SO_VER: i64 = 9731;
const PESSOA_CRIA: i64 = 9732;
const PESSOA_RENOMEIA: i64 = 9733;
const CARGO_VER: i64 = 9741;
const CARGO_CRIA: i64 = 9742;
const CARGO_RENOMEIA: i64 = 9743;

/// Código SQLSTATE do erro do banco (42501 = RLS recusou; 23505 = nome duplicado; 23514 = CHECK).
fn codigo(erro: &sqlx::Error) -> Option<String> {
    erro.as_database_error()
        .and_then(|e| e.code())
        .map(|c| c.to_string())
}

fn restricao(erro: &sqlx::Error) -> Option<String> {
    erro.as_database_error()
        .and_then(|e| e.constraint())
        .map(str::to_owned)
}

/// Dados sintéticos: duas empresas, uma fazenda em cada, uma sub-área raiz e uma filha em A, três pessoas com cargos
/// diferentes em A (só ver; criar; renomear). Tudo idempotente (ON CONFLICT DO NOTHING).
async fn semear(pool: &PgPool) {
    let comandos = [
        "INSERT INTO app.empresa (id,nome) VALUES (9701,'Territorio J022 Empresa A') ON CONFLICT DO NOTHING",
        "INSERT INTO app.empresa (id,nome) VALUES (9702,'Territorio J022 Empresa B') ON CONFLICT DO NOTHING",
        "INSERT INTO app.fazenda (id,empresa_id,nome) VALUES (9711,9701,'Fazenda J022 A') ON CONFLICT DO NOTHING",
        "INSERT INTO app.fazenda (id,empresa_id,nome) VALUES (9712,9702,'Fazenda J022 B') ON CONFLICT DO NOTHING",
        "INSERT INTO app.sub_area (id,empresa_id,fazenda_id,pai_id,nome,nivel) VALUES (9721,9701,9711,NULL,'Gleba J022 A',1) ON CONFLICT DO NOTHING",
        "INSERT INTO app.sub_area (id,empresa_id,fazenda_id,pai_id,nome,nivel) VALUES (9722,9701,9711,9721,'Quadra J022 A',2) ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo (id,empresa_id,nome) VALUES (9741,9701,'Cargo J022 Ver') ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo (id,empresa_id,nome) VALUES (9742,9701,'Cargo J022 Criar') ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo (id,empresa_id,nome) VALUES (9743,9701,'Cargo J022 Renomear') ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo_permissao (cargo_id,permissao_id) SELECT 9741,id FROM app.permissao WHERE chave='ver' ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo_permissao (cargo_id,permissao_id) SELECT 9742,id FROM app.permissao WHERE chave IN ('ver','criar_fazenda','criar_sub_area') ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo_permissao (cargo_id,permissao_id) SELECT 9743,id FROM app.permissao WHERE chave IN ('ver','renomear') ON CONFLICT DO NOTHING",
    ];
    for comando in comandos {
        sqlx::query(comando).execute(pool).await.unwrap();
    }
    for (pessoa, cargo, concessao) in [
        (PESSOA_SO_VER, CARGO_VER, 9751),
        (PESSOA_CRIA, CARGO_CRIA, 9752),
        (PESSOA_RENOMEIA, CARGO_RENOMEIA, 9753),
    ] {
        sqlx::query("INSERT INTO app.pessoa (id,cpf,senha_hash) VALUES ($1,$2,'hash') ON CONFLICT DO NOTHING")
            .bind(pessoa)
            .bind(banco::valor_legado(pessoa))
            .execute(pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO app.concessao (id,pessoa_id,empresa_id,fazenda_id,cargo_id) VALUES ($1,$2,9701,NULL,$3) ON CONFLICT DO NOTHING")
            .bind(concessao)
            .bind(pessoa)
            .bind(cargo)
            .execute(pool)
            .await
            .unwrap();
    }
}

/// Transação com o papel `app`. Com pessoa, o contexto assinado dá a empresa A e a fazenda A; sem pessoa, não há contexto.
async fn como_app(pool: &PgPool, pessoa: Option<i64>) -> sqlx::Transaction<'_, sqlx::Postgres> {
    let mut tx = match pessoa {
        Some(pessoa) => {
            let segredo = common::segredo(pool).await;
            banco::transacao_com_contexto(pool, pessoa, "", "9701", "9701", "9711", &segredo)
                .await
                .unwrap()
        }
        None => pool.begin().await.unwrap(),
    };
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    tx
}

#[tokio::test]
async fn concessao_so_de_fazenda_nao_autoriza_acoes_de_empresa_e_preserva_leitura() {
    let pool = common::banco().await;
    semear(&pool).await;
    sqlx::query("INSERT INTO app.cargo (id,empresa_id,nome) VALUES (9744,9701,'Cargo J022 Fazenda') ON CONFLICT DO NOTHING")
        .execute(&pool).await.unwrap();
    sqlx::query("INSERT INTO app.cargo_permissao (cargo_id,permissao_id) SELECT 9744,id FROM app.permissao WHERE chave IN ('ver','criar_fazenda','renomear','lancar_matricula') ON CONFLICT DO NOTHING")
        .execute(&pool).await.unwrap();
    sqlx::query(
        "INSERT INTO app.pessoa (id,cpf,senha_hash) VALUES (9734,$1,'hash') ON CONFLICT DO NOTHING",
    )
    .bind(banco::valor_legado(9734))
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO app.concessao (id,pessoa_id,empresa_id,fazenda_id,cargo_id) VALUES (9754,9734,9701,9711,9744) ON CONFLICT DO NOTHING")
        .execute(&pool).await.unwrap();

    let mut tx = como_app(&pool, Some(9734)).await;
    let (renomear_empresa, criar_fazenda, cadastrar_cartorio, leitura, renomear_fazenda): (
        bool,
        bool,
        bool,
        bool,
        bool,
    ) = sqlx::query_as(
        "SELECT app.autorizado(9701,NULL,NULL,'renomear'),
                app.autorizado(9701,NULL,NULL,'criar_fazenda'),
                app.autorizado(9701,NULL,NULL,'lancar_matricula'),
                app.autorizado(9701,NULL,NULL,'ver'),
                app.autorizado(9701,9711,NULL,'renomear')",
    )
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    assert!(!renomear_empresa && !criar_fazenda && !cadastrar_cartorio);
    assert!(leitura, "ver continua expandindo para concessão de fazenda");
    assert!(
        renomear_fazenda,
        "a concessão continua valendo na fazenda alvo"
    );
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn ver_sem_criar_nao_insere_fazenda_nem_sub_area() {
    let pool = common::banco().await;
    semear(&pool).await;
    let mut tx = como_app(&pool, Some(PESSOA_SO_VER)).await;
    // Com o GRANT de INSERT presente, só a restritiva de criação recusa: a linha falha na política (42501).
    let fazenda = sqlx::query("INSERT INTO app.fazenda (empresa_id,nome,municipio) VALUES ($1,'Fazenda J022 Nao Criada','')")
        .bind(EMPRESA_A)
        .execute(&mut *tx)
        .await
        .expect_err("só ver não cria fazenda");
    assert_eq!(codigo(&fazenda).as_deref(), Some("42501"));
    tx.rollback().await.unwrap();

    let mut tx = como_app(&pool, Some(PESSOA_SO_VER)).await;
    let sub = sqlx::query("INSERT INTO app.sub_area (empresa_id,fazenda_id,pai_id,nome,nivel) VALUES ($1,$2,NULL,'Gleba J022 Nao',1)")
        .bind(EMPRESA_A)
        .bind(FAZENDA_A)
        .execute(&mut *tx)
        .await
        .expect_err("só ver não cria sub-área");
    assert_eq!(codigo(&sub).as_deref(), Some("42501"));
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn ver_sem_renomear_nao_atualiza_empresa_fazenda_nem_sub_area() {
    let pool = common::banco().await;
    semear(&pool).await;
    let mut tx = como_app(&pool, Some(PESSOA_SO_VER)).await;
    // UPDATE de quem não passa na política não dá erro: o banco filtra a linha e devolve 0 linhas afetadas.
    let empresa = sqlx::query("UPDATE app.empresa SET nome='Tentativa J022' WHERE id=$1")
        .bind(EMPRESA_A)
        .execute(&mut *tx)
        .await
        .unwrap()
        .rows_affected();
    let fazenda = sqlx::query("UPDATE app.fazenda SET nome='Tentativa J022' WHERE id=$1")
        .bind(FAZENDA_A)
        .execute(&mut *tx)
        .await
        .unwrap()
        .rows_affected();
    let sub = sqlx::query("UPDATE app.sub_area SET nome='Tentativa J022' WHERE id=$1")
        .bind(SUB_RAIZ_A)
        .execute(&mut *tx)
        .await
        .unwrap()
        .rows_affected();
    assert_eq!((empresa, fazenda, sub), (0, 0, 0));
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn criar_fazenda_insere_fazenda() {
    let pool = common::banco().await;
    semear(&pool).await;
    let mut tx = como_app(&pool, Some(PESSOA_CRIA)).await;
    let linhas = sqlx::query("INSERT INTO app.fazenda (empresa_id,nome,municipio) VALUES ($1,'Fazenda J022 Nova','Municipio J022')")
        .bind(EMPRESA_A)
        .execute(&mut *tx)
        .await
        .unwrap()
        .rows_affected();
    assert_eq!(linhas, 1);
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn criar_sub_area_insere_raiz_e_filha() {
    let pool = common::banco().await;
    semear(&pool).await;
    let mut tx = como_app(&pool, Some(PESSOA_CRIA)).await;
    let raiz = sqlx::query("INSERT INTO app.sub_area (empresa_id,fazenda_id,pai_id,nome,nivel) VALUES ($1,$2,NULL,'Gleba J022 Nova',1)")
        .bind(EMPRESA_A)
        .bind(FAZENDA_A)
        .execute(&mut *tx)
        .await
        .unwrap()
        .rows_affected();
    // A filha usa a permissão no pai (SUB_RAIZ_A): a política confere `criar_sub_area` sobre pai_id.
    let filha = sqlx::query("INSERT INTO app.sub_area (empresa_id,fazenda_id,pai_id,nome,nivel) VALUES ($1,$2,$3,'Quadra J022 Nova',2)")
        .bind(EMPRESA_A)
        .bind(FAZENDA_A)
        .bind(SUB_RAIZ_A)
        .execute(&mut *tx)
        .await
        .unwrap()
        .rows_affected();
    assert_eq!((raiz, filha), (1, 1));
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn criar_sub_area_fora_de_nivel_1_a_3_e_recusado_pela_politica_do_papel_app() {
    let pool = common::banco().await;
    semear(&pool).await;
    // Pai de nível 3 (superusuário): a filha de nível 4 passa pelas CHECK e pelo gatilho de nível, então só a política barra.
    sqlx::query("INSERT INTO app.sub_area (id,empresa_id,fazenda_id,pai_id,nome,nivel) VALUES (9723,9701,9711,9722,'Nivel J022 3',3) ON CONFLICT DO NOTHING")
        .execute(&pool)
        .await
        .unwrap();
    let mut tx = como_app(&pool, Some(PESSOA_CRIA)).await;
    let erro = sqlx::query(
        "INSERT INTO app.sub_area (empresa_id,fazenda_id,pai_id,nome,nivel) VALUES ($1,$2,9723,'Nivel J022 4',4)",
    )
    .bind(EMPRESA_A)
    .bind(FAZENDA_A)
    .execute(&mut *tx)
    .await
    .expect_err("nível 4 recusado pela política");
    assert_eq!(codigo(&erro).as_deref(), Some("42501"), "{erro}");
    tx.rollback().await.unwrap();

    let mut tx = como_app(&pool, Some(PESSOA_CRIA)).await;
    let valido = sqlx::query(
        "INSERT INTO app.sub_area (empresa_id,fazenda_id,pai_id,nome,nivel) VALUES ($1,$2,9722,'Nivel J022 3 Valido',3)",
    )
    .bind(EMPRESA_A)
    .bind(FAZENDA_A)
    .execute(&mut *tx)
    .await
    .unwrap()
    .rows_affected();
    assert_eq!(valido, 1);
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn criar_trava_o_pai_mas_quem_so_cria_nao_renomeia() {
    let pool = common::banco().await;
    semear(&pool).await;
    // A criação trava a linha do pai (Django `_travar`): quem cria trava; quem só vê não trava.
    let mut tx = como_app(&pool, Some(PESSOA_CRIA)).await;
    let travada = sqlx::query("SELECT id FROM app.fazenda WHERE id=$1 FOR NO KEY UPDATE")
        .bind(FAZENDA_A)
        .fetch_all(&mut *tx)
        .await
        .unwrap()
        .len();
    assert_eq!(travada, 1);
    // Quem só cria não renomeia: a linha passa no USING, mas o WITH CHECK exige `renomear` (42501).
    let renomear = sqlx::query("UPDATE app.empresa SET nome='Tentativa J022' WHERE id=$1")
        .bind(EMPRESA_A)
        .execute(&mut *tx)
        .await
        .expect_err("criar não renomeia");
    assert_eq!(codigo(&renomear).as_deref(), Some("42501"));
    tx.rollback().await.unwrap();

    let mut tx = como_app(&pool, Some(PESSOA_SO_VER)).await;
    let so_ver = sqlx::query("SELECT id FROM app.sub_area WHERE id=$1 FOR NO KEY UPDATE")
        .bind(SUB_RAIZ_A)
        .fetch_all(&mut *tx)
        .await
        .unwrap()
        .len();
    assert_eq!(so_ver, 0);
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn renomear_atualiza_empresa_fazenda_e_sub_area() {
    let pool = common::banco().await;
    semear(&pool).await;
    let mut tx = como_app(&pool, Some(PESSOA_RENOMEIA)).await;
    let empresa = sqlx::query("UPDATE app.empresa SET nome='Empresa J022 Renomeada' WHERE id=$1")
        .bind(EMPRESA_A)
        .execute(&mut *tx)
        .await
        .unwrap()
        .rows_affected();
    let fazenda = sqlx::query("UPDATE app.fazenda SET nome='Fazenda J022 Renomeada', municipio='Municipio J022' WHERE id=$1")
        .bind(FAZENDA_A)
        .execute(&mut *tx)
        .await
        .unwrap()
        .rows_affected();
    let sub = sqlx::query("UPDATE app.sub_area SET nome='Gleba J022 Renomeada' WHERE id=$1")
        .bind(SUB_RAIZ_A)
        .execute(&mut *tx)
        .await
        .unwrap()
        .rows_affected();
    assert_eq!((empresa, fazenda, sub), (1, 1, 1));
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn outra_empresa_nao_cria_nem_renomeia() {
    let pool = common::banco().await;
    semear(&pool).await;
    // Pessoa com permissão só na empresa A não cria fazenda na B (o WITH CHECK confere a empresa da linha nova).
    let mut tx = como_app(&pool, Some(PESSOA_CRIA)).await;
    let criar =
        sqlx::query("INSERT INTO app.fazenda (empresa_id,nome) VALUES ($1,'Fazenda J022 Alheia')")
            .bind(EMPRESA_B)
            .execute(&mut *tx)
            .await
            .expect_err("criar em empresa alheia recusado");
    assert_eq!(codigo(&criar).as_deref(), Some("42501"));
    tx.rollback().await.unwrap();

    // Pessoa com renomear só na A não atualiza a B: o alvo fica fora do escopo e o UPDATE afeta 0 linhas.
    let mut tx = como_app(&pool, Some(PESSOA_RENOMEIA)).await;
    let renomear = sqlx::query("UPDATE app.empresa SET nome='Tentativa J022' WHERE id=$1")
        .bind(EMPRESA_B)
        .execute(&mut *tx)
        .await
        .unwrap()
        .rows_affected();
    assert_eq!(renomear, 0);
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn contexto_ausente_nao_cria_nem_renomeia() {
    let pool = common::banco().await;
    semear(&pool).await;
    let mut tx = como_app(&pool, None).await;
    let criar = sqlx::query(
        "INSERT INTO app.fazenda (empresa_id,nome) VALUES ($1,'Fazenda J022 Sem Contexto')",
    )
    .bind(EMPRESA_A)
    .execute(&mut *tx)
    .await
    .expect_err("sem contexto não cria");
    assert_eq!(codigo(&criar).as_deref(), Some("42501"));
    tx.rollback().await.unwrap();

    let mut tx = como_app(&pool, None).await;
    let renomear = sqlx::query("UPDATE app.fazenda SET nome='Tentativa J022' WHERE id=$1")
        .bind(FAZENDA_A)
        .execute(&mut *tx)
        .await
        .unwrap()
        .rows_affected();
    assert_eq!(renomear, 0);
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn nome_duplicado_ativo_e_recusado_e_arquivado_libera() {
    let pool = common::banco().await;
    semear(&pool).await;
    // Fazenda ativa com nome X na empresa A (dono do banco, sem RLS). Arquivada, o nome volta a ficar livre.
    let existente: i64 = sqlx::query_scalar(
        "INSERT INTO app.fazenda (empresa_id,nome) VALUES ($1,'Fazenda J022 Dup') RETURNING id",
    )
    .bind(EMPRESA_A)
    .fetch_one(&pool)
    .await
    .unwrap();
    let mut tx = como_app(&pool, Some(PESSOA_CRIA)).await;
    let duplicado =
        sqlx::query("INSERT INTO app.fazenda (empresa_id,nome) VALUES ($1,'fazenda j022 dup')")
            .bind(EMPRESA_A)
            .execute(&mut *tx)
            .await
            .expect_err("nome ativo repetido, sem diferenciar maiúscula, recusado");
    assert_eq!(codigo(&duplicado).as_deref(), Some("23505"));
    assert_eq!(
        restricao(&duplicado).as_deref(),
        Some("fazenda_nome_ativo_unico")
    );
    tx.rollback().await.unwrap();

    sqlx::query("UPDATE app.fazenda SET arquivada_em=now(), arquivada_por_id=$2, arquivamento=gen_random_uuid() WHERE id=$1")
        .bind(existente)
        .bind(PESSOA_CRIA)
        .execute(&pool)
        .await
        .unwrap();
    let mut tx = como_app(&pool, Some(PESSOA_CRIA)).await;
    let liberado =
        sqlx::query("INSERT INTO app.fazenda (empresa_id,nome) VALUES ($1,'Fazenda J022 Dup')")
            .bind(EMPRESA_A)
            .execute(&mut *tx)
            .await
            .unwrap()
            .rows_affected();
    assert_eq!(liberado, 1);
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn nome_duplicado_de_sub_area_raiz_e_recusado_mas_nao_entre_pais_diferentes() {
    let pool = common::banco().await;
    semear(&pool).await;
    // ON CONFLICT: o banco de teste é reaproveitado entre execuções; a raiz já gravada numa rodada anterior basta.
    sqlx::query("INSERT INTO app.sub_area (empresa_id,fazenda_id,pai_id,nome,nivel) VALUES (9701,9711,NULL,'Gleba J022 Dup',1) ON CONFLICT DO NOTHING")
        .execute(&pool)
        .await
        .unwrap();
    // Raiz repetida na mesma fazenda: NULLS NOT DISTINCT faz o pai nulo colidir.
    let mut tx = como_app(&pool, Some(PESSOA_CRIA)).await;
    let raiz = sqlx::query("INSERT INTO app.sub_area (empresa_id,fazenda_id,pai_id,nome,nivel) VALUES (9701,9711,NULL,'gleba j022 dup',1)")
        .execute(&mut *tx)
        .await
        .expect_err("raiz repetida recusada");
    assert_eq!(codigo(&raiz).as_deref(), Some("23505"));
    assert_eq!(
        restricao(&raiz).as_deref(),
        Some("sub_area_nome_ativo_unico")
    );
    tx.rollback().await.unwrap();

    // O mesmo nome sob outro pai (a Quadra J022 A) é outra chave: passa.
    let mut tx = como_app(&pool, Some(PESSOA_CRIA)).await;
    let filha = sqlx::query("INSERT INTO app.sub_area (empresa_id,fazenda_id,pai_id,nome,nivel) VALUES (9701,9711,$1,'Gleba J022 Dup',2)")
        .bind(SUB_RAIZ_A)
        .execute(&mut *tx)
        .await
        .unwrap()
        .rows_affected();
    assert_eq!(filha, 1);
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn migracao_0025_nao_estreita_nome_ou_nivel_com_check() {
    let pool = common::banco().await;
    let checks: Vec<String> = sqlx::query_scalar(
        "SELECT conname::text FROM pg_constraint
          WHERE conrelid = ANY (ARRAY[
                'app.empresa'::regclass, 'app.fazenda'::regclass,
                'app.sub_area'::regclass, 'app.nivel_divisao'::regclass])
            AND contype = 'c'
            AND conname IN (
                'empresa_nome_ate_200', 'fazenda_nome_ate_200',
                'sub_area_nome_ate_200', 'sub_area_nivel_de_1_a_3',
                'nivel_divisao_de_1_a_3')
          ORDER BY 1",
    )
    .fetch_all(&pool)
    .await
    .unwrap();
    assert!(
        checks.is_empty(),
        "migração aditiva não acrescenta CHECK em tabela existente: {checks:?}"
    );
}

#[tokio::test]
async fn papel_app_sem_bypassrls_e_sem_posse_das_tabelas() {
    let pool = common::banco().await;
    semear(&pool).await;
    let bypass: bool = sqlx::query_scalar("SELECT rolbypassrls FROM pg_roles WHERE rolname='app'")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(!bypass);
    for tabela in ["empresa", "fazenda", "sub_area"] {
        let dono: String = sqlx::query_scalar(
            "SELECT tableowner FROM pg_tables WHERE schemaname='app' AND tablename=$1",
        )
        .bind(tabela)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_ne!(
            dono, "app",
            "tabela {tabela} não pode pertencer ao papel app"
        );
    }
    let apagar: bool =
        sqlx::query_scalar("SELECT has_table_privilege('app', 'app.fazenda', 'DELETE')")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(!apagar);
}
