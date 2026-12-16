#![allow(dead_code)]

use banco::{ChaveCpf, migrar};
use sqlx::{PgPool, Row};

pub const CHAVE_CPF_TESTE: &str = "Y2hhdmUtZGUtdGVzdGUtY2ktMzItYnl0ZXMtLS0tLS0=";

pub fn chave_teste() -> ChaveCpf {
    ChaveCpf::de_texto(CHAVE_CPF_TESTE).expect("chave de teste canônica")
}

pub async fn banco() -> PgPool {
    let url = std::env::var("PHATI_TEST_DATABASE_URL")
        .expect("PHATI_TEST_DATABASE_URL exclusiva exigida para teste de banco descartável");
    let pool = banco::conectar(&url)
        .await
        .expect("conecta no banco descartável");
    migrar(&pool).await.expect("migra banco descartável");
    sqlx::query("INSERT INTO app.rls_segredo (segredo) VALUES (gen_random_bytes(32)) ON CONFLICT DO NOTHING")
        .execute(&pool)
        .await
        .expect("provisiona segredo de teste fora da migração");
    sqlx::query(
        "INSERT INTO app.empresa (id,nome) VALUES (10,'Empresa Sintetica') ON CONFLICT DO NOTHING",
    )
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO app.fazenda (id,empresa_id,nome) VALUES (20,10,'Fazenda Sintetica') ON CONFLICT DO NOTHING").execute(&pool).await.unwrap();
    let chave = chave_teste();
    let cpf_busca = chave.busca("39053344705");
    let cpf_cifrado = chave.cifrar("39053344705").unwrap();
    sqlx::query("INSERT INTO app.pessoa (id,cpf,cpf_busca,cpf_cifrado,senha_hash) VALUES (30,$1,$2,$3,'hash') ON CONFLICT DO NOTHING")
        .bind(banco::valor_legado(30))
        .bind(cpf_busca)
        .bind(cpf_cifrado)
        .execute(&pool)
        .await
        .unwrap();
    pool
}

// Troca só o nome do banco na URL, preservando a query string (ex.: `?sslrootcert=...`).
pub fn url_com_banco(url: &str, banco: &str) -> String {
    let (sem_query, query) = match url.split_once('?') {
        Some((parte, q)) => (parte, Some(q)),
        None => (url, None),
    };
    let base = sem_query
        .rsplit_once('/')
        .map(|(prefixo, _)| prefixo)
        .expect("URL PostgreSQL com caminho de banco");
    match query {
        Some(q) => format!("{base}/{banco}?{q}"),
        None => format!("{base}/{banco}"),
    }
}

pub async fn segredo(pool: &PgPool) -> Vec<u8> {
    sqlx::query_scalar("SELECT segredo FROM app.rls_segredo WHERE id")
        .fetch_one(pool)
        .await
        .unwrap()
}

pub async fn inserir_catalogo(pool: &PgPool) {
    sqlx::query("INSERT INTO app.cargo (id,empresa_id,nome) VALUES (40,10,'Leitura') ON CONFLICT DO NOTHING").execute(pool).await.unwrap();
    sqlx::query("INSERT INTO app.permissao (id,chave) VALUES (50,'ver') ON CONFLICT DO NOTHING")
        .execute(pool)
        .await
        .unwrap();
    // Reusa a permissão 'ver' se o seed sintético já a criou (chave é única no banco).
    sqlx::query("INSERT INTO app.cargo_permissao (cargo_id,permissao_id) SELECT 40,id FROM app.permissao WHERE chave='ver' ON CONFLICT DO NOTHING").execute(pool).await.unwrap();
    sqlx::query("INSERT INTO app.concessao (id,pessoa_id,empresa_id,fazenda_id,cargo_id) VALUES (60,30,10,20,40) ON CONFLICT DO NOTHING").execute(pool).await.unwrap();
    sqlx::query("INSERT INTO app.camada (id,empresa_id,fazenda_id,nome) VALUES (70,10,20,'Camada Sintetica') ON CONFLICT DO NOTHING").execute(pool).await.unwrap();
}

pub async fn count_as_app(pool: &PgPool, tabela: &str) -> i64 {
    let mut conn = pool.acquire().await.unwrap();
    sqlx::query("SET ROLE app")
        .execute(&mut *conn)
        .await
        .unwrap();
    let total = match tabela {
        "empresa" => sqlx::query("SELECT count(*) AS total FROM app.empresa")
            .fetch_one(&mut *conn)
            .await
            .unwrap()
            .get::<i64, _>("total"),
        "fazenda" => sqlx::query("SELECT count(*) AS total FROM app.fazenda")
            .fetch_one(&mut *conn)
            .await
            .unwrap()
            .get::<i64, _>("total"),
        "camada" => sqlx::query("SELECT count(*) AS total FROM app.camada")
            .fetch_one(&mut *conn)
            .await
            .unwrap()
            .get::<i64, _>("total"),
        _ => panic!("tabela de teste não permitida"),
    };
    sqlx::query("RESET ROLE").execute(&mut *conn).await.unwrap();
    total
}

// Contexto montado à mão, com assinaturas válidas para as strings dadas, sem passar pela validação do
// Rust: serve para provar que o próprio banco recusa lista malformada (app.contexto_valido).
pub async fn contexto_bruto(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    segredo: &[u8],
    pessoa: i64,
    plataforma: &str,
    empresas: &str,
    empresas_de_fazendas: &str,
    fazendas: &str,
) {
    let txid: i64 = sqlx::query_scalar("SELECT txid_current()::bigint")
        .fetch_one(&mut **tx)
        .await
        .unwrap();
    let assinatura = banco::assinatura(
        segredo,
        txid,
        plataforma,
        empresas,
        empresas_de_fazendas,
        fazendas,
    );
    let assinatura_pessoa = banco::assinatura_pessoa(segredo, txid, pessoa);
    sqlx::query(
        "SELECT set_config('app.pessoa',$1,true), set_config('app.plataforma',$2,true), set_config('app.empresas',$3,true), set_config('app.empresas_de_fazendas',$4,true), set_config('app.fazendas',$5,true), set_config('app.assinatura',$6,true), set_config('app.assinatura_pessoa',$7,true)",
    )
    .bind(pessoa.to_string())
    .bind(plataforma)
    .bind(empresas)
    .bind(empresas_de_fazendas)
    .bind(fazendas)
    .bind(assinatura)
    .bind(assinatura_pessoa)
    .execute(&mut **tx)
    .await
    .unwrap();
}
