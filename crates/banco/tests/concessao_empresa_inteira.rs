// Spec 020 T5.13 (R33, R14): concessão de empresa inteira (Django `concessao.fazenda` nulo; 14 de 19 medidas em
// 2026-12-20) cobre todas as fazendas da empresa, e só delas. Dados sintéticos; banco descartável (common::banco).
mod common;

use banco::{escopo_da_pessoa, transacao_com_contexto};
use sqlx::PgPool;

fn codigo_de(erro: sqlx::Error) -> String {
    erro.as_database_error()
        .and_then(|e| e.code().map(|c| c.to_string()))
        .unwrap_or_else(|| format!("sem código: {erro}"))
}

// Pessoa sintética nova (CPF e busca são UUIDs gerados aqui).
async fn nova_pessoa(pool: &PgPool) -> i64 {
    sqlx::query_scalar(
        "INSERT INTO app.pessoa (cpf, cpf_busca, senha_hash) VALUES (gen_random_uuid()::text, gen_random_uuid()::text, 'hash') RETURNING id",
    )
    .fetch_one(pool)
    .await
    .unwrap()
}

// Fazenda nova na empresa dada (o banco de teste já tem a fazenda 20 da empresa 10).
async fn nova_fazenda(pool: &PgPool, empresa: i64) -> i64 {
    sqlx::query_scalar("INSERT INTO app.fazenda (empresa_id, nome) VALUES ($1, 'Fazenda extra ' || gen_random_uuid()::text) RETURNING id")
        .bind(empresa)
        .fetch_one(pool)
        .await
        .unwrap()
}

// Concessão de empresa inteira (fazenda nula) de uma pessoa para o cargo 40 (leitura) da empresa 10.
async fn conceder_empresa_inteira(pool: &PgPool, pessoa: i64, empresa: i64) -> i64 {
    sqlx::query_scalar(
        "INSERT INTO app.concessao (pessoa_id, empresa_id, fazenda_id, cargo_id) VALUES ($1, $2, NULL, 40) RETURNING id",
    )
    .bind(pessoa)
    .bind(empresa)
    .fetch_one(pool)
    .await
    .unwrap()
}

// Fazendas da empresa lidas pelo dono da conexão de teste (sem RLS): referência para comparar o escopo.
async fn fazendas_da_empresa(pool: &PgPool, empresa: i64) -> Vec<i64> {
    sqlx::query_scalar("SELECT id FROM app.fazenda WHERE empresa_id = $1 ORDER BY id")
        .bind(empresa)
        .fetch_all(pool)
        .await
        .unwrap()
}

// Contexto assinado do escopo calculado pelo banco, como papel app, lendo as fazendas da empresa.
async fn fazendas_visiveis(pool: &PgPool, pessoa: i64, empresa: i64) -> Vec<i64> {
    let segredo = common::segredo(pool).await;
    let escopo = escopo_da_pessoa(pool, pessoa, &segredo).await.unwrap();
    let mut tx = transacao_com_contexto(
        pool,
        pessoa,
        &escopo.plataforma,
        &escopo.empresas,
        &escopo.empresas_de_fazendas,
        &escopo.fazendas,
        &segredo,
    )
    .await
    .unwrap();
    sqlx::query("SET LOCAL ROLE app")
        .execute(&mut *tx)
        .await
        .unwrap();
    let ids: Vec<i64> =
        sqlx::query_scalar("SELECT id FROM app.fazenda WHERE empresa_id = $1 ORDER BY id")
            .bind(empresa)
            .fetch_all(&mut *tx)
            .await
            .unwrap();
    tx.rollback().await.unwrap();
    ids
}

#[tokio::test]
async fn concessao_de_empresa_inteira_alcança_todas_as_fazendas_da_empresa() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    let extra = nova_fazenda(&pool, 10).await;
    let pessoa = nova_pessoa(&pool).await;
    conceder_empresa_inteira(&pool, pessoa, 10).await;
    // Caminho feliz: o escopo é exatamente as fazendas da empresa 10 (fixture, extra e as de outros testes do banco
    // compartilhado). A referência vem do dono da conexão, sem RLS.
    // Banco compartilhado: outros testes podem criar fazendas da empresa 10 em paralelo. Por isso a referência é
    // cercada: as fazendas lidas antes e depois da consulta de escopo delimitam o que deveria estar visível.
    let antes = fazendas_da_empresa(&pool, 10).await;
    let visiveis = fazendas_visiveis(&pool, pessoa, 10).await;
    let depois = fazendas_da_empresa(&pool, 10).await;
    assert!(
        visiveis.contains(&20) && visiveis.contains(&extra),
        "visíveis: {visiveis:?}"
    );
    assert!(
        antes.iter().all(|f| visiveis.contains(f)),
        "toda fazenda da empresa já existente antes da consulta deveria estar visível: {antes:?} vs {visiveis:?}"
    );
    assert!(
        visiveis.iter().all(|f| depois.contains(f)),
        "nenhuma fazenda visível pode ser de outra empresa: {visiveis:?} vs {depois:?}"
    );
    // A autorização da fazenda extra passa pela mesma função que a RLS usa.
    let segredo = common::segredo(&pool).await;
    let escopo = escopo_da_pessoa(&pool, pessoa, &segredo).await.unwrap();
    let mut tx = transacao_com_contexto(
        &pool,
        pessoa,
        &escopo.plataforma,
        &escopo.empresas,
        &escopo.empresas_de_fazendas,
        &escopo.fazendas,
        &segredo,
    )
    .await
    .unwrap();
    let autorizado: bool = sqlx::query_scalar("SELECT app.autorizado(10, $1, NULL, 'ver')")
        .bind(extra)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert!(
        autorizado,
        "concessão de empresa inteira deveria autorizar a fazenda extra"
    );
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn concessao_de_empresa_inteira_nao_alcanca_outra_empresa() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    let outra = sqlx::query_scalar::<_, i64>("INSERT INTO app.empresa (nome) VALUES ('Empresa outra ' || gen_random_uuid()::text) RETURNING id")
        .fetch_one(&pool)
        .await
        .unwrap();
    let fazenda_outra = nova_fazenda(&pool, outra).await;
    let pessoa = nova_pessoa(&pool).await;
    conceder_empresa_inteira(&pool, pessoa, 10).await;
    // Negativo: a pessoa tem concessão só na empresa 10; a fazenda da outra empresa fica fora.
    assert!(
        fazendas_visiveis(&pool, pessoa, outra).await.is_empty(),
        "empresa inteira vazou para outra empresa"
    );
    let segredo = common::segredo(&pool).await;
    let escopo = escopo_da_pessoa(&pool, pessoa, &segredo).await.unwrap();
    let mut tx = transacao_com_contexto(
        &pool,
        pessoa,
        &escopo.plataforma,
        &escopo.empresas,
        &escopo.empresas_de_fazendas,
        &escopo.fazendas,
        &segredo,
    )
    .await
    .unwrap();
    let autorizado: bool = sqlx::query_scalar("SELECT app.autorizado($1, $2, NULL, 'ver')")
        .bind(outra)
        .bind(fazenda_outra)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert!(
        !autorizado,
        "concessão da empresa 10 não pode autorizar fazenda da outra empresa"
    );
    tx.rollback().await.unwrap();
}

#[tokio::test]
async fn concessao_de_empresa_inteira_revogada_nao_alcanca_nada() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    let pessoa = nova_pessoa(&pool).await;
    let concessao = conceder_empresa_inteira(&pool, pessoa, 10).await;
    assert!(
        !fazendas_visiveis(&pool, pessoa, 10).await.is_empty(),
        "antes da revogação"
    );
    sqlx::query("UPDATE app.concessao SET revogada_em = now() WHERE id = $1")
        .bind(concessao)
        .execute(&pool)
        .await
        .unwrap();
    assert!(
        fazendas_visiveis(&pool, pessoa, 10).await.is_empty(),
        "revogada ainda alcança a empresa"
    );
}

#[tokio::test]
async fn sub_area_exige_fazenda_na_concessao() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    let pessoa = nova_pessoa(&pool).await;
    let sub_area: i64 = sqlx::query_scalar("INSERT INTO app.sub_area (empresa_id, fazenda_id, nome) VALUES (10, 20, 'Quadra sintetica ' || gen_random_uuid()::text) RETURNING id")
        .fetch_one(&pool)
        .await
        .unwrap();
    // Infeliz: sub-área sem fazenda recusada pelo CHECK (23514).
    let recusada = sqlx::query("INSERT INTO app.concessao (pessoa_id, empresa_id, fazenda_id, cargo_id, sub_area_id) VALUES ($1, 10, NULL, 40, $2)")
        .bind(pessoa)
        .bind(sub_area)
        .execute(&pool)
        .await;
    assert_eq!(codigo_de(recusada.unwrap_err()), "23514");
    // Feliz: a mesma sub-área com a fazenda dela passa.
    sqlx::query("INSERT INTO app.concessao (pessoa_id, empresa_id, fazenda_id, cargo_id, sub_area_id) VALUES ($1, 10, 20, 40, $2)")
        .bind(pessoa)
        .bind(sub_area)
        .execute(&pool)
        .await
        .unwrap();
}

// Prova da FK própria da empresa (0003): existe no catálogo com a definição esperada. Sem fazenda, a FK composta
// (empresa_id, cargo_id) de 0001 também recusa empresa inexistente; por isso a existência é medida no catálogo, não
// pelo erro do INSERT.
#[tokio::test]
async fn concessao_empresa_fk_existe_no_catalogo() {
    let pool = common::banco().await;
    let (quantidade, definicao): (i64, Option<String>) = sqlx::query_as(
        "SELECT count(*), max(pg_get_constraintdef(oid)) FROM pg_constraint
          WHERE conrelid = 'app.concessao'::regclass AND conname = 'concessao_empresa_fk' AND contype = 'f'
            AND confrelid = 'app.empresa'::regclass",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        quantidade, 1,
        "concessao_empresa_fk precisa existir como FK para app.empresa"
    );
    assert_eq!(
        definicao.as_deref(),
        Some("FOREIGN KEY (empresa_id) REFERENCES app.empresa(id)"),
        "definição de concessao_empresa_fk diferente da migration 0003"
    );
}

// Comportamento: empresa inexistente com fazenda nula é recusada com 23503 pela FK composta de 0001, que é a
// constraint que dispara aqui (o nome do erro prova qual FK recusou).
#[tokio::test]
async fn concessao_empresa_inexistente_cai_na_fk_composta() {
    let pool = common::banco().await;
    common::inserir_catalogo(&pool).await;
    let pessoa = nova_pessoa(&pool).await;
    let recusada = sqlx::query("INSERT INTO app.concessao (pessoa_id, empresa_id, fazenda_id, cargo_id) VALUES ($1, 9999999, NULL, 40)")
        .bind(pessoa)
        .execute(&pool)
        .await;
    let erro = recusada.unwrap_err();
    let nome = erro
        .as_database_error()
        .and_then(|e| e.constraint().map(str::to_owned));
    assert_eq!(codigo_de(erro), "23503");
    assert_eq!(nome.as_deref(), Some("concessao_empresa_id_cargo_id_fkey"));
}
