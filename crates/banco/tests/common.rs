#![allow(dead_code)]

use banco::concessoes::NovaConcessao;
use banco::convite::{
    ErroConvidar, Escopo, NovoConvite, ResultadoConvite, Situacao, convidar_por_cpf, pode_convidar,
};
use banco::empresa::{EmpresaCriada, ErroCriarEmpresa, NovaEmpresa, criar_empresa_com_titular};
use banco::{ChaveCpf, migrar};
use base64::{Engine as _, engine::general_purpose::URL_SAFE};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use sqlx::postgres::PgConnectOptions;
use sqlx::postgres::PgPoolOptions;
use sqlx::{AssertSqlSafe, PgPool, Postgres, Row};
use std::borrow::Cow;
use std::str::FromStr;

// Chaves de teste derivadas em tempo de execução (SHA-256 de um rótulo): nenhum literal de chave no código.
// Chave de teste de 32 bytes no base64url canônico, derivada do rótulo (mesma entrada, mesma chave).
pub fn chave_derivada(rotulo: &str) -> String {
    URL_SAFE.encode(Sha256::digest(rotulo.as_bytes()))
}

pub fn chave_cpf_teste() -> String {
    chave_derivada("chave-cpf-destino-teste")
}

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
    ChaveCpf::de_texto(&chave_cpf_teste()).expect("chave de teste canônica")
}

// Mesma chave em todos os chamadores (crates/banco e crates/web) para serializar a criação dos papéis.
pub const CHAVE_LOCK_PROVISIONAMENTO: i64 = 0x5048_4154_4930_3138;

// Serializa a instalação da barreira de CREATE TRIGGER no banco compartilhado (chamadas paralelas de common::banco).
const CHAVE_LOCK_BARREIRA_GATILHO: i64 = 0x5048_4154_4930_3232;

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

// Funções de uma migração, com dono `phati_migracao`: PUBLIC sem EXECUTE, e o papel app executa só o que `app_executa` diz.
pub async fn conferir_funcoes_dono(su: &PgPool, funcoes: &[(&str, bool)]) {
    for (funcao, app_executa) in funcoes {
        let dono_da_funcao: String = sqlx::query_scalar(AssertSqlSafe(format!(
            "SELECT pg_get_userbyid(p.proowner)::text FROM pg_proc p WHERE p.oid = '{funcao}'::regprocedure"
        )))
        .fetch_one(su)
        .await
        .unwrap();
        assert_eq!(
            dono_da_funcao, "phati_migracao",
            "{funcao} com o dono da migração"
        );
        let publico: bool = sqlx::query_scalar(AssertSqlSafe(format!(
            "SELECT has_function_privilege('public', '{funcao}', 'EXECUTE')"
        )))
        .fetch_one(su)
        .await
        .unwrap();
        assert!(!publico, "{funcao}: PUBLIC não executa");
        let app: bool = sqlx::query_scalar(AssertSqlSafe(format!(
            "SELECT has_function_privilege('app', '{funcao}', 'EXECUTE')"
        )))
        .fetch_one(su)
        .await
        .unwrap();
        assert_eq!(app, *app_executa, "{funcao}: o papel app executa");
    }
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

/// Cria o banco e os papéis (idempotente no cluster) e torna `dono` o dono do banco. Devolve o pool do admin (postgres), usado na limpeza.
pub async fn criar_banco_dono(base: &str, nome: &str, dono: &str) -> PgPool {
    let admin = PgPool::connect(&url_com_banco(base, "postgres"))
        .await
        .unwrap();
    sqlx::query(AssertSqlSafe(format!(
        "DROP DATABASE IF EXISTS \"{nome}\" WITH (FORCE)"
    )))
    .execute(&admin)
    .await
    .unwrap();
    sqlx::query(AssertSqlSafe(format!("CREATE DATABASE \"{nome}\"")))
        .execute(&admin)
        .await
        .unwrap();
    sqlx::query(AssertSqlSafe(format!(
        "DO $$ BEGIN
           -- Testes do mesmo binário rodam em paralelo: a checagem de existência sozinha corre (duas criações ao mesmo tempo).
           BEGIN
             CREATE ROLE {dono} NOLOGIN NOSUPERUSER NOBYPASSRLS;
           EXCEPTION WHEN duplicate_object OR unique_violation THEN
             NULL;
           END;
         END $$"
    )))
    .execute(&admin)
    .await
    .unwrap();
    // Como em produção, o dono é dono do banco (e do schema public, abaixo), senão não cria objetos.
    sqlx::query(AssertSqlSafe(format!(
        "ALTER DATABASE \"{nome}\" OWNER TO {dono}"
    )))
    .execute(&admin)
    .await
    .unwrap();
    admin
}

/// Pool do papel dono: cada conexão faz SET ROLE e não tem BYPASSRLS. Não basta para migrar: uma migração com RESET ROLE
/// devolve a sessão ao superusuário. Para migrar como dono, use `conexao_do_dono` e reafirme antes de cada migração.
pub async fn pool_do_dono(base: &str, nome: &str, dono: &str) -> PgPool {
    let dono = dono.to_owned();
    PgPoolOptions::new()
        .max_connections(2)
        .after_connect(move |conexao, _| {
            let dono = dono.clone();
            Box::pin(async move {
                sqlx::query(AssertSqlSafe(format!("SET ROLE {dono}")))
                    .execute(&mut *conexao)
                    .await?;
                Ok(())
            })
        })
        .connect(&url_com_banco(base, nome))
        .await
        .unwrap()
}

/// Conexão do papel dono com o SET ROLE conferido agora. O SET ROLE do `after_connect` de `pool_do_dono` não basta:
/// as migrações 0009 e 0011 terminam com RESET ROLE, que devolve o papel à sessão (superusuário, com BYPASSRLS).
pub async fn conexao_do_dono(
    pool: &PgPool,
    dono: &str,
) -> sqlx::pool::PoolConnection<sqlx::Postgres> {
    let mut conexao = pool.acquire().await.unwrap();
    reafirmar_dono(&mut conexao, dono).await;
    conexao
}

/// Reafirma o papel dono numa conexão já aberta e confere o `current_user`: sem isso o teste pode passar como superusuário.
pub async fn reafirmar_dono(conexao: &mut sqlx::PgConnection, dono: &str) {
    sqlx::query(AssertSqlSafe(format!("SET ROLE {dono}")))
        .execute(&mut *conexao)
        .await
        .unwrap();
    let quem: String = sqlx::query_scalar("SELECT current_user::text")
        .fetch_one(&mut *conexao)
        .await
        .unwrap();
    assert_eq!(quem, dono, "a conexão de migração precisa ser o papel dono");
}

/// Banco próprio com o papel dono, o superusuário e o admin (usado na limpeza). Dono sem BYPASSRLS, membro de phati_migracao (como `servidor/banco/papeis.sql`), dono do schema public.
pub async fn preparar_banco_dono(base: &str, nome: &str, dono: &str) -> (PgPool, PgPool, PgPool) {
    let admin = criar_banco_dono(base, nome, dono).await;
    // Superusuário só para a extensão (a 0001 usa IF NOT EXISTS) e para gravar a semente, que ignora RLS.
    let su = PgPool::connect(&url_com_banco(base, nome)).await.unwrap();
    provisionar_papeis(&su).await;
    // O dono é membro de phati_migracao (a 0001 põe a posse nesse papel).
    sqlx::query(AssertSqlSafe(format!("GRANT phati_migracao TO {dono}")))
        .execute(&admin)
        .await
        .unwrap();
    sqlx::query("CREATE EXTENSION IF NOT EXISTS postgis")
        .execute(&su)
        .await
        .unwrap();
    sqlx::query(AssertSqlSafe(format!(
        "ALTER SCHEMA public OWNER TO {dono}"
    )))
    .execute(&su)
    .await
    .unwrap();
    let pool_dono = pool_do_dono(base, nome, dono).await;
    (admin, su, pool_dono)
}

// `migrador` é o `sqlx::migrate!()` de quem chama: o macro fica fora deste arquivo, que o web também compila por #[path].
/// Aplica pelo dono as migrações de versão menor que `limite`, em ordem (o runner de produção).
pub async fn aplicar_ate_versao(
    conexao: &mut sqlx::PgConnection,
    mut migrador: sqlx::migrate::Migrator,
    limite: i64,
) {
    migrador.migrations = Cow::Owned(
        migrador
            .migrations
            .iter()
            .filter(|m| m.version < limite)
            .cloned()
            .collect(),
    );
    migrador
        .run(conexao)
        .await
        .expect("migrações anteriores aplicadas pelo dono");
}

/// Aplica pelo dono só a migração de versão `versao`, sobre o estado que já estiver no banco.
pub async fn aplicar_so_versao(
    conexao: &mut sqlx::PgConnection,
    mut migrador: sqlx::migrate::Migrator,
    versao: i64,
) -> Result<(), sqlx::migrate::MigrateError> {
    migrador.migrations = Cow::Owned(
        migrador
            .migrations
            .iter()
            .filter(|m| m.version == versao)
            .cloned()
            .collect(),
    );
    migrador.set_ignore_missing(true);
    migrador.run(conexao).await
}

/// Faz a sessão ser o próprio dono (`session_user` e `current_user`), como o serviço `migracao` em produção
/// (`DATABASE_URL` com o dono). Só `SET ROLE` deixaria o `session_user` no superusuário.
pub async fn assumir_sessao_do_dono(conexao: &mut sqlx::PgConnection, dono: &str) {
    sqlx::query(AssertSqlSafe(format!("SET SESSION AUTHORIZATION {dono}")))
        .execute(&mut *conexao)
        .await
        .unwrap();
    let sessao: String = sqlx::query_scalar("SELECT session_user::text")
        .fetch_one(&mut *conexao)
        .await
        .unwrap();
    assert_eq!(sessao, dono, "a sessão da migração precisa ser o dono");
}

/// Derruba o banco de teste criado por `preparar_banco_dono` (forçado, com conexões abertas).
pub async fn descartar_banco(admin: &PgPool, nome: &str) {
    sqlx::query(AssertSqlSafe(format!(
        "DROP DATABASE \"{nome}\" WITH (FORCE)"
    )))
    .execute(admin)
    .await
    .unwrap();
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

// Fixture do banco Django sintético (T5.13/T5.15). Só dado inventado: ver comentário no topo do bloco.
pub const DJANGO_SINTETICO_SQL: &str = r##"
-- Banco Django sintético para o teste da importação (spec 020 T5.13/T5.15, R33). Só dado inventado:
-- CPFs de teste, nomes "Sintetica", e-mails em domínio .invalido. Os tokens `cpf_cifrado` são placeholders
-- ({CIFRA_UM}, {CIFRA_DOIS}) trocados em `par_importacao` por tokens Fernet da chave de origem derivada em tempo de execução.
-- Mesma forma (colunas e tipos) das tabelas do Django medidas em 2026-12-20; sem FK, para o fixture ser pequeno.

CREATE TABLE pessoa (id bigint PRIMARY KEY, senha varchar NOT NULL, ultimo_acesso timestamptz, nome varchar NOT NULL,
    email varchar NOT NULL, cpf_busca varchar NOT NULL, cpf_cifrado text NOT NULL, senha_temporaria_ate timestamptz,
    deve_trocar_senha boolean NOT NULL, falhas_consecutivas integer NOT NULL, bloqueada_ate timestamptz,
    administrador_plataforma boolean NOT NULL, empresa_origem_id bigint);
CREATE TABLE empresa (id bigint PRIMARY KEY, nome varchar NOT NULL, criada_em timestamptz NOT NULL, titular_id bigint,
    arquivada_em timestamptz, arquivada_por_id bigint, arquivamento uuid);
CREATE TABLE categoria_dado (id bigint PRIMARY KEY, nome varchar NOT NULL, empresa_id bigint NOT NULL,
    arquivada_em timestamptz, arquivada_por_id bigint, arquivamento uuid, chave varchar);
CREATE TABLE fazenda (id bigint PRIMARY KEY, nome varchar NOT NULL, criada_em timestamptz NOT NULL, empresa_id bigint NOT NULL,
    arquivada_em timestamptz, arquivada_por_id bigint, arquivamento uuid, municipio varchar NOT NULL);
CREATE TABLE nivel_divisao (id bigint PRIMARY KEY, nivel smallint NOT NULL, nome varchar NOT NULL, empresa_id bigint NOT NULL);
CREATE TABLE sub_area (id bigint PRIMARY KEY, nivel smallint NOT NULL, nome varchar NOT NULL, caminho text NOT NULL,
    empresa_id bigint NOT NULL, fazenda_id bigint NOT NULL, pai_id bigint, arquivada_em timestamptz,
    arquivada_por_id bigint, arquivamento uuid);
CREATE TABLE cargo (id bigint PRIMARY KEY, nome varchar NOT NULL, base varchar NOT NULL, empresa_id bigint NOT NULL,
    versao integer NOT NULL, de_base boolean NOT NULL);
CREATE TABLE permissao (codigo varchar PRIMARY KEY, descricao varchar NOT NULL, delegavel boolean NOT NULL);
CREATE TABLE cargo_permissao (id bigint PRIMARY KEY, cargo_id bigint NOT NULL, permissao_id varchar NOT NULL);
CREATE TABLE concessao (id bigint PRIMARY KEY, inicio timestamptz NOT NULL, fim timestamptz, revogada_em timestamptz,
    cargo_id bigint NOT NULL, concedida_por_id bigint NOT NULL, empresa_id bigint NOT NULL, fazenda_id bigint,
    pessoa_id bigint NOT NULL, revogada_por_id bigint, sub_area_id bigint);
CREATE TABLE convite (id bigint PRIMARY KEY, inicio timestamptz, fim timestamptz, empresa_nome varchar NOT NULL,
    cargo_nome varchar NOT NULL, criado_em timestamptz NOT NULL, expira_em timestamptz NOT NULL, aceito_em timestamptz,
    recusado_em timestamptz, cancelado_em timestamptz, enviado_em timestamptz NOT NULL, envios smallint NOT NULL,
    cargo_id bigint NOT NULL, convidado_por_id bigint NOT NULL, empresa_id bigint NOT NULL, fazenda_id bigint,
    pessoa_id bigint NOT NULL, sub_area_id bigint);
CREATE TABLE concessao_categoria (id bigint PRIMARY KEY, concessao_id bigint NOT NULL, categoria_id bigint NOT NULL);
CREATE TABLE convite_categoria (id bigint PRIMARY KEY, categoria_id bigint NOT NULL, convite_id bigint NOT NULL);
CREATE TABLE pedido_redefinicao (id bigint PRIMARY KEY, hash_segredo varchar NOT NULL, expira_em timestamptz NOT NULL,
    usado_em timestamptz, tentativas smallint NOT NULL, pessoa_id bigint NOT NULL, solicitado_por_id bigint);
CREATE TABLE uso_acao (id bigint PRIMARY KEY, acao varchar NOT NULL, contagem integer NOT NULL, ultimo_uso timestamptz,
    fixado boolean NOT NULL, oculto boolean NOT NULL, pessoa_id bigint NOT NULL);
CREATE TABLE evento_auditoria (id bigint PRIMARY KEY, pessoa_id bigint, acao varchar NOT NULL, alvo_tipo varchar NOT NULL,
    alvo_id bigint, empresa_id bigint, detalhes jsonb NOT NULL, hora_servidor timestamptz NOT NULL, fazenda_id bigint,
    sub_area_id bigint);
CREATE TABLE catalogo_tema (id bigint PRIMARY KEY, nome varchar NOT NULL, empresa_id bigint NOT NULL,
    arquivada_em timestamptz, arquivada_por_id bigint, arquivamento uuid, descricao text NOT NULL);
CREATE TABLE catalogo_estudo (id bigint PRIMARY KEY, publico_id uuid NOT NULL, nome varchar NOT NULL, empresa_id bigint NOT NULL,
    fazenda_id bigint NOT NULL, tema_id bigint NOT NULL, arquivada_em timestamptz, arquivada_por_id bigint, arquivamento uuid);
CREATE TABLE catalogo_regra (id bigint PRIMARY KEY, codigo varchar NOT NULL, versao integer NOT NULL, tipo varchar NOT NULL,
    parametros jsonb NOT NULL, severidade varchar, mensagem text NOT NULL, criado_por_id bigint, criado_em timestamptz NOT NULL,
    arquivada_em timestamptz, empresa_id bigint NOT NULL);
CREATE TABLE catalogo_camada_esperada (id bigint PRIMARY KEY, arquivada_em timestamptz, arquivamento uuid, sigla varchar NOT NULL,
    nome varchar NOT NULL, descricao text NOT NULL, geometrias text[] NOT NULL, obrigatoriedade varchar NOT NULL,
    ordem_cadastro integer NOT NULL, ordem_desenho integer NOT NULL, empresa_id bigint NOT NULL, tema_id bigint NOT NULL,
    arquivada_por_id bigint);
CREATE TABLE catalogo_esquema_camada (id bigint PRIMARY KEY, versao integer NOT NULL, criado_por_id bigint,
    criado_em timestamptz NOT NULL, camada_esperada_id bigint NOT NULL, empresa_id bigint NOT NULL);
CREATE TABLE catalogo_atributo_esperado (id bigint PRIMARY KEY, nome varchar NOT NULL, rotulo varchar NOT NULL,
    tipo varchar NOT NULL, unidade varchar NOT NULL, obrigatoriedade varchar NOT NULL, dominio jsonb,
    faixa_minima numeric, faixa_maxima numeric, formato varchar NOT NULL, dependencias jsonb NOT NULL, valor_padrao jsonb,
    somente_leitura boolean NOT NULL, mensagem_erro varchar NOT NULL, fonte varchar NOT NULL, metodo varchar NOT NULL,
    derivado boolean NOT NULL, ordem integer NOT NULL, arquivado_em timestamptz, esquema_id bigint NOT NULL, empresa_id bigint NOT NULL);
CREATE TABLE catalogo_marca_atributo (id bigint PRIMARY KEY, nome varchar NOT NULL, rotulo_do_mapa boolean NOT NULL,
    definida_por_id bigint, definida_em timestamptz NOT NULL, camada_esperada_id bigint NOT NULL,
    categoria_dado_id bigint, empresa_id bigint NOT NULL);
CREATE TABLE catalogo_categoria_documento (id bigint PRIMARY KEY, arquivada_em timestamptz, arquivamento uuid, nome varchar NOT NULL,
    validade_usual_dias integer, criada_em timestamptz NOT NULL, arquivada_por_id bigint, empresa_id bigint NOT NULL);
CREATE TABLE catalogo_documento (id bigint PRIMARY KEY, publico_id uuid NOT NULL, origem varchar NOT NULL, link_url varchar NOT NULL,
    nome_exibicao varchar NOT NULL, extensao varchar NOT NULL, mime varchar NOT NULL, tamanho_bytes bigint, sha256 varchar NOT NULL,
    cloud_public_id varchar, cloud_resource_type varchar NOT NULL, cloud_type varchar NOT NULL, cloud_format varchar NOT NULL,
    cloud_tag varchar NOT NULL, validade_em date, estado varchar NOT NULL, criado_em timestamptz NOT NULL,
    arquivado_em timestamptz, eliminado_em timestamptz, justificativa_eliminacao text NOT NULL, chave_envio uuid,
    arquivado_por_id bigint, categoria_dado_id bigint NOT NULL, categoria_documento_id bigint NOT NULL, criado_por_id bigint NOT NULL,
    eliminado_por_id bigint, empresa_id bigint NOT NULL, estudo_id bigint, fazenda_id bigint NOT NULL, revisao_id bigint);
CREATE TABLE catalogo_envio_camada (id bigint PRIMARY KEY, arquivo_temporario varchar NOT NULL, expira_em timestamptz NOT NULL,
    criado_em timestamptz NOT NULL, criado_por_id bigint NOT NULL, empresa_id bigint NOT NULL, fazenda_id bigint NOT NULL,
    hash_original varchar NOT NULL, publico_id uuid NOT NULL, nome_original varchar, nome_camada varchar, tipo varchar,
    estudo_id bigint, camada_esperada_id bigint, camada_id bigint);
-- Tabelas sem dado (zero linhas medidas) e não mapeadas: a importação deve aceitá-las.
CREATE TABLE catalogo_camada (id bigint PRIMARY KEY, nome varchar NOT NULL);
-- Framework e segredo: fora da importação por desenho.
CREATE TABLE django_session (session_key varchar PRIMARY KEY, session_data text NOT NULL, expire_date timestamptz NOT NULL);
CREATE TABLE rls_segredo (id boolean PRIMARY KEY, segredo bytea NOT NULL);

INSERT INTO pessoa VALUES
 (1, 'argon2$argon2id$v=19$m=19456,t=2,p=1$7geYNo+Ct8ZRQsDY66gbDQ$WK7lmGH+p9Q6s+XZoWTXVoI3mJr+u9yFWabdyjypYxs',
  '2026-12-01 10:00+00', 'Pessoa Sintetica Um', 'um@exemplo.invalido', 'busca-origem-1',
  '{CIFRA_UM}',
  NULL, false, 0, NULL, true, 1),
 (2, 'argon2$argon2id$v=19$m=19456,t=2,p=1$7geYNo+Ct8ZRQsDY66gbDQ$WK7lmGH+p9Q6s+XZoWTXVoI3mJr+u9yFWabdyjypYxs',
  NULL, 'Pessoa Sintetica Dois', 'dois@exemplo.invalido', 'busca-origem-2',
  '{CIFRA_DOIS}',
  '2026-12-05 08:00+00', true, 2, '2026-12-06 08:00+00', false, 2);
INSERT INTO empresa VALUES
 (1, 'Empresa Sintetica Um', '2026-01-01 00:00+00', 1, NULL, NULL, NULL),
 (2, 'Empresa Sintetica Dois', '2026-01-02 00:00+00', 2, NULL, NULL, NULL);
INSERT INTO categoria_dado VALUES (1, 'Dado Geral', 1, NULL, NULL, NULL, 'geral');
INSERT INTO fazenda VALUES
 (1, 'Fazenda Sintetica Um', '2026-01-01 00:00+00', 1, NULL, NULL, NULL, 'Cidade Sintetica'),
 (2, 'Fazenda Sintetica Dois', '2026-01-02 00:00+00', 2, NULL, NULL, NULL, '');
INSERT INTO nivel_divisao VALUES (1, 1, 'Fazenda', 1);
-- Ids de origem diferentes dos do destino (a sequência do destino começa em 1000): o caminho reconstruído prova o remapeamento.
INSERT INTO sub_area VALUES
 (101, 1, 'Quadra A', '/', 1, 1, NULL, NULL, NULL, NULL),
 (102, 2, 'Talhao A1', '/101/', 1, 1, 101, NULL, NULL, NULL);
INSERT INTO cargo VALUES
 (1, 'Administrador', 'administrador', 1, 1, true),
 (2, 'Usuario Basico', 'usuario', 1, 1, false),
 (3, 'Usuario Empresa Dois', 'usuario', 2, 1, false);
INSERT INTO permissao VALUES ('ver', 'Ver dados', true), ('editar', 'Editar dados', true);
INSERT INTO cargo_permissao VALUES (1, 1, 'ver'), (2, 1, 'editar'), (3, 3, 'ver');
INSERT INTO concessao VALUES
 (1, '2026-01-01 00:00+00', NULL, NULL, 1, 1, 1, 1, 1, NULL, NULL),
 (2, '2026-01-02 00:00+00', NULL, NULL, 3, 1, 2, 2, 2, NULL, NULL);
INSERT INTO convite VALUES
 (1, NULL, NULL, 'Empresa Sintetica Um', 'Usuario Basico', '2026-12-01 09:00+00', '2026-12-08 09:00+00',
  NULL, NULL, NULL, '2026-12-01 09:00+00', 1, 2, 1, 1, 1, 2, NULL);
INSERT INTO concessao_categoria VALUES (1, 1, 1);
INSERT INTO pedido_redefinicao VALUES (1, repeat('a', 64), '2026-12-10 09:00+00', NULL, 0, 2, NULL);
INSERT INTO uso_acao VALUES (1, 'acao_sintetica', 1, '2026-12-02 09:00+00', false, false, 1);
INSERT INTO evento_auditoria VALUES
 (1, 1, 'empresa_criada', 'Empresa', 1, 1, '{"nome":"Empresa Sintetica Um","senha":"nao-deve-passar"}', '2026-01-01 00:00+00', NULL, NULL),
 (2, 2, 'conta_bloqueada', 'Pessoa', 2, NULL, '{"segundos":60}', '2026-12-05 08:00+00', NULL, NULL),
 (3, 1, 'concessao_criada', 'Concessao', 1, 1, '{"pessoa_id":2,"cargo_id":3,"cpf":"52998224725"}', '2026-01-02 00:00+00', 1, NULL),
 (4, 1, 'documento_enviado', 'Documento', 1, 1, '{}', '2026-12-03 09:00+00', 1, NULL),
 (5, NULL, 'auditoria_consultada', '', NULL, NULL, '{"acao":"consulta"}', '2026-12-04 09:00+00', NULL, NULL);
INSERT INTO catalogo_tema VALUES (1, 'Tema Sintetico', 1, NULL, NULL, NULL, 'Descricao sintetica');
INSERT INTO catalogo_estudo VALUES (1, '0b1c2d3e-0000-4000-8000-000000000001', 'Estudo Sintetico', 1, 1, 1, NULL, NULL, NULL);
INSERT INTO catalogo_regra VALUES (1, 'R-SINT-1', 1, 'tipo_sintetico', '{}', NULL, 'mensagem sintetica', 1, '2026-01-01 00:00+00', NULL, 1);
INSERT INTO catalogo_camada_esperada VALUES
 (1, NULL, NULL, 'SOLO', 'Solo', 'Camada sintetica', ARRAY['poligono'], 'obrigatoria', 1, 1, 1, 1, NULL);
INSERT INTO catalogo_esquema_camada VALUES (1, 1, 1, '2026-01-01 00:00+00', 1, 1);
INSERT INTO catalogo_atributo_esperado VALUES
 (1, 'ph', 'pH', 'numero', '', 'opcional', NULL, 0, 14, '', '[]', NULL, false, '', '', '', false, 1, NULL, 1, 1);
INSERT INTO catalogo_marca_atributo VALUES (1, 'ph', true, 1, '2026-01-01 00:00+00', 1, 1, 1);
INSERT INTO catalogo_categoria_documento VALUES (1, NULL, NULL, 'Contrato', 365, '2026-01-01 00:00+00', NULL, 1);
INSERT INTO catalogo_documento VALUES
 (1, '0b1c2d3e-0000-4000-8000-000000000002', 'arquivo', '', 'doc.pdf', 'pdf', 'application/pdf', 10,
  repeat('b', 64), 'ph/sintetico/1', 'image', 'upload', 'pdf', 'phati-anexo', NULL, 'ativo',
  '2026-12-03 09:00+00', NULL, NULL, '', NULL, NULL, 1, 1, 1, NULL, 1, 1, 1, NULL);
INSERT INTO catalogo_envio_camada VALUES
 (1, 'tmp/sintetico.geojson', '2026-12-30 00:00+00', '2026-12-20 00:00+00', 1, 1, 1, repeat('c', 64),
  '0b1c2d3e-0000-4000-8000-000000000003', 'sintetico.geojson', 'sintetico', NULL, 1, 1, NULL);
INSERT INTO rls_segredo VALUES (true, decode('ERERERERERERERERERERERERERERERERERERERERERE=', 'base64'));
INSERT INTO django_session VALUES ('sessao-sintetica', 'dados', '2026-12-30 00:00+00');
"##;

// Importação Django → Rust (T5.13): raiz Fernet da origem sintética, derivada em tempo de execução. Os tokens
// `cpf_cifrado` do fixture são gerados com ela em `par_importacao` (placeholders `{CIFRA_UM}` e `{CIFRA_DOIS}`).
pub fn chave_cpf_origem_teste() -> String {
    chave_derivada("chave-cpf-origem-django-sintetico")
}

pub fn segredo_teste() -> Vec<u8> {
    Sha256::digest(b"segredo-rls-teste-sintetico").to_vec()
}

pub fn cifra_origem(cpf: &str) -> String {
    let chave = ChaveCpf::de_texto(&chave_cpf_origem_teste()).expect("chave de origem canônica");
    fernet::Fernet::new(&chave.chave_fernet())
        .expect("chave Fernet da origem")
        .encrypt(cpf.as_bytes())
}
pub const CPF_SINTETICO_UM: &str = "52998224725";
pub const CPF_SINTETICO_DOIS: &str = "11144477735";
pub const SENHA_SINTETICA_ORIGEM: &str = "senha-da-semente-2026";

/// Par de bancos descartáveis da importação: destino Rust migrado e origem Django sintética (fixture).
pub struct ParImportacao {
    pub base: String,
    pub destino_nome: String,
    pub origem_nome: String,
    pub destino: PgPool,
    pub origem: PgPool,
}

pub async fn par_importacao(nome: &str) -> ParImportacao {
    let base = std::env::var("PHATI_TEST_DATABASE_URL")
        .expect("PHATI_TEST_DATABASE_URL exclusiva exigida para teste de banco descartável");
    let destino_nome = format!("phati020_imp_dst_{nome}_{}", std::process::id());
    let origem_nome = format!("phati020_imp_org_{nome}_{}", std::process::id());
    criar_banco(&base, &destino_nome).await;
    criar_banco(&base, &origem_nome).await;
    let destino = banco::conectar(&url_com_banco(&base, &destino_nome))
        .await
        .expect("conecta no destino descartável");
    banco::migrar(&destino)
        .await
        .expect("migra o destino descartável");
    sqlx::query("INSERT INTO app.rls_segredo (segredo) VALUES ($1) ON CONFLICT DO NOTHING")
        .bind(segredo_teste())
        .execute(&destino)
        .await
        .expect("segredo de teste da RLS");
    // Sequências do destino acima dos ids da origem: a prova de remapeamento precisa de ids diferentes.
    sqlx::raw_sql(
        "DO $$ DECLARE r record; seq text; BEGIN
           FOR r IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE n.nspname = 'app' AND c.relkind = 'r'
                      AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'id' AND NOT a.attisdropped)
                    LOOP
             seq := pg_get_serial_sequence('app.' || quote_ident(r.relname), 'id');
             IF seq IS NOT NULL THEN PERFORM setval(seq::regclass, 1000, false); END IF;
           END LOOP;
         END $$",
    )
    .execute(&destino)
    .await
    .expect("avança sequências do destino de teste");
    let origem = banco::conectar(&url_com_banco(&base, &origem_nome))
        .await
        .expect("conecta na origem descartável");
    let sql = DJANGO_SINTETICO_SQL
        .replace("{CIFRA_UM}", &cifra_origem(CPF_SINTETICO_UM))
        .replace("{CIFRA_DOIS}", &cifra_origem(CPF_SINTETICO_DOIS));
    sqlx::raw_sql(AssertSqlSafe(sql))
        .execute(&origem)
        .await
        .expect("fixture Django sintético");
    // Hash no formato do Django (`argon2` + PHC) da senha sintética, gerado agora: o fixture não guarda hash pronto.
    use argon2::PasswordHasher;
    let phc = argon2::Argon2::default()
        .hash_password(SENHA_SINTETICA_ORIGEM.as_bytes())
        .expect("hash argon2 sintético")
        .to_string();
    sqlx::query("UPDATE pessoa SET senha = 'argon2' || $1")
        .bind(phc)
        .execute(&origem)
        .await
        .expect("senha sintética no formato do Django");
    ParImportacao {
        base,
        destino_nome,
        origem_nome,
        destino,
        origem,
    }
}

impl ParImportacao {
    pub fn chave_origem(&self) -> ChaveCpf {
        ChaveCpf::de_texto(&chave_cpf_origem_teste()).expect("chave de origem canônica")
    }

    pub async fn limpar(self) {
        self.destino.close().await;
        self.origem.close().await;
        limpar_banco(&self.base, &self.destino_nome).await;
        limpar_banco(&self.base, &self.origem_nome).await;
    }
}

// Base das sequências de id dos testes. Os testes gravam ids fixos (7, 30, 900001...), e um INSERT com id fixo não
// avança a sequência: sem este piso, um INSERT sem id pega o id fixo que já existe e colide (23505 pessoa_pkey).
// Todo id fixo dos testes fica abaixo desta base; a sequência só sobe (nunca desce, o banco é compartilhado).
pub const BASE_SEQUENCIA_TESTE: i64 = 1_000_000;

// Eleva para a base cada sequência de id do schema app (tabelas com coluna `id`). Só sobe: setval é o único
// jeito de posicionar e não é desfeito por ROLLBACK, então o piso fica na sequência, não na transação.
pub async fn avancar_sequencias_de_teste(pool: &PgPool) {
    // Trava de transação: duas conexões de teste em paralelo não leem e gravam a mesma sequência ao mesmo tempo.
    sqlx::raw_sql(AssertSqlSafe(format!(
        "DO $$ DECLARE r record; seq text; atual bigint; BEGIN
           PERFORM pg_advisory_xact_lock(hashtext('phati_avancar_sequencias_teste')::bigint);
           FOR r IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                    WHERE n.nspname = 'app' AND c.relkind = 'r'
                      AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'id' AND NOT a.attisdropped)
                    LOOP
             seq := pg_get_serial_sequence('app.' || quote_ident(r.relname), 'id');
             IF seq IS NOT NULL THEN
               EXECUTE format('SELECT last_value FROM %s', seq) INTO atual;
               IF atual < {BASE_SEQUENCIA_TESTE} THEN PERFORM setval(seq::regclass, {BASE_SEQUENCIA_TESTE}, false); END IF;
             END IF;
           END LOOP;
         END $$"
    )))
    .execute(pool)
    .await
    .expect("eleva sequências de id acima dos ids fixos dos testes");
}

/// Pool como o papel `app` de produção (`SET ROLE app` em cada conexão), no mesmo banco de `banco()`: a RLS vale.
/// O pool de `banco()` é de superusuário (ignora RLS) e serve só para semear e conferir.
pub async fn pool_app() -> PgPool {
    let url = std::env::var("PHATI_TEST_DATABASE_URL")
        .expect("PHATI_TEST_DATABASE_URL exclusiva exigida para teste de banco descartável");
    PgPoolOptions::new()
        .max_connections(5)
        .after_connect(|conexao, _| {
            Box::pin(async move {
                sqlx::query("SET ROLE app").execute(&mut *conexao).await?;
                Ok(())
            })
        })
        .connect(&url)
        .await
        .expect("conecta como o papel app")
}

/// Espera até uma sessão ficar presa na trava de `pid` (pelo pid de quem a segura); falha depois de 20 s.
pub async fn espera_trava(pool: &PgPool, pid: i32) {
    let limite = std::time::Instant::now() + std::time::Duration::from_secs(20);
    let sql =
        "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid)))";
    while !sqlx::query_scalar::<_, bool>(sql)
        .bind(pid)
        .fetch_one(pool)
        .await
        .unwrap()
    {
        assert!(
            std::time::Instant::now() < limite,
            "nenhuma sessão esperou a trava do pid {pid}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
}

/// Como `espera_trava`, mas retorna também se `tarefa` acabar antes (o teste reprova pelo resultado).
pub async fn espera_trava_ou_fim<T>(pool: &PgPool, pid: i32, tarefa: &tokio::task::JoinHandle<T>) {
    let limite = std::time::Instant::now() + std::time::Duration::from_secs(20);
    let sql =
        "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid)))";
    loop {
        let preso: bool = sqlx::query_scalar(sql)
            .bind(pid)
            .fetch_one(pool)
            .await
            .unwrap();
        if preso || tarefa.is_finished() {
            return;
        }
        assert!(
            std::time::Instant::now() < limite,
            "nenhuma sessão esperou a trava do pid {pid}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
}

/// Banco descartável próprio deste teste, migrado e com segredo da RLS: para DDL de teste (gatilho, função) que
/// tomaria trava exclusiva sobre tabela do banco compartilhado. Devolve também base e nome para `limpar_banco`.
pub async fn banco_isolado(prefixo: &str) -> (PgPool, String, String) {
    static SEQUENCIA_ISOLADO: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let base = std::env::var("PHATI_TEST_DATABASE_URL")
        .expect("PHATI_TEST_DATABASE_URL exclusiva exigida para teste de banco descartável");
    let nome = format!(
        "phati020_{prefixo}_{}_{}_{}",
        std::process::id(),
        nanos(),
        SEQUENCIA_ISOLADO.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    );
    criar_banco(&base, &nome).await;
    let pool = banco::conectar(&url_com_banco(&base, &nome))
        .await
        .expect("conecta no banco isolado");
    migrar(&pool).await.expect("migra o banco isolado");
    avancar_sequencias_de_teste(&pool).await;
    sqlx::query("INSERT INTO app.rls_segredo (segredo) VALUES (gen_random_bytes(32)) ON CONFLICT DO NOTHING")
        .execute(&pool)
        .await
        .expect("provisiona segredo de teste no banco isolado");
    (pool, base, nome)
}

// As migrações usam CREATE TRIGGER (0009 e 0026) e produzem DDL de teste legítimo: a sessão de migração da barreira
// compartilhada fica isenta pelo GUC, e a conexão é própria (o GUC não vaza para as conexões dos testes).
async fn migrar_banco_compartilhado(url: &str) {
    let pool = PgPoolOptions::new()
        .max_connections(1)
        .after_connect(|conexao, _| {
            Box::pin(async move {
                sqlx::query("SET phati.migracao_teste = 'on'")
                    .execute(&mut *conexao)
                    .await?;
                Ok(())
            })
        })
        .connect(url)
        .await
        .expect("conecta para migrar o banco compartilhado");
    migrar(&pool).await.expect("migra banco descartável");
    pool.close().await;
}

// Barreira no banco de teste compartilhado: CREATE TRIGGER é DDL de teste que toma trava exclusiva na tabela e
// interfere nos testes paralelos; o gatilho de evento recusa antes da execução e manda usar banco_isolado. Event
// trigger exige superusuário (o papel de teste é superusuário no CI e no harness); nunca entra em migração de produção.
async fn instalar_barreira_gatilho(pool: &PgPool) {
    let mut tx = pool.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock($1)")
        .bind(CHAVE_LOCK_BARREIRA_GATILHO)
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::raw_sql(
        "CREATE OR REPLACE FUNCTION public.phati_recusar_create_trigger_teste()
         RETURNS event_trigger LANGUAGE plpgsql AS $$
         BEGIN
           IF current_setting('phati.migracao_teste', true) = 'on' THEN
             RETURN;
           END IF;
           RAISE EXCEPTION 'CREATE TRIGGER no banco de teste compartilhado: use common::banco_isolado (gatilho de teste toma trava exclusiva e atrapalha os testes paralelos)';
         END $$",
    )
    .execute(&mut *tx)
    .await
    .unwrap();
    let existe: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM pg_event_trigger WHERE evtname = 'phati_recusar_create_trigger_teste')",
    )
    .fetch_one(&mut *tx)
    .await
    .unwrap();
    if !existe {
        sqlx::raw_sql(
            "CREATE EVENT TRIGGER phati_recusar_create_trigger_teste ON ddl_command_start
             WHEN TAG IN ('CREATE TRIGGER')
             EXECUTE FUNCTION public.phati_recusar_create_trigger_teste()",
        )
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    tx.commit().await.unwrap();
}

pub async fn banco() -> PgPool {
    let url = std::env::var("PHATI_TEST_DATABASE_URL")
        .expect("PHATI_TEST_DATABASE_URL exclusiva exigida para teste de banco descartável");
    let pool = banco::conectar(&url)
        .await
        .expect("conecta no banco descartável");
    provisionar_papeis(&pool).await;
    migrar_banco_compartilhado(&url).await;
    instalar_barreira_gatilho(&pool).await;
    avancar_sequencias_de_teste(&pool).await;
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

// Pool em que cada conexão faz `SET ROLE app`: mesma condição do servidor em produção, com RLS e sem bypass. O pool
// de `banco()` é superusuário e serve ao provisionamento; o teste de regra de acesso precisa rodar como app.
pub async fn pool_como_app() -> PgPool {
    let url = std::env::var("PHATI_TEST_DATABASE_URL")
        .expect("PHATI_TEST_DATABASE_URL exclusiva exigida para teste de banco descartável");
    PgPoolOptions::new()
        .max_connections(2)
        .after_connect(|conexao, _| {
            Box::pin(async move {
                sqlx::query("SET ROLE app").execute(&mut *conexao).await?;
                Ok(())
            })
        })
        .connect(&url)
        .await
        .expect("conecta como papel app")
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

// Como url_com_usuario, com senha própria no papel. A conexão por TCP ao contêiner de teste (host publicado) cai em
// scram-sha-256 (pg_hba_file_rules, regra `host all all all`): papel sem senha não entra.
pub fn url_com_credenciais(url: &str, usuario: &str, senha: &str) -> String {
    url_com_usuario(url, usuario).replacen(
        &format!("{usuario}@"),
        &format!("{usuario}:{senha}@"),
        1,
    )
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

// `PgConnectOptions` não expõe getter de senha; extrai a senha cruda e usa o mesmo decoder do lib.rs
// (url::Url do sqlx percent-decodifica usuário e senha e não troca `+` por espaço no userinfo).
// Precedência do sqlx 0.9.1 (`options/parse.rs`): o parâmetro de senha na query vem depois da autoridade no
// laço de query e sobrescreve a senha do userinfo; por isso ele tem prioridade aqui.
fn senha_da_url(url: &str) -> String {
    let sem_esquema = url.split_once("://").map_or(url, |(_, resto)| resto);
    let (antes_query, query) = sem_esquema
        .split_once('?')
        .map_or((sem_esquema, ""), |(antes, query)| (antes, query));
    let query = query.split('#').next().unwrap_or_default();
    if let Some(senha) = query
        .split('&')
        .find_map(|par| par.strip_prefix("password="))
    {
        return banco::percent_decodificar(senha);
    }
    let autoridade = antes_query.split(['/', '#']).next().unwrap_or_default();
    let credenciais = autoridade
        .rsplit_once('@')
        .map_or("", |(credenciais, _)| credenciais);
    let senha = credenciais.split_once(':').map_or("", |(_, senha)| senha);
    banco::percent_decodificar(senha)
}

// Separa a URL sintética do banco de teste nas variáveis de dono do compose (`PHATI_BANCO_*`).
pub fn aplicar_dono(comando: &mut tokio::process::Command, url: &str) {
    let opcoes = PgConnectOptions::from_str(url).expect("URL PostgreSQL sintética do teste");
    let usuario = opcoes.get_username();
    let host = opcoes.get_host();
    let porta = opcoes.get_port().to_string();
    let banco_nome = opcoes.get_database().expect("banco na URL sintética");
    let senha = senha_da_url(url);
    comando
        .env("PHATI_BANCO_HOST", host)
        .env("PHATI_BANCO_PORTA", porta)
        .env("PHATI_BANCO_NOME", banco_nome)
        .env("PHATI_BANCO_DONO_USUARIO", usuario)
        .env("PHATI_BANCO_DONO_SENHA", senha);
}

// Auxiliares de montagem dos testes de convite (spec 021 F2): empresa, cargos, concessões e chamadas.
pub struct Empresa {
    pub id: i64,
    pub admin: i64,
    pub fazenda_a: i64,
    pub fazenda_b: i64,
}

// Empresa nova (titular Administrador da empresa inteira) e duas fazendas.
pub async fn empresa(pool: &PgPool) -> Empresa {
    let plataforma = nova_pessoa(pool, true, None).await;
    let segredo = segredo(pool).await;
    let chave = chave_teste();
    let cpf = cpf_de(base_cpf(), 1);
    let nome = format!("Empresa Convite {}", nanos());
    // O hash do segredo é único no banco: cada criação leva o seu.
    let hash_segredo = hash_segredo_unico();
    let criada = criar_empresa_com_titular(
        pool,
        plataforma,
        &NovaEmpresa {
            nome: &nome,
            nome_titular: "Administrador Sintetico",
            email_titular: "admin@exemplo.test",
            cpf_busca: &chave.busca(&cpf),
            cpf_cifrado: &chave.cifrar(&cpf).unwrap(),
            hash_segredo: &hash_segredo,
        },
        &segredo,
    )
    .await
    .expect("empresa de teste");
    Empresa {
        id: criada.empresa_id,
        admin: criada.titular_id,
        fazenda_a: fazenda(pool, criada.empresa_id, "Fazenda A").await,
        fazenda_b: fazenda(pool, criada.empresa_id, "Fazenda B").await,
    }
}

pub async fn fazenda(pool: &PgPool, empresa: i64, nome: &str) -> i64 {
    sqlx::query_scalar("INSERT INTO app.fazenda (empresa_id, nome) VALUES ($1, $2) RETURNING id")
        .bind(empresa)
        .bind(nome)
        .fetch_one(pool)
        .await
        .unwrap()
}

pub async fn cargo_base(pool: &PgPool, empresa: i64, base: &str) -> i64 {
    sqlx::query_scalar("SELECT id FROM app.cargo WHERE empresa_id = $1 AND base = $2 AND de_base")
        .bind(empresa)
        .bind(base)
        .fetch_one(pool)
        .await
        .unwrap()
}

// Cargo personalizado com as permissões dadas.
pub async fn cargo_proprio(pool: &PgPool, empresa: i64, base: &str, chaves: &[&str]) -> i64 {
    let id: i64 = sqlx::query_scalar(
        "INSERT INTO app.cargo (empresa_id, nome, nivel, base, de_base) VALUES ($1, $2, 0, $3, false) RETURNING id",
    )
    .bind(empresa)
    .bind(format!("Cargo {base} {}", nanos()))
    .bind(base)
    .fetch_one(pool)
    .await
    .unwrap();
    let chaves: Vec<String> = chaves.iter().map(|c| (*c).to_owned()).collect();
    sqlx::query("INSERT INTO app.cargo_permissao (cargo_id, permissao_id) SELECT $1, p.id FROM app.permissao p WHERE p.chave = ANY($2)")
        .bind(id)
        .bind(chaves)
        .execute(pool)
        .await
        .unwrap();
    id
}

// Concessão viva com categorias (ids); escopo de fazenda, ou da empresa se `fazenda` for None.
pub async fn conceder(
    pool: &PgPool,
    pessoa: i64,
    cargo: i64,
    empresa: i64,
    fazenda: Option<i64>,
    categorias: &[i64],
) {
    let id: i64 = sqlx::query_scalar(
        "INSERT INTO app.concessao (pessoa_id, empresa_id, fazenda_id, cargo_id) VALUES ($1, $2, $3, $4) RETURNING id",
    )
    .bind(pessoa)
    .bind(empresa)
    .bind(fazenda)
    .bind(cargo)
    .fetch_one(pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO app.concessao_categoria (concessao_id, categoria)
         SELECT $1, COALESCE(cd.chave, 'id:' || cd.id) FROM app.categoria_dado cd WHERE cd.id = ANY($2)",
    )
    .bind(id)
    .bind(categorias)
    .execute(pool)
    .await
    .unwrap();
}

// Concessão de cargo de base na fazenda dada, sem categoria.
pub async fn conceder_base(pool: &PgPool, pessoa: i64, base: &str, empresa: i64, fazenda: i64) {
    let cargo = cargo_base(pool, empresa, base).await;
    conceder(pool, pessoa, cargo, empresa, Some(fazenda), &[]).await;
}

pub async fn categoria(pool: &PgPool, empresa: i64, nome: &str) -> i64 {
    sqlx::query_scalar("SELECT id FROM app.categoria_dado WHERE empresa_id = $1 AND nome = $2")
        .bind(empresa)
        .bind(nome)
        .fetch_one(pool)
        .await
        .unwrap()
}

pub fn escopo(cargo: i64, empresa: i64, fazenda: i64, categorias: &[i64]) -> Escopo<'_> {
    Escopo {
        cargo_id: cargo,
        empresa_id: empresa,
        fazenda_id: Some(fazenda),
        sub_area_id: None,
        inicio: None,
        fim: None,
        categorias,
    }
}

// Comando sem resultado. Só entram no SQL ids e números do próprio teste.
pub async fn exec<'c>(executor: impl sqlx::Executor<'c, Database = Postgres>, sql: String) {
    sqlx::raw_sql(AssertSqlSafe(sql))
        .execute(executor)
        .await
        .unwrap();
}

pub async fn um<T>(pool: &PgPool, sql: String) -> T
where
    T: for<'r> sqlx::FromRow<'r, sqlx::postgres::PgRow> + Send + Unpin,
{
    sqlx::query_as(AssertSqlSafe(sql))
        .fetch_one(pool)
        .await
        .unwrap()
}

// CPF sintético: a base é sorteada por processo; `n` distingue as pessoas do teste.
pub fn cpf(n: u128) -> String {
    static BASE: std::sync::OnceLock<u128> = std::sync::OnceLock::new();
    cpf_de(*BASE.get_or_init(base_cpf), n)
}

// Empresa sintética com a fazenda A e um cargo técnico base.
pub async fn montar() -> (PgPool, Empresa, i64) {
    let pool = banco().await;
    let e = empresa(&pool).await;
    let tec = cargo_base(&pool, e.id, "tecnico").await;
    (pool, e, tec)
}

// Escopo da fazenda A, sem categoria, sem período (período aberto).
pub fn esc<'a>(cargo: i64, e: &Empresa, cats: &'a [i64]) -> Escopo<'a> {
    Escopo {
        cargo_id: cargo,
        empresa_id: e.id,
        fazenda_id: Some(e.fazenda_a),
        sub_area_id: None,
        inicio: None,
        fim: None,
        categorias: cats,
    }
}

// Pessoa ativa com origem na empresa: é o que a lista de pessoas mostra, e o alcance de `conceder` a inclui.
pub async fn pessoa_de(pool: &PgPool, empresa_id: i64) -> i64 {
    let id = nova_pessoa(pool, false, None).await;
    sqlx::query("UPDATE app.pessoa SET empresa_origem_id = $1 WHERE id = $2")
        .bind(empresa_id)
        .bind(id)
        .execute(pool)
        .await
        .unwrap();
    id
}

// Pedido de concessão com o escopo e o período do teste.
pub fn nova<'a>(
    pessoa: i64,
    cargo: i64,
    empresa: i64,
    fazenda: Option<i64>,
    categorias: &'a [i64],
) -> NovaConcessao<'a> {
    NovaConcessao {
        pessoa,
        cargo_id: cargo,
        empresa_id: empresa,
        fazenda_id: fazenda,
        sub_area_id: None,
        inicio: None,
        fim: None,
        categorias,
    }
}

pub async fn contar_concessoes(pool: &PgPool, pessoa: i64, cargo: i64) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM app.concessao WHERE pessoa_id = $1 AND cargo_id = $2")
        .bind(pessoa)
        .bind(cargo)
        .fetch_one(pool)
        .await
        .unwrap()
}

pub async fn concessao_de(pool: &PgPool, pessoa: i64, cargo: i64) -> i64 {
    sqlx::query_scalar("SELECT id FROM app.concessao WHERE pessoa_id = $1 AND cargo_id = $2 ORDER BY id DESC LIMIT 1")
        .bind(pessoa)
        .bind(cargo)
        .fetch_one(pool)
        .await
        .unwrap()
}

// (revogada, revogada_por_id) da concessão.
pub async fn estado_revogacao(pool: &PgPool, concessao: i64) -> (bool, Option<i64>) {
    sqlx::query_as(
        "SELECT revogada_em IS NOT NULL, revogada_por_id FROM app.concessao WHERE id = $1",
    )
    .bind(concessao)
    .fetch_one(pool)
    .await
    .unwrap()
}

// Escopo de fazenda, ou de sub-área dentro dela.
pub fn escopo_de(
    cargo: i64,
    e: &Empresa,
    fazenda: Option<i64>,
    sub: Option<i64>,
) -> Escopo<'static> {
    Escopo {
        cargo_id: cargo,
        empresa_id: e.id,
        fazenda_id: fazenda,
        sub_area_id: sub,
        inicio: None,
        fim: None,
        categorias: &[],
    }
}

// Pedido com o escopo de fazenda inteira, sem categoria e sem período.
pub fn esc_fazenda(cargo: i64, e: &Empresa) -> Escopo<'static> {
    escopo_de(cargo, e, Some(e.fazenda_a), None)
}

// Convites de uma pessoa, pendentes ou não.
pub async fn convites_de(pool: &PgPool, pessoa: i64) -> i64 {
    contar(
        pool,
        "SELECT count(*) FROM app.convite WHERE pessoa_id = $1",
        pessoa,
    )
    .await
}

pub async fn concessoes_da_pessoa(pool: &PgPool, pessoa: i64) -> i64 {
    contar(
        pool,
        "SELECT count(*) FROM app.concessao WHERE pessoa_id = $1",
        pessoa,
    )
    .await
}

pub async fn situacao_do_convite(pool: &PgPool, convite: i64) -> (bool, bool) {
    sqlx::query_as(
        "SELECT aceito_em IS NOT NULL, recusado_em IS NOT NULL FROM app.convite WHERE id = $1",
    )
    .bind(convite)
    .fetch_one(pool)
    .await
    .unwrap()
}

// Pessoa nova (CPF `n`) com convite pendente de `quem` no escopo dado. Devolve (pessoa, convite).
pub async fn pessoa_com_convite(
    pool: &PgPool,
    quem: i64,
    escopo: Escopo<'_>,
    n: u128,
) -> (i64, i64) {
    let pessoa = nova_pessoa(pool, false, Some(&cpf(n))).await;
    match convidar(pool, quem, &escopo, &cpf(n))
        .await
        .expect("convite gravado")
        .situacao
    {
        Situacao::Convite { convite, .. } => (pessoa, convite),
        outra => panic!("devia gravar convite: {outra:?}"),
    }
}

pub async fn convidar(
    pool: &PgPool,
    quem: i64,
    esc: &Escopo<'_>,
    cpf: &str,
) -> Result<ResultadoConvite, ErroConvidar> {
    let chave = chave_teste();
    let busca = chave.busca(cpf);
    let cifrado = chave.cifrar(cpf).unwrap();
    let segredo = segredo(pool).await;
    let hash_segredo = hash_segredo_unico();
    let pessoa = NovoConvite {
        nome: "Convidado Sintetico",
        email: "convidado@exemplo.test",
        cpf_busca: &busca,
        cpf_cifrado: &cifrado,
        hash_segredo: &hash_segredo,
    };
    convidar_por_cpf(pool, quem, esc, &pessoa, &segredo).await
}

pub async fn pode(pool: &PgPool, quem: i64, esc: &Escopo<'_>) -> bool {
    let segredo = segredo(pool).await;
    pode_convidar(pool, quem, esc, &segredo).await.unwrap()
}

pub async fn contar(pool: &PgPool, sql: &'static str, id: i64) -> i64 {
    sqlx::query_scalar(sql)
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap()
}

pub async fn pessoas_do_cpf(pool: &PgPool, cpf: &str) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM app.pessoa WHERE cpf_busca = $1")
        .bind(chave_teste().busca(cpf))
        .fetch_one(pool)
        .await
        .unwrap()
}

// Convidador com cargo de base na fazenda A.
pub async fn convidador(pool: &PgPool, e: &Empresa, base: &str) -> i64 {
    let pessoa = nova_pessoa(pool, false, None).await;
    conceder_base(pool, pessoa, base, e.id, e.fazenda_a).await;
    pessoa
}

// Auxiliares de convite (spec 021 F2): CPF sintético, sempre gerado com os verificadores certos, e pessoa com id da
// sequência (nada de id fixo, para o teste não colidir com outro que roda na mesma base).
// Execuções repetidas reaproveitam o banco de teste: nome e CPF saem únicos por execução.
pub fn nanos() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos()
}

static CONTADOR_SEGREDO: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

// Hash de segredo único no banco (pedido_redefinicao.hash_segredo é UNIQUE). Só nanos() colide: processos paralelos
// de nextest leem o relógio no mesmo ns (medido: 8 processos em laço repetiram valores). Entram nanos (execuções
// repetidas no banco reaproveitado), pid (processos vivos ao mesmo tempo) e contador (chamadas do mesmo processo).
pub fn hash_segredo_unico() -> String {
    let n = CONTADOR_SEGREDO.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    banco::sha256_hex(format!("segredo-{}-{}-{}", nanos(), std::process::id(), n).as_bytes())
}

// CPF válido de 11 dígitos a partir de 9 dígitos-base: calcula os dois verificadores.
pub fn cpf_valido(base: &str) -> String {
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

// Monta a `NovaEmpresa` (titular, e-mail e segredo sintéticos) e chama a criação. `empresa()` também monta uma, com dados sintéticos próprios.
pub async fn criar_com(
    pool: &PgPool,
    segredo: &[u8],
    solicitante: i64,
    nome: &str,
    cpf: &str,
) -> Result<EmpresaCriada, ErroCriarEmpresa> {
    let chave = chave_teste();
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

pub async fn pessoa(pool: &PgPool, id: i64, plataforma: bool) {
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

// CPF sintético distinto por `n` dentro de uma base sorteada na execução.
pub fn cpf_de(base: u128, n: u128) -> String {
    cpf_valido(&format!("{:09}", (base + n) % 1_000_000_000))
}

// Base de CPF sintético: um deslocamento sorteado por processo de teste, mais 1000 por chamada. Dentro do processo, duas
// chamadas nunca somam o mesmo CPF (`n` das chamadas fica abaixo de 1000). Entre processos, o sorteio evita colisão.
// O relógio não serve: testes em paralelo leem o mesmo nanossegundo e geram o mesmo CPF (índice único em `pessoa`).
pub fn base_cpf() -> u128 {
    use std::hash::{BuildHasher, Hasher};
    use std::sync::OnceLock;
    use std::sync::atomic::{AtomicU64, Ordering};
    static DESLOCAMENTO: OnceLock<u128> = OnceLock::new();
    static CHAMADAS: AtomicU64 = AtomicU64::new(0);
    let inicio = *DESLOCAMENTO.get_or_init(|| {
        u128::from(
            std::collections::hash_map::RandomState::new()
                .build_hasher()
                .finish(),
        ) % 1_000_000_000
    });
    let chamada = u128::from(CHAMADAS.fetch_add(1, Ordering::Relaxed));
    (inicio + chamada * 1_000) % 1_000_000_000
}

// Pessoa nova com id da sequência; `cpf` (sintético) entra com a busca e a cifra, como o titular de um convite existente.
pub async fn nova_pessoa(pool: &PgPool, plataforma: bool, cpf: Option<&str>) -> i64 {
    let (busca, cifrado) = match cpf {
        Some(valor) => (
            Some(chave_teste().busca(valor)),
            Some(chave_teste().cifrar(valor).unwrap()),
        ),
        None => (None, None),
    };
    let id: i64 = sqlx::query_scalar("SELECT nextval(pg_get_serial_sequence('app.pessoa', 'id'))")
        .fetch_one(pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO app.pessoa (id, cpf, senha_hash, administrador_plataforma, ativo, cpf_busca, cpf_cifrado, nome, email)
         VALUES ($1, $2, 'hash-sintetico', $3, true, $4, $5, 'Pessoa Sintetica', 'pessoa@exemplo.test')",
    )
    .bind(id)
    .bind(format!("removido:{id}"))
    .bind(plataforma)
    .bind(busca)
    .bind(cifrado)
    .execute(pool)
    .await
    .unwrap();
    id
}

/// Seed sintético do território (spec 022 T1.7): empresa 9901, fazendas 9911 e 9912, sub-áreas de nível 1 a 3
/// (9921 a 9923), os nomes dos níveis (9931 a 9933) e duas pessoas: 9941 vê a fazenda (cargo 9961, concessão 9951) e
/// 9942 não tem concessão. A pessoa usa o CPF legado de `banco::valor_legado`, nunca CPF em claro. Ids próprios.
pub async fn semear_territorio_sintetico(pool: &PgPool) {
    let comandos = [
        "INSERT INTO app.empresa (id,nome) VALUES (9901,'Seed J022 Empresa') ON CONFLICT DO NOTHING",
        "INSERT INTO app.fazenda (id,empresa_id,nome) VALUES (9911,9901,'Seed J022 Fazenda') ON CONFLICT DO NOTHING",
        "INSERT INTO app.fazenda (id,empresa_id,nome) VALUES (9912,9901,'Seed J022 Fazenda Livre') ON CONFLICT DO NOTHING",
        "INSERT INTO app.sub_area (id,empresa_id,fazenda_id,pai_id,nome,nivel,caminho) VALUES (9921,9901,9911,NULL,'Seed J022 Gleba',1,'/') ON CONFLICT DO NOTHING",
        "INSERT INTO app.sub_area (id,empresa_id,fazenda_id,pai_id,nome,nivel,caminho) VALUES (9922,9901,9911,9921,'Seed J022 Quadra',2,'/9921/') ON CONFLICT DO NOTHING",
        "INSERT INTO app.sub_area (id,empresa_id,fazenda_id,pai_id,nome,nivel,caminho) VALUES (9923,9901,9911,9922,'Seed J022 Lote',3,'/9921/9922/') ON CONFLICT DO NOTHING",
        "INSERT INTO app.nivel_divisao (id,empresa_id,nivel,nome) VALUES (9931,9901,1,'Gleba') ON CONFLICT DO NOTHING",
        "INSERT INTO app.nivel_divisao (id,empresa_id,nivel,nome) VALUES (9932,9901,2,'Quadra') ON CONFLICT DO NOTHING",
        "INSERT INTO app.nivel_divisao (id,empresa_id,nivel,nome) VALUES (9933,9901,3,'Lote') ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo (id,empresa_id,nome) VALUES (9961,9901,'Seed J022 Ver') ON CONFLICT DO NOTHING",
        "INSERT INTO app.cargo_permissao (cargo_id,permissao_id) SELECT 9961,id FROM app.permissao WHERE chave='ver' ON CONFLICT DO NOTHING",
    ];
    for comando in comandos {
        sqlx::query(comando).execute(pool).await.unwrap();
    }
    for pessoa in [9941_i64, 9942] {
        sqlx::query("INSERT INTO app.pessoa (id,cpf,senha_hash) VALUES ($1,$2,'hash') ON CONFLICT DO NOTHING")
            .bind(pessoa)
            .bind(banco::valor_legado(pessoa))
            .execute(pool)
            .await
            .unwrap();
    }
    sqlx::query("INSERT INTO app.concessao (id,pessoa_id,empresa_id,fazenda_id,cargo_id) VALUES (9951,9941,9901,NULL,9961) ON CONFLICT DO NOTHING")
        .execute(pool)
        .await
        .unwrap();
}

#[cfg(test)]
mod testes_hash_segredo_unico {
    use super::hash_segredo_unico;
    use std::collections::HashSet;

    // Feliz: threads disputando o relógio não geram hash repetido (a chave do pedido é UNIQUE).
    #[test]
    fn hashes_de_threads_paralelas_sao_todos_distintos() {
        let lotes: Vec<Vec<String>> = (0..8)
            .map(|_| {
                std::thread::spawn(|| (0..2000).map(|_| hash_segredo_unico()).collect::<Vec<_>>())
            })
            .collect::<Vec<_>>()
            .into_iter()
            .map(|h| h.join().unwrap())
            .collect();
        let todos: HashSet<String> = lotes.iter().flatten().cloned().collect();
        assert_eq!(todos.len(), 8 * 2000);
    }

    // Infeliz: o hash tem forma de SHA-256 (64 hex minúsculos), não o texto cru do segredo.
    #[test]
    fn hash_tem_forma_sha256_hex() {
        let h = hash_segredo_unico();
        assert_eq!(h.len(), 64);
        assert!(
            h.chars()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        );
    }
}

#[cfg(test)]
mod testes_senha_da_url {
    use super::{chave_derivada, senha_da_url};

    // URLs montadas em tempo de execução: nenhum literal `usuario:senha@` nem parâmetro de senha no fonte.
    fn senha_derivada(rotulo: &str) -> String {
        chave_derivada(rotulo).chars().take(12).collect()
    }

    fn url_sintetica(autoridade: &str, query: &str) -> String {
        format!("{}://{}/banco{}", "postgres", autoridade, query)
    }

    // Feliz: senha no userinfo, percent-encoded, decodificada como o sqlx decodifica.
    #[test]
    fn senha_percent_encoded_na_autoridade() {
        let cru = format!("{}:/@fim", senha_derivada("cru"));
        let codificada = format!("{}%3A%2F%40fim", senha_derivada("cru"));
        let autoridade = format!("{}:{}@127.0.0.1:55433", "dono%40sintetico", codificada);
        assert_eq!(senha_da_url(&url_sintetica(&autoridade, "")), cru);
    }

    // Feliz: senha só no parâmetro de query, sem userinfo.
    #[test]
    fn senha_so_no_parametro_de_query() {
        let senha = senha_derivada("query");
        let parametro = format!("{}={}", "password", senha);
        let url = url_sintetica("usuario@host", &format!("?{}", parametro));
        assert_eq!(senha_da_url(&url), senha);
    }

    // Precedência: com senha na autoridade e na query, vale a query (como no sqlx).
    #[test]
    fn parametro_de_query_vence_a_autoridade() {
        let senha_autoridade = senha_derivada("autoridade");
        let senha_query = senha_derivada("da-query");
        let autoridade = format!("{}:{}@host", "usuario", senha_autoridade);
        let parametro = format!("{}={}", "password", senha_query);
        let url = url_sintetica(&autoridade, &format!("?{}", parametro));
        assert_eq!(senha_da_url(&url), senha_query);
    }

    // Caminho infeliz: sem senha em lugar nenhum, devolve vazio (sem pânico).
    #[test]
    fn sem_senha_devolve_vazio() {
        assert_eq!(senha_da_url(&url_sintetica("usuario@host", "")), "");
    }
}
