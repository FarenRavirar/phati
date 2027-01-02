mod common;

use sqlx::PgPool;

// Spec 023 T1.5: colunas, restrições e acesso que a migração 0027 acrescenta ao catálogo da 020.
// Dado sintético; cada teste cria a empresa própria (common::empresa) e, quando preciso, o tema e o estudo.

fn codigo_erro(erro: sqlx::Error) -> String {
    erro.as_database_error()
        .and_then(|e| e.code().map(|c| c.into_owned()))
        .unwrap_or_else(|| panic!("erro sem código SQLSTATE: {erro:?}"))
}

async fn tema(pool: &PgPool, empresa: i64, nome: &str) -> i64 {
    sqlx::query_scalar("INSERT INTO app.tema (empresa_id, nome) VALUES ($1, $2) RETURNING id")
        .bind(empresa)
        .bind(nome)
        .fetch_one(pool)
        .await
        .unwrap()
}

async fn camada(pool: &PgPool, empresa: i64, fazenda: i64, nome: &str) -> i64 {
    sqlx::query_scalar(
        "INSERT INTO app.camada (empresa_id, fazenda_id, nome) VALUES ($1, $2, $3) RETURNING id",
    )
    .bind(empresa)
    .bind(fazenda)
    .bind(nome)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn estudo(pool: &PgPool, empresa: i64, fazenda: i64, tema_id: i64, nome: &str) -> i64 {
    sqlx::query_scalar(
        "INSERT INTO app.estudo (empresa_id, fazenda_id, tema_id, nome) VALUES ($1, $2, $3, $4) RETURNING id",
    )
    .bind(empresa)
    .bind(fazenda)
    .bind(tema_id)
    .bind(nome)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn envio(
    pool: &PgPool,
    criado_por: i64,
    empresa: i64,
    fazenda: i64,
    tema_id: Option<i64>,
) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(
        "INSERT INTO app.envio_camada (criado_por_id, empresa_id, fazenda_id, tema_id, arquivo_temporario, hash_original, expira_em)
         VALUES ($1, $2, $3, $4, 'temporario-sintetico', repeat('a', 64), now() + interval '1 day') RETURNING id",
    )
    .bind(criado_por)
    .bind(empresa)
    .bind(fazenda)
    .bind(tema_id)
    .fetch_one(pool)
    .await
}

#[tokio::test]
async fn colunas_novas_existem_com_nulidade_e_default_certos() {
    let pool = common::banco().await;
    // Cada linha: tabela, coluna, is_nullable esperado (YES/NO) e default presente (true/false).
    let esperadas: [(&str, &str, &str, bool); 13] = [
        ("tema", "publico_id", "NO", true),
        ("camada", "publico_id", "NO", true),
        ("camada", "origem", "YES", false),
        ("versao_camada", "publico_id", "NO", true),
        ("versao_camada", "compoe_area", "YES", false),
        ("feicao", "publico_id", "NO", true),
        ("estudo", "src_exigido", "NO", true),
        ("envio_camada", "tema_id", "YES", false),
        ("envio_camada", "sistema_original", "YES", false),
        ("envio_camada", "srid_detectado", "YES", false),
        ("envio_camada", "publicado_em", "YES", false),
        ("versao_camada", "numero", "YES", false),
        ("feicao", "geometria", "NO", false),
    ];
    for (tabela, coluna, nulo, tem_default) in esperadas {
        let (is_nullable, default): (String, Option<String>) = sqlx::query_as(
            "SELECT is_nullable::text, column_default FROM information_schema.columns
             WHERE table_schema = 'app' AND table_name = $1 AND column_name = $2",
        )
        .bind(tabela)
        .bind(coluna)
        .fetch_one(&pool)
        .await
        .unwrap_or_else(|e| panic!("coluna {tabela}.{coluna} ausente: {e}"));
        assert_eq!(is_nullable, nulo, "{tabela}.{coluna} nulidade");
        assert_eq!(
            default.is_some(),
            tem_default,
            "{tabela}.{coluna} default: {default:?}"
        );
    }
    let src: String = sqlx::query_scalar("SELECT column_default FROM information_schema.columns WHERE table_schema='app' AND table_name='estudo' AND column_name='src_exigido'")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(
        src, "4674",
        "src_exigido precisa ter SIRGAS 2000 como padrão"
    );
}

#[tokio::test]
async fn publico_id_gerado_por_padrao_e_unico() {
    let pool = common::banco().await;
    let e = common::empresa(&pool).await;
    let nome = format!("Tema UUID {}", common::nanos());
    let t = tema(&pool, e.id, &nome).await;
    let uuid_tema: String =
        sqlx::query_scalar("SELECT publico_id::text FROM app.tema WHERE id = $1")
            .bind(t)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(
        !uuid_tema.is_empty() && uuid_tema != "00000000-0000-0000-0000-000000000000",
        "publico_id gerado pelo padrão"
    );

    // Duplicado recusado: mesmo publico_id em outra camada.
    let c1 = camada(&pool, e.id, e.fazenda_a, "Camada UUID 1").await;
    let uuid_camada: String =
        sqlx::query_scalar("SELECT publico_id::text FROM app.camada WHERE id = $1")
            .bind(c1)
            .fetch_one(&pool)
            .await
            .unwrap();
    let erro = sqlx::query("INSERT INTO app.camada (empresa_id, fazenda_id, nome, publico_id) VALUES ($1, $2, 'Camada UUID 2', $3::text::uuid)")
        .bind(e.id)
        .bind(e.fazenda_a)
        .bind(uuid_camada)
        .execute(&pool)
        .await
        .unwrap_err();
    assert_eq!(
        codigo_erro(erro),
        "23505",
        "publico_id duplicado em camada deve dar unique_violation"
    );
}

async fn versao(pool: &PgPool, empresa: i64, fazenda: i64, camada_id: i64) -> i64 {
    sqlx::query_scalar(
        "INSERT INTO app.versao_camada (empresa_id, fazenda_id, camada_id, vigente) VALUES ($1, $2, $3, false) RETURNING id",
    )
    .bind(empresa)
    .bind(fazenda)
    .bind(camada_id)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn feicao(pool: &PgPool, empresa: i64, fazenda: i64, versao_id: i64, ponto: &str) -> i64 {
    sqlx::query_scalar(
        "INSERT INTO app.feicao (empresa_id, fazenda_id, versao_id, geometria) VALUES ($1, $2, $3, ST_GeomFromText($4, 4326)) RETURNING id",
    )
    .bind(empresa)
    .bind(fazenda)
    .bind(versao_id)
    .bind(ponto)
    .fetch_one(pool)
    .await
    .unwrap()
}

async fn publico_id_de(pool: &PgPool, sql: &'static str, id: i64) -> String {
    sqlx::query_scalar(sql)
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap()
}

// Índice único de publico_id em tema, versao_camada e feicao (migração 0027): repetir o valor de outra linha da
// mesma tabela é recusado com unique_violation. Sem o índice, o UPDATE passa e o teste falha.
#[tokio::test]
async fn publico_id_unico_em_tema_versao_e_feicao() {
    let pool = common::banco().await;
    let e = common::empresa(&pool).await;
    let t1 = tema(&pool, e.id, &format!("Tema UUID A {}", common::nanos())).await;
    let t2 = tema(&pool, e.id, &format!("Tema UUID B {}", common::nanos())).await;
    let c = camada(&pool, e.id, e.fazenda_a, "Camada UUID versoes").await;
    let v1 = versao(&pool, e.id, e.fazenda_a, c).await;
    let v2 = versao(&pool, e.id, e.fazenda_a, c).await;
    let f1 = feicao(&pool, e.id, e.fazenda_a, v1, "POINT(-47 -15)").await;
    let f2 = feicao(&pool, e.id, e.fazenda_a, v2, "POINT(-48 -16)").await;

    // SQL literal por tabela (sem montagem dinâmica): consulta do publico_id e UPDATE que repete o valor de `a` em `b`.
    let casos = [
        (
            "tema",
            "SELECT publico_id::text FROM app.tema WHERE id = $1",
            "UPDATE app.tema SET publico_id = $1::text::uuid WHERE id = $2",
            t1,
            t2,
        ),
        (
            "versao_camada",
            "SELECT publico_id::text FROM app.versao_camada WHERE id = $1",
            "UPDATE app.versao_camada SET publico_id = $1::text::uuid WHERE id = $2",
            v1,
            v2,
        ),
        (
            "feicao",
            "SELECT publico_id::text FROM app.feicao WHERE id = $1",
            "UPDATE app.feicao SET publico_id = $1::text::uuid WHERE id = $2",
            f1,
            f2,
        ),
    ];
    for (tabela, sel, upd, a, b) in casos {
        let uuid_a = publico_id_de(&pool, sel, a).await;
        let uuid_b = publico_id_de(&pool, sel, b).await;
        assert_ne!(uuid_a, uuid_b, "{tabela}: publico_id gerados devem diferir");
        let erro = sqlx::query(upd)
            .bind(&uuid_a)
            .bind(b)
            .execute(&pool)
            .await
            .unwrap_err();
        assert_eq!(
            codigo_erro(erro),
            "23505",
            "publico_id duplicado em {tabela} deve dar unique_violation"
        );
    }
}

#[tokio::test]
async fn src_exigido_zero_ou_negativo_e_recusado() {
    let pool = common::banco().await;
    let e = common::empresa(&pool).await;
    let t = tema(&pool, e.id, &format!("Tema SRC {}", common::nanos())).await;
    let s = estudo(
        &pool,
        e.id,
        e.fazenda_a,
        t,
        &format!("Estudo SRC {}", common::nanos()),
    )
    .await;
    let padrao: i32 = sqlx::query_scalar("SELECT src_exigido FROM app.estudo WHERE id = $1")
        .bind(s)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(
        padrao, 4674,
        "estudo novo sem informar SRC fica com SIRGAS 2000"
    );
    for valor in [0_i32, -1] {
        let erro = sqlx::query("UPDATE app.estudo SET src_exigido = $1 WHERE id = $2")
            .bind(valor)
            .bind(s)
            .execute(&pool)
            .await
            .unwrap_err();
        assert_eq!(
            codigo_erro(erro),
            "23514",
            "src_exigido={valor} deve violar CHECK"
        );
    }
    sqlx::query("UPDATE app.estudo SET src_exigido = 31982 WHERE id = $1")
        .bind(s)
        .execute(&pool)
        .await
        .expect("SRC positivo é aceito");
}

#[tokio::test]
async fn origem_em_branco_e_recusada_nula_e_aceita() {
    let pool = common::banco().await;
    let e = common::empresa(&pool).await;
    let c = camada(
        &pool,
        e.id,
        e.fazenda_a,
        &format!("Camada Origem {}", common::nanos()),
    )
    .await;
    let origem: Option<String> = sqlx::query_scalar("SELECT origem FROM app.camada WHERE id = $1")
        .bind(c)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert!(
        origem.is_none(),
        "origem não informada fica NULL, nunca texto vazio"
    );
    for valor in ["", "   ", "\t"] {
        let erro = sqlx::query("UPDATE app.camada SET origem = $1 WHERE id = $2")
            .bind(valor)
            .bind(c)
            .execute(&pool)
            .await
            .unwrap_err();
        assert_eq!(
            codigo_erro(erro),
            "23514",
            "origem em branco {valor:?} deve violar CHECK"
        );
    }
    sqlx::query("UPDATE app.camada SET origem = 'Levantamento sintetico' WHERE id = $1")
        .bind(c)
        .execute(&pool)
        .await
        .expect("origem preenchida é aceita");
}

#[tokio::test]
async fn tema_de_outra_empresa_no_envio_e_recusado_pela_fk() {
    let pool = common::banco().await;
    let a = common::empresa(&pool).await;
    let b = common::empresa(&pool).await;
    let tema_a = tema(&pool, a.id, &format!("Tema A {}", common::nanos())).await;
    let tema_b = tema(&pool, b.id, &format!("Tema B {}", common::nanos())).await;
    let criado_por = common::nova_pessoa(&pool, false, None).await;

    let ok = envio(&pool, criado_por, a.id, a.fazenda_a, Some(tema_a)).await;
    assert!(ok.is_ok(), "tema da mesma empresa é aceito: {ok:?}");
    let erro = envio(&pool, criado_por, a.id, a.fazenda_a, Some(tema_b))
        .await
        .unwrap_err();
    assert_eq!(
        codigo_erro(erro),
        "23503",
        "tema de outra empresa deve violar a FK composta"
    );
    let sem_tema = envio(&pool, criado_por, a.id, a.fazenda_a, None).await;
    assert!(
        sem_tema.is_ok(),
        "tema_id nulo não é checado contra tema: {sem_tema:?}"
    );
}

#[tokio::test]
async fn srid_detectado_zero_e_recusado() {
    let pool = common::banco().await;
    let a = common::empresa(&pool).await;
    let criado_por = common::nova_pessoa(&pool, false, None).await;
    let id = envio(&pool, criado_por, a.id, a.fazenda_a, None)
        .await
        .unwrap();
    let erro = sqlx::query("UPDATE app.envio_camada SET srid_detectado = 0 WHERE id = $1")
        .bind(id)
        .execute(&pool)
        .await
        .unwrap_err();
    assert_eq!(
        codigo_erro(erro),
        "23514",
        "srid_detectado=0 deve violar CHECK"
    );
    sqlx::query("UPDATE app.envio_camada SET srid_detectado = 4674 WHERE id = $1")
        .bind(id)
        .execute(&pool)
        .await
        .expect("SRID positivo é aceito");
}

// Spec 023 R6 e spec 009 R4/R5: número único por camada é regra do servidor/domínio, não índice único novo em tabela
// existente. Antes da correção o índice versao_camada_numero_por_camada_idx existia e o INSERT repetido dava 23505.
#[tokio::test]
async fn numero_de_versao_unico_fica_no_dominio_sem_indice_unico_novo() {
    use dominio::catalogo::numero_de_versao_disponivel;

    assert!(numero_de_versao_disponivel(None, &[1, 2]));
    assert!(numero_de_versao_disponivel(Some(3), &[1, 2]));
    assert!(!numero_de_versao_disponivel(Some(1), &[1, 2]));
    assert!(numero_de_versao_disponivel(Some(1), &[2]));

    let pool = common::banco().await;
    let indice: bool = sqlx::query_scalar(
        "SELECT EXISTS (
            SELECT 1 FROM pg_indexes
             WHERE schemaname = 'app' AND indexname = 'versao_camada_numero_por_camada_idx')",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(
        !indice,
        "migração aditiva não cria índice único novo em app.versao_camada"
    );

    let e = common::empresa(&pool).await;
    let c = camada(
        &pool,
        e.id,
        e.fazenda_a,
        &format!("Camada Versao {}", common::nanos()),
    )
    .await;
    let outra = camada(
        &pool,
        e.id,
        e.fazenda_a,
        &format!("Camada Outra {}", common::nanos()),
    )
    .await;
    let inserir = |numero: Option<i32>, camada_id: i64| {
        sqlx::query("INSERT INTO app.versao_camada (empresa_id, fazenda_id, camada_id, numero) VALUES ($1, $2, $3, $4)")
            .bind(e.id)
            .bind(e.fazenda_a)
            .bind(camada_id)
            .bind(numero)
            .execute(&pool)
    };
    inserir(Some(1), c)
        .await
        .expect("primeira versão 1 é aceita");
    inserir(Some(1), c)
        .await
        .expect("o banco não estreita a tabela existente; o domínio recusa o repetido");
    inserir(Some(1), outra)
        .await
        .expect("mesmo número em outra camada é aceito");
    inserir(None, c)
        .await
        .expect("versão sem número não conflita");
    inserir(None, c)
        .await
        .expect("duas versões sem número não conflitam entre si");
}

#[tokio::test]
async fn indice_parcial_de_pendentes_existe_com_colunas_e_predicado() {
    let pool = common::banco().await;
    let (indexdef,): (String,) = sqlx::query_as(
        "SELECT indexdef FROM pg_indexes WHERE schemaname = 'app' AND indexname = 'envio_camada_pendente_idx'",
    )
    .fetch_one(&pool)
    .await
    .expect("índice envio_camada_pendente_idx existe");
    assert!(
        indexdef.contains("(empresa_id, fazenda_id, expira_em)"),
        "colunas do índice: {indexdef}"
    );
    assert!(
        indexdef.contains("WHERE (publicado_em IS NULL)"),
        "predicado parcial do índice: {indexdef}"
    );
}

#[tokio::test]
async fn rls_com_force_e_contexto_ausente_le_zero_linhas() {
    let pool = common::banco().await;
    for tabela in [
        "tema",
        "estudo",
        "camada",
        "versao_camada",
        "feicao",
        "envio_camada",
    ] {
        let forcada: bool = sqlx::query_scalar(
            "SELECT c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'app' AND c.relname = $1",
        )
        .bind(tabela)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(forcada, "app.{tabela} precisa de FORCE ROW LEVEL SECURITY");
    }
    let e = common::empresa(&pool).await;
    camada(
        &pool,
        e.id,
        e.fazenda_a,
        &format!("Camada RLS {}", common::nanos()),
    )
    .await;
    let mut conn = pool.acquire().await.unwrap();
    let com_select: bool =
        sqlx::query_scalar("SELECT has_table_privilege('app', 'app.camada', 'SELECT')")
            .fetch_one(&mut *conn)
            .await
            .unwrap();
    assert!(
        com_select,
        "papel app precisa de SELECT em app.camada (já concedido pela 0001)"
    );
    sqlx::query("SET ROLE app")
        .execute(&mut *conn)
        .await
        .unwrap();
    let visiveis: i64 = sqlx::query_scalar("SELECT count(*) FROM app.camada")
        .fetch_one(&mut *conn)
        .await
        .unwrap();
    sqlx::query("RESET ROLE").execute(&mut *conn).await.unwrap();
    assert_eq!(visiveis, 0, "sem contexto assinado, papel app lê 0 camadas");
}

// `publicar_camada` decidido por app.autorizado (única regra de acesso do banco), sob o papel app.
async fn pode_publicar(
    pool: &PgPool,
    pessoa: i64,
    empresa: i64,
    fazenda: i64,
    segredo: &[u8],
    contexto: (&str, &str, &str),
) -> bool {
    let mut tx = banco::transacao_com_contexto(
        pool, pessoa, "", contexto.0, contexto.1, contexto.2, segredo,
    )
    .await
    .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let ok: bool = sqlx::query_scalar("SELECT app.autorizado($1, $2, NULL, 'publicar_camada')")
        .bind(empresa)
        .bind(fazenda)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    tx.rollback().await.unwrap();
    ok
}

#[tokio::test]
async fn publicar_camada_passa_so_com_a_permissao_na_fazenda() {
    let pool = common::banco().await;
    let segredo = common::segredo(&pool).await;
    let a = common::empresa(&pool).await;
    let b = common::empresa(&pool).await;
    let publicador_a = common::nova_pessoa(&pool, false, None).await;
    let cargo_a = common::cargo_proprio(&pool, a.id, "tecnico", &["publicar_camada"]).await;
    common::conceder(&pool, publicador_a, cargo_a, a.id, Some(a.fazenda_a), &[]).await;
    // Mesma pessoa com a permissão também na empresa B: o contexto só lista A, então B precisa ser negada.
    let cargo_b = common::cargo_proprio(&pool, b.id, "tecnico", &["publicar_camada"]).await;
    common::conceder(&pool, publicador_a, cargo_b, b.id, Some(b.fazenda_a), &[]).await;

    let ctx_a = (a.id.to_string(), a.id.to_string(), a.fazenda_a.to_string());
    let ctx_a = (ctx_a.0.as_str(), ctx_a.1.as_str(), ctx_a.2.as_str());
    // Feliz: quem tem a permissão na fazenda passa.
    assert!(
        pode_publicar(&pool, publicador_a, a.id, a.fazenda_a, &segredo, ctx_a).await,
        "quem tem publicar_camada na fazenda deve passar"
    );
    // Infeliz: outra empresa (B) com contexto só de A não passa, mesmo com concessão lá.
    assert!(
        !pode_publicar(&pool, publicador_a, b.id, b.fazenda_a, &segredo, ctx_a).await,
        "outra empresa não passa"
    );

    // Infeliz: pessoa sem cargo com a permissão.
    let sem_cargo = common::nova_pessoa(&pool, false, None).await;
    let cargo_leitura = common::cargo_proprio(&pool, a.id, "usuario", &["ver"]).await;
    common::conceder(
        &pool,
        sem_cargo,
        cargo_leitura,
        a.id,
        Some(a.fazenda_a),
        &[],
    )
    .await;
    let ctx_sem = (a.id.to_string(), a.id.to_string(), a.fazenda_a.to_string());
    let ctx_sem = (ctx_sem.0.as_str(), ctx_sem.1.as_str(), ctx_sem.2.as_str());
    assert!(
        !pode_publicar(&pool, sem_cargo, a.id, a.fazenda_a, &segredo, ctx_sem).await,
        "cargo sem publicar_camada não passa"
    );

    // Infeliz: concessão só de sub-área não alcança a fazenda inteira para publicar.
    let so_sub = common::nova_pessoa(&pool, false, None).await;
    let sub: i64 = sqlx::query_scalar("INSERT INTO app.sub_area (empresa_id, fazenda_id, nome) VALUES ($1, $2, 'Sub-area sintetica') RETURNING id")
        .bind(a.id)
        .bind(a.fazenda_a)
        .fetch_one(&pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO app.concessao (pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id) VALUES ($1, $2, $3, $4, $5)")
        .bind(so_sub)
        .bind(a.id)
        .bind(a.fazenda_a)
        .bind(sub)
        .bind(cargo_a)
        .execute(&pool)
        .await
        .unwrap();
    let ctx_sub = (a.id.to_string(), a.id.to_string(), a.fazenda_a.to_string());
    let ctx_sub = (ctx_sub.0.as_str(), ctx_sub.1.as_str(), ctx_sub.2.as_str());
    assert!(
        !pode_publicar(&pool, so_sub, a.id, a.fazenda_a, &segredo, ctx_sub).await,
        "concessão só de sub-área não publica na fazenda"
    );
}
