#![allow(dead_code)]

use banco::{ChaveCpf, migrar};
use serde_json::{Map, Value};
use sqlx::{AssertSqlSafe, PgPool, Row};

pub const CHAVE_CPF_TESTE: &str = "Y2hhdmUtZGUtdGVzdGUtY2ktMzItYnl0ZXMtLS0tLS0=";

// Cobertura do subprocesso instrumentado: `env_clear` não pode apagar o perfil do cargo-llvm-cov.
pub fn preservar_perfil(comando: &mut tokio::process::Command) {
    preservar_perfil_std(comando.as_std_mut());
}

pub fn preservar_perfil_std(comando: &mut std::process::Command) {
    if let Ok(valor) = std::env::var("LLVM_PROFILE_FILE") {
        comando.env("LLVM_PROFILE_FILE", valor);
    }
}

pub fn chave_teste() -> ChaveCpf {
    ChaveCpf::de_texto(CHAVE_CPF_TESTE).expect("chave de teste canônica")
}

// Mesma chave em todos os chamadores (crates/banco e crates/web) para serializar a criação dos papéis.
pub const CHAVE_LOCK_PROVISIONAMENTO: i64 = 0x5048_4154_4930_3138;

// Extensões da migração: também são provisionamento privilegiado (superusuário), como os papéis.
// A migração usa CREATE EXTENSION IF NOT EXISTS e roda com o dono NOSUPERUSER/NOCREATEROLE.
async fn aplicar_extensoes(pool: &PgPool) -> Result<(), sqlx::Error> {
    sqlx::raw_sql(
        "CREATE EXTENSION IF NOT EXISTS postgis; CREATE EXTENSION IF NOT EXISTS pgcrypto;",
    )
    .execute(pool)
    .await
    .map(|_| ())
}

pub async fn provisionar_extensoes(pool: &PgPool) {
    aplicar_extensoes(pool)
        .await
        .expect("provisiona extensões da migração");
}

// Papéis, atributos e extensões são provisionamento privilegiado (superusuário), fora da migração (papeis.sql).
// O advisory lock fica no banco administrativo `postgres`: uma trava local em cada banco de teste não
// serializaria processos que provisionam os mesmos papéis em bancos diferentes.
pub async fn provisionar_papeis(pool: &PgPool) {
    let base = std::env::var("PHATI_TEST_DATABASE_URL")
        .expect("PHATI_TEST_DATABASE_URL exclusiva exigida para teste de banco descartável");
    let admin = banco::conectar(&url_com_banco(&base, "postgres"))
        .await
        .expect("conecta banco administrativo para serializar provisionamento");
    sqlx::query("SELECT pg_advisory_lock($1)")
        .bind(CHAVE_LOCK_PROVISIONAMENTO)
        .execute(&admin)
        .await
        .expect("adquire trava de provisionamento de papéis");
    let resultado = sqlx::raw_sql(
        "DO $$ BEGIN
            IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'app') THEN
                BEGIN
                    CREATE ROLE app NOLOGIN NOSUPERUSER NOBYPASSRLS;
                EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
                END;
            END IF;
            IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'phati_migracao') THEN
                BEGIN
                    CREATE ROLE phati_migracao NOLOGIN NOSUPERUSER BYPASSRLS;
                EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
                END;
            END IF;
            IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app' AND (rolsuper OR rolbypassrls OR rolcanlogin)) THEN
                ALTER ROLE app NOLOGIN NOSUPERUSER NOBYPASSRLS;
            END IF;
            IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'phati_migracao' AND (rolsuper OR NOT rolbypassrls OR rolcanlogin)) THEN
                ALTER ROLE phati_migracao NOLOGIN NOSUPERUSER BYPASSRLS;
            END IF;
        END $$;",
    )
    .execute(pool)
    .await
    .map(|_| ());
    let extensoes = if resultado.is_ok() {
        aplicar_extensoes(pool).await
    } else {
        Ok(())
    };
    let desbloqueio = sqlx::query("SELECT pg_advisory_unlock($1)")
        .bind(CHAVE_LOCK_PROVISIONAMENTO)
        .execute(&admin)
        .await;
    admin.close().await;
    resultado.expect("provisiona papéis de teste");
    extensoes.expect("provisiona extensões de teste");
    desbloqueio.expect("libera trava de provisionamento de papéis");
}

pub async fn criar_banco(base: &str, nome: &str) {
    let admin = banco::conectar(&url_com_banco(base, "postgres"))
        .await
        .unwrap();
    provisionar_papeis(&admin).await;
    sqlx::raw_sql(AssertSqlSafe(format!("CREATE DATABASE {nome}")))
        .execute(&admin)
        .await
        .unwrap();
    admin.close().await;
    let novo = banco::conectar(&url_com_banco(base, nome)).await.unwrap();
    provisionar_extensoes(&novo).await;
    novo.close().await;
}

pub async fn limpar_banco(base: &str, nome: &str) {
    let admin = banco::conectar(&url_com_banco(base, "postgres"))
        .await
        .unwrap();
    sqlx::raw_sql(AssertSqlSafe(format!(
        "DROP DATABASE IF EXISTS {nome} WITH (FORCE)"
    )))
    .execute(&admin)
    .await
    .unwrap();
    admin.close().await;
}

pub fn objeto(valor: Value) -> Map<String, Value> {
    valor.as_object().cloned().expect("objeto de teste")
}

pub async fn detalhe_evento(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    pessoa_id: i64,
    acao: &str,
) -> Value {
    let detalhe: String = sqlx::query_scalar(
        "SELECT detalhe::text FROM app.evento_auditoria
         WHERE pessoa_id = $1 AND acao = $2
         ORDER BY id DESC LIMIT 1",
    )
    .bind(pessoa_id)
    .bind(acao)
    .fetch_one(&mut **tx)
    .await
    .unwrap();
    serde_json::from_str(&detalhe).unwrap()
}

pub async fn ler_cpf_protegido(
    pool: &PgPool,
    id: i64,
) -> (String, Option<String>, Option<Vec<u8>>) {
    sqlx::query_as("SELECT cpf, cpf_busca, cpf_cifrado FROM app.pessoa WHERE id = $1")
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap()
}

pub async fn inserir_pessoa_legada(pool: &PgPool, cpf: &str) {
    sqlx::query("INSERT INTO app.pessoa (id, cpf, senha_hash) VALUES (1, $1, 'hash')")
        .bind(cpf)
        .execute(pool)
        .await
        .unwrap();
}

pub async fn registrar_e_conferir_detalhe(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    pessoa_id: i64,
    acao: &str,
    entrada: Value,
    esperado: Value,
) {
    banco::registrar_auditoria(tx, Some(pessoa_id), acao, objeto(entrada))
        .await
        .unwrap();
    assert_eq!(
        detalhe_evento(tx, pessoa_id, acao).await,
        esperado,
        "detalhe filtrado da ação {acao}"
    );
}

pub fn assert_erro_acao_desconhecida(erro: banco::ErroBanco, acao: &str) {
    assert!(matches!(
        erro,
        banco::ErroBanco::Auditoria(dominio::auditoria::ErroAuditoria::AcaoDesconhecida(ref nome))
            if nome == acao
    ));
}

pub async fn banco() -> PgPool {
    let url = std::env::var("PHATI_TEST_DATABASE_URL")
        .expect("PHATI_TEST_DATABASE_URL exclusiva exigida para teste de banco descartável");
    let pool = banco::conectar(&url)
        .await
        .expect("conecta no banco descartável");
    provisionar_papeis(&pool).await;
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

fn separar_query(url: &str) -> (&str, Option<&str>) {
    match url.split_once('?') {
        Some((parte, q)) => (parte, Some(q)),
        None => (url, None),
    }
}

// Troca só o nome do banco na URL, preservando a query string (ex.: `?sslrootcert=...`).
pub fn url_com_banco(url: &str, banco: &str) -> String {
    let (sem_query, query) = separar_query(url);
    let base = sem_query
        .rsplit_once('/')
        .map(|(prefixo, _)| prefixo)
        .expect("URL PostgreSQL com caminho de banco");
    match query {
        Some(q) => format!("{base}/{banco}?{q}"),
        None => format!("{base}/{banco}"),
    }
}

pub fn url_com_usuario(url: &str, usuario: &str) -> String {
    let (sem_query, query) = separar_query(url);
    let (esquema, resto) = sem_query
        .split_once("://")
        .expect("URL PostgreSQL com esquema");
    let barra = resto
        .find('/')
        .expect("URL PostgreSQL com caminho de banco");
    let (autoridade, caminho) = resto.split_at(barra);
    let host_porta = autoridade
        .rsplit_once('@')
        .map_or(autoridade, |(_, host)| host);
    let mut nova = format!("{esquema}://{usuario}@{host_porta}{caminho}");
    // SQLx 0.9.1 lê `?user=` por cima do usuário da autoridade; removê-lo mantém os demais parâmetros.
    let query = query
        .map(|q| {
            q.split('&')
                .filter(|parametro| {
                    let chave = parametro.split('=').next().unwrap_or("");
                    !chave.eq_ignore_ascii_case("user")
                })
                .collect::<Vec<_>>()
                .join("&")
        })
        .filter(|q| !q.is_empty());
    if let Some(q) = query {
        nova.push('?');
        nova.push_str(&q);
    }
    nova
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
