pub mod busca;
pub mod cargos;
pub mod concessoes;
pub mod convite;
pub mod convite_opcoes;
pub mod coordenada;
mod cpf;
pub mod empresa;
pub mod importar;
pub mod matricula;
pub mod pessoas;
pub mod raster;
pub mod redefinicao;
pub mod territorio;

pub use importar::{
    Relatorio, hash_django_para_rust, importar, importar_com_plataforma, importar_do_ambiente,
};

use dominio::Acao;
use hmac::{Hmac, KeyInit, Mac};
use sha2::{Digest, Sha256};
use sqlx::{
    PgPool, Postgres, Transaction,
    postgres::{PgConnectOptions, PgPoolOptions},
};
use std::{collections::BTreeSet, str::FromStr, time::Duration};

use base64::{Engine as _, engine::general_purpose::URL_SAFE};
pub use cpf::{ChaveCpf, VARIAVEL_CHAVE_CPF, valor_legado};

pub type HmacSha256 = Hmac<Sha256>;
pub const VARIAVEL_SEGREDO_RLS: &str = "PHATI_SEGREDO_RLS";

/// Hash SHA-256 em hexadecimal minúsculo (ETag das camadas GeoJSON).
pub fn sha256_hex(dados: &[u8]) -> String {
    hex::encode(Sha256::digest(dados))
}

/// Segredo da RLS em 32 bytes no base64url canônico de `PHATI_SEGREDO_RLS`.
pub fn segredo_rls_de_texto(texto: &str) -> Option<Vec<u8>> {
    let bruto = URL_SAFE.decode(texto.as_bytes()).ok()?;
    (bruto.len() == 32 && URL_SAFE.encode(&bruto) == texto).then_some(bruto)
}

// Hash Argon2id sintético do seed (mesmo custo do login); não é segredo.
const HASH_SENHA_SINTETICO: &str = "$argon2id$v=19$m=19456,t=2,p=1$7geYNo+Ct8ZRQsDY66gbDQ$WK7lmGH+p9Q6s+XZoWTXVoI3mJr+u9yFWabdyjypYxs";
pub const CONNECT_TIMEOUT_SECS: u64 = 5;
pub const ACQUIRE_TIMEOUT_SECS: u64 = 5;
pub const REQUEST_TIMEOUT_SECS: u64 = 30;
pub const LOCK_TIMEOUT_MS: u64 = 5_000;
const STATEMENT_TIMEOUT_MS: u64 = REQUEST_TIMEOUT_SECS * 1_000;

#[derive(Debug, thiserror::Error)]
pub enum ErroBanco {
    #[error("DATABASE_URL ausente")]
    UrlAusente,
    #[error("assinatura inválida")]
    AssinaturaInvalida,
    #[error("ambiente sintético e dados sintéticos exigidos")]
    AmbienteSinteticoAusente,
    #[error("URL do seed precisa apontar para banco sintético em host local")]
    UrlNaoSintetica,
    #[error("PHATI_SEED_SENHA ausente, vazia ou com menos de 16 caracteres")]
    SenhaSementeInvalida,
    #[error("banco de homologação tem dado além do sintético; semente recusada sem gravar")]
    BancoNaoSintetico,
    #[error("contexto de acesso inválido")]
    ContextoInvalido,
    #[error("PHATI_CHAVE_CPF ausente")]
    ChaveCpfAusente,
    #[error("PHATI_CHAVE_CPF fora da forma canônica base64url de 32 bytes")]
    ChaveCpfInvalida,
    #[error("cifra de CPF inválida")]
    CifraCpfInvalida,
    #[error("CPF legado inválido na coluna antiga")]
    CpfLegadoInvalido,
    #[error(
        "tabela {0} do Django tem linhas e não tem destino no Rust; importação recusada sem gravar"
    )]
    TabelaSemDestino(String),
    #[error("tabela {0} do Django não existe na origem; importação recusada sem gravar")]
    OrigemIncompleta(String),
    #[error("referência para a tabela {0} sem linha importada; importação recusada sem gravar")]
    ReferenciaSemDestino(String),
    #[error(
        "tabela {tabela}, coluna {coluna}: dado sem destino no Rust; importação recusada sem gravar"
    )]
    ColunaSemDestino { tabela: String, coluna: String },
    #[error("tabela {tabela}, campo {campo} ausente ou fora do tipo esperado")]
    CampoOrigemInvalido { tabela: String, campo: String },
    #[error(
        "tabela {tabela}, campo {campo}: valor fora da regra do domínio; importação recusada sem gravar"
    )]
    ValorOrigemInvalido { tabela: String, campo: String },
    #[error("senha da origem sem o prefixo argon2id do Django; importação recusada sem gravar")]
    HashSemPrefixoArgon2,
    #[error("CPF da origem inválido; importação recusada sem gravar")]
    CpfOrigemInvalido,
    #[error(
        "cifra do CPF da origem não decifra com PHATI_CHAVE_CPF_ORIGEM; importação recusada sem gravar"
    )]
    CifraOrigemInvalida,
    #[error("registro de origem já gravado por outra execução; transação desfeita")]
    ImportacaoConflito,
    #[error("importação sem contexto de plataforma assinado; nada gravado")]
    ImportacaoContextoAusente,
    #[error(
        "origem diferente da já importada neste destino, ou destino com importação sem identidade gravada; nada gravado"
    )]
    OrigemDiferente,
    #[error(
        "destino não vazio: há pessoa ou empresa sem origem importada (semente ou dado de teste); esvazie o banco Rust de teste antes de importar; nada gravado"
    )]
    DestinoNaoVazio,
    #[error("variável {0} ausente ou inválida para a importação")]
    ImportacaoVariavelAusente(&'static str),
    #[error(transparent)]
    Auditoria(#[from] dominio::auditoria::ErroAuditoria),
    #[error("conexão excedeu o tempo limite")]
    ConexaoTimeout,
    #[error(transparent)]
    Sqlx(#[from] sqlx::Error),
    #[error(transparent)]
    Migracao(#[from] sqlx::migrate::MigrateError),
}

/// Texto seguro para o operador: o `DETAIL` do Postgres traz valor de linha (CPF, e-mail), então não sai.
/// Violação de restrição vira SQLSTATE, tabela e restrição. Os demais erros saem pelo `Debug` (nome da variante
/// e identificadores de tabela, coluna ou ação), que não carregam valor de linha; `Sqlx` sem banco usa o `Display`.
pub fn resumo_seguro(erro: &ErroBanco) -> String {
    match erro {
        ErroBanco::Sqlx(sqlx_erro)
        | ErroBanco::Migracao(sqlx::migrate::MigrateError::Execute(sqlx_erro))
        | ErroBanco::Migracao(sqlx::migrate::MigrateError::ExecuteMigration(sqlx_erro, _)) => {
            resumo_sqlx(sqlx_erro)
        }
        // O Debug da ação desconhecida trazia o valor bruto da ação (dado da origem): sai só o nome da variante.
        ErroBanco::Auditoria(dominio::auditoria::ErroAuditoria::AcaoDesconhecida(_)) => {
            "Auditoria(AcaoDesconhecida)".to_owned()
        }
        outro => format!("{outro:?}"),
    }
}

// Debug de `sqlx::Error::Database` imprime o DETAIL do Postgres (valor da linha): por isso o caminho da migração
// também passa por aqui, e não pelo Debug do `MigrateError`.
fn resumo_sqlx(erro: &sqlx::Error) -> String {
    match erro {
        sqlx::Error::Database(banco) => format!(
            "erro do banco: sqlstate={} tabela={} restricao={}",
            banco.code().as_deref().unwrap_or("-"),
            banco.table().unwrap_or("-"),
            banco.constraint().unwrap_or("-")
        ),
        outro => outro.to_string(),
    }
}

/// Alvo de um evento de auditoria: tipo (nome da entidade, como o Django grava `alvo_tipo`), id e empresa do evento.
pub struct AlvoAuditoria<'a> {
    pub tipo: &'a str,
    pub id: i64,
    /// Empresa do evento; `None` quando o alvo não tem empresa. Alvo pessoa leva a `empresa_origem_id` dela (Django `auditar(..., pessoa.empresa_origem_id)`, `login.py:38`).
    pub empresa_id: Option<i64>,
    /// Lugar do alvo (Django `comum.auditoria._lugar_do_alvo`): fazenda do evento, quando o alvo é de fazenda/sub-área.
    pub fazenda_id: Option<i64>,
    /// Sub-área do alvo; `Some` só quando o alvo é sub-área.
    pub sub_area_id: Option<i64>,
}

/// Grava o evento na transação da ação, aplicando o contrato único de ações/allowlist.
pub async fn registrar_auditoria(
    tx: &mut Transaction<'_, Postgres>,
    pessoa_id: Option<i64>,
    acao: &str,
    detalhes: serde_json::Map<String, serde_json::Value>,
) -> Result<(), ErroBanco> {
    inserir_evento(tx, pessoa_id, acao, detalhes, None).await
}

/// Como `registrar_auditoria`, com alvo: `alvo_tipo`, `alvo_id` e `empresa_id` (Django
/// `comum.auditoria.auditar`, `servidor/comum/auditoria.py:142-159`).
pub async fn registrar_auditoria_com_alvo(
    tx: &mut Transaction<'_, Postgres>,
    pessoa_id: Option<i64>,
    acao: &str,
    detalhes: serde_json::Map<String, serde_json::Value>,
    alvo: AlvoAuditoria<'_>,
) -> Result<(), ErroBanco> {
    inserir_evento(tx, pessoa_id, acao, detalhes, Some(alvo)).await
}

// Único INSERT de auditoria: alvo opcional, para os dois caminhos públicos acima.
async fn inserir_evento(
    tx: &mut Transaction<'_, Postgres>,
    pessoa_id: Option<i64>,
    acao: &str,
    detalhes: serde_json::Map<String, serde_json::Value>,
    alvo: Option<AlvoAuditoria<'_>>,
) -> Result<(), ErroBanco> {
    let detalhe = dominio::auditoria::detalhe_filtrado(acao, detalhes)?;
    let (tipo, id, empresa_id, fazenda_id, sub_area_id) = match alvo {
        Some(alvo) => (
            alvo.tipo.to_owned(),
            Some(alvo.id),
            alvo.empresa_id,
            alvo.fazenda_id,
            alvo.sub_area_id,
        ),
        None => (String::new(), None, None, None, None),
    };
    sqlx::query(
        "INSERT INTO app.evento_auditoria
             (pessoa_id, acao, detalhe, alvo_tipo, alvo_id, empresa_id, fazenda_id, sub_area_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    )
    .bind(pessoa_id)
    .bind(acao)
    .bind(serde_json::Value::Object(detalhe))
    .bind(tipo)
    .bind(id)
    .bind(empresa_id)
    .bind(fazenda_id)
    .bind(sub_area_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub fn assinatura(
    secret: &[u8],
    transacao: i64,
    plataforma: &str,
    empresas: &str,
    empresas_de_fazendas: &str,
    fazendas: &str,
) -> String {
    let mut mac =
        HmacSha256::new_from_slice(secret).expect("HMAC aceita segredo de qualquer tamanho");
    mac.update(
        format!("{transacao}|{plataforma}|{empresas}|{empresas_de_fazendas}|{fazendas}").as_bytes(),
    );
    hex::encode(mac.finalize().into_bytes())
}

pub fn assinatura_pessoa(secret: &[u8], transacao: i64, pessoa: i64) -> String {
    let mut mac =
        HmacSha256::new_from_slice(secret).expect("HMAC aceita segredo de qualquer tamanho");
    mac.update(format!("{transacao}|{pessoa}").as_bytes());
    hex::encode(mac.finalize().into_bytes())
}

pub fn pool_options() -> PgPoolOptions {
    PgPoolOptions::new()
        .max_connections(10)
        .acquire_timeout(Duration::from_secs(ACQUIRE_TIMEOUT_SECS))
}

async fn conectar_com_opcoes(opcoes: PgConnectOptions) -> Result<PgPool, ErroBanco> {
    Ok(tokio::time::timeout(
        Duration::from_secs(CONNECT_TIMEOUT_SECS),
        pool_options().connect_with(opcoes),
    )
    .await
    .map_err(|_| ErroBanco::ConexaoTimeout)??)
}

pub async fn conectar(url: &str) -> Result<PgPool, ErroBanco> {
    conectar_com_opcoes(PgConnectOptions::from_str(url)?).await
}

// Conexão de dono da migração: reusa as mesmas variáveis do serviço `migracao` do compose
// (PHATI_BANCO_*), em vez de uma URL só do crate `banco`.
fn opcoes_migracao_de(
    valor: impl Fn(&str) -> Option<String>,
) -> Result<PgConnectOptions, ErroBanco> {
    let usuario = valor("PHATI_BANCO_DONO_USUARIO").ok_or(ErroBanco::UrlAusente)?;
    let senha = valor("PHATI_BANCO_DONO_SENHA").unwrap_or_default();
    let host = valor("PHATI_BANCO_HOST").unwrap_or_else(|| "banco".to_owned());
    let porta = match valor("PHATI_BANCO_PORTA") {
        Some(texto) => texto.parse::<u16>().map_err(|_| ErroBanco::UrlAusente)?,
        None => 5432,
    };
    let banco = valor("PHATI_BANCO_NOME").unwrap_or_else(|| "phati".to_owned());
    let mut opcoes = PgConnectOptions::new()
        .host(&host)
        .port(porta)
        .username(&usuario)
        .database(&banco);
    if !senha.is_empty() {
        opcoes = opcoes.password(&senha);
    }
    Ok(opcoes)
}

pub async fn conectar_migracao() -> Result<PgPool, ErroBanco> {
    conectar_com_opcoes(opcoes_migracao_de(|nome| std::env::var(nome).ok())?).await
}

// Versão ausente (aplicada no banco por uma versão mais nova do código) não recusa: as migrações são aditivas
// (AGENTS §Código), então o código antigo roda sobre o esquema novo. Checksum divergente continua recusado
// (VersionMismatch). Sem isso, a implantação do SHA anterior na pilha Rust falha em `banco migrar` (T8.2a).
pub async fn migrar(pool: &PgPool) -> Result<(), ErroBanco> {
    let mut migrador = sqlx::migrate!();
    migrador.set_ignore_missing(true);
    migrador.run(pool).await?;
    Ok(())
}

// Migração aditiva + preenchimento das linhas legadas: o SQL não tem a chave, então a conversão
// para cpf_busca/cpf_cifrado (HKDF + AEAD) roda em Rust na mesma partida que migra o banco.
pub async fn migrar_com_chave(pool: &PgPool, chave: &ChaveCpf) -> Result<(), ErroBanco> {
    migrar(pool).await?;
    proteger_cpfs_existentes(pool, chave).await?;
    Ok(())
}

pub async fn proteger_cpfs_existentes(pool: &PgPool, chave: &ChaveCpf) -> Result<usize, ErroBanco> {
    type LinhaCpfPendente = (i64, String, Option<String>, Option<Vec<u8>>);
    let mut tx = pool.begin().await?;
    let pendentes: Vec<LinhaCpfPendente> = sqlx::query_as(
        "SELECT id, cpf, cpf_busca, cpf_cifrado FROM app.pessoa
         WHERE cpf_busca IS NULL OR cpf_cifrado IS NULL OR cpf <> 'removido:' || id::text
         FOR UPDATE",
    )
    .fetch_all(&mut *tx)
    .await?;
    let total = pendentes.len();
    for (id, cpf_legado, busca_atual, cifrado_atual) in pendentes {
        let (busca, cifrado) = match (busca_atual, cifrado_atual) {
            (Some(busca), Some(cifrado)) => (busca, cifrado),
            (busca_atual, cifrado_atual) => {
                let cpf =
                    dominio::cpf_normalizado(&cpf_legado).ok_or(ErroBanco::CpfLegadoInvalido)?;
                let busca = busca_atual.unwrap_or_else(|| chave.busca(&cpf));
                let cifrado = match cifrado_atual {
                    Some(cifrado) => cifrado,
                    None => chave.cifrar(&cpf)?,
                };
                (busca, cifrado)
            }
        };
        sqlx::query(
            "UPDATE app.pessoa SET cpf = $1, cpf_busca = $2, cpf_cifrado = $3 WHERE id = $4",
        )
        .bind(valor_legado(id))
        .bind(busca)
        .bind(cifrado)
        .bind(id)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(total)
}

// Formato das listas que o banco aceita (app.contexto_valido): vazia (ausência de IDs) ou IDs decimais separados por vírgula,
// cada um dentro de i64. Conferido aqui antes de abrir a transação: contexto malformado não vira transação.
pub fn validar_contexto(
    pessoa: i64,
    plataforma: &str,
    empresas: &str,
    empresas_de_fazendas: &str,
    fazendas: &str,
) -> Result<(), ErroBanco> {
    let lista_valida = |s: &str| {
        s.is_empty()
            || s.split(',').all(|id| {
                !id.is_empty()
                    && id.bytes().all(|b| b.is_ascii_digit())
                    && id.parse::<i64>().is_ok()
            })
    };
    let valido = pessoa >= 0
        && matches!(plataforma, "" | "1")
        && lista_valida(empresas)
        && lista_valida(empresas_de_fazendas)
        && lista_valida(fazendas);
    if valido {
        Ok(())
    } else {
        Err(ErroBanco::ContextoInvalido)
    }
}

// Um único caminho para o `lock_timeout` e o `statement_timeout` locais (set_config(..., true)) da transação com
// contexto (spec 022, Fases 1 e 2). Sem timeout global: migração e consulta longa fora da transação seguem sem corte.
pub async fn aplicar_lock_timeout_local(
    tx: &mut Transaction<'_, Postgres>,
) -> Result<(), sqlx::Error> {
    sqlx::query("SELECT set_config('lock_timeout', $1, true)")
        .bind(format!("{LOCK_TIMEOUT_MS}ms"))
        .execute(&mut **tx)
        .await?;
    sqlx::query("SELECT set_config('statement_timeout', $1, true)")
        .bind(format!("{STATEMENT_TIMEOUT_MS}ms"))
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// Escopos assinados da pessoa ativa, calculados a partir dos vínculos reais no banco.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EscopoPessoa {
    pub plataforma: String,
    pub empresas: String,
    pub empresas_de_fazendas: String,
    pub fazendas: String,
}

fn lista_de_ids(ids: BTreeSet<i64>) -> String {
    ids.into_iter()
        .map(|id| id.to_string())
        .collect::<Vec<_>>()
        .join(",")
}

/// Lê os vínculos ativos da pessoa pela identidade assinada (função SECURITY DEFINER) e monta
/// os escopos do contexto transacional; o papel `app` não lê concessão fora do próprio vínculo.
pub async fn escopo_da_pessoa(
    pool: &PgPool,
    pessoa: i64,
    secret: &[u8],
) -> Result<EscopoPessoa, ErroBanco> {
    let mut tx = pool.begin().await?;
    aplicar_lock_timeout_local(&mut tx).await?;
    let txid: i64 = sqlx::query_scalar("SELECT txid_current()::bigint")
        .fetch_one(&mut *tx)
        .await?;
    let sig_pessoa = assinatura_pessoa(secret, txid, pessoa);
    for (k, v) in [
        ("app.pessoa", pessoa.to_string()),
        ("app.assinatura_pessoa", sig_pessoa),
    ] {
        sqlx::query("SELECT set_config($1, $2, true)")
            .bind(k)
            .bind(v)
            .execute(&mut *tx)
            .await?;
    }
    sqlx::query("SET LOCAL ROLE app").execute(&mut *tx).await?;
    let de_plataforma: bool = sqlx::query_scalar("SELECT app.administrador_de_plataforma($1)")
        .bind(pessoa)
        .fetch_one(&mut *tx)
        .await?;
    // Uma avaliação de vinculos_com_base: linha com fazenda nula é empresa; a expansão de empresa inteira já vem
    // da função (0004), igual a app.fazendas_vinculadas.
    let linhas: Vec<(i64, Option<i64>)> = sqlx::query_as(
        "SELECT empresa_id, fazenda_id FROM app.empresas_e_fazendas_vinculadas($1, statement_timestamp())",
    )
    .bind(pessoa)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let mut empresas: BTreeSet<i64> = BTreeSet::new();
    let mut fazendas: BTreeSet<i64> = BTreeSet::new();
    for (empresa, fazenda) in linhas {
        empresas.insert(empresa);
        fazendas.extend(fazenda);
    }
    Ok(EscopoPessoa {
        plataforma: if de_plataforma { "1" } else { "" }.to_string(),
        empresas_de_fazendas: lista_de_ids(empresas.clone()),
        empresas: lista_de_ids(empresas),
        fazendas: lista_de_ids(fazendas),
    })
}

struct EscoposTransacao<'a> {
    plataforma: &'a str,
    empresas: &'a str,
    empresas_de_fazendas: &'a str,
    fazendas: &'a str,
}

pub async fn transacao_com_contexto<'a>(
    pool: &'a PgPool,
    pessoa: i64,
    plataforma: &str,
    empresas: &str,
    empresas_de_fazendas: &str,
    fazendas: &str,
    secret: &[u8],
) -> Result<Transaction<'a, Postgres>, ErroBanco> {
    transacao_com_contexto_iniciada(
        pool,
        pessoa,
        EscoposTransacao {
            plataforma,
            empresas,
            empresas_de_fazendas,
            fazendas,
        },
        secret,
        false,
    )
    .await
}

/// Transação com snapshot único (REPEATABLE READ) definido no BEGIN, antes de qualquer consulta:
/// leitura de perfil e de atributos enxergam o mesmo estado mesmo com escrita concorrente.
pub async fn transacao_com_contexto_repetivel<'a>(
    pool: &'a PgPool,
    pessoa: i64,
    plataforma: &str,
    empresas: &str,
    empresas_de_fazendas: &str,
    fazendas: &str,
    secret: &[u8],
) -> Result<Transaction<'a, Postgres>, ErroBanco> {
    transacao_com_contexto_iniciada(
        pool,
        pessoa,
        EscoposTransacao {
            plataforma,
            empresas,
            empresas_de_fazendas,
            fazendas,
        },
        secret,
        true,
    )
    .await
}

async fn transacao_com_contexto_iniciada<'a>(
    pool: &'a PgPool,
    pessoa: i64,
    escopos: EscoposTransacao<'_>,
    secret: &[u8],
    repetivel: bool,
) -> Result<Transaction<'a, Postgres>, ErroBanco> {
    validar_contexto(
        pessoa,
        escopos.plataforma,
        escopos.empresas,
        escopos.empresas_de_fazendas,
        escopos.fazendas,
    )?;
    let mut tx = if repetivel {
        pool.begin_with("BEGIN ISOLATION LEVEL REPEATABLE READ")
            .await?
    } else {
        pool.begin().await?
    };
    aplicar_lock_timeout_local(&mut tx).await?;
    let txid: i64 = sqlx::query_scalar("SELECT txid_current()::bigint")
        .fetch_one(&mut *tx)
        .await?;
    let sig = assinatura(
        secret,
        txid,
        escopos.plataforma,
        escopos.empresas,
        escopos.empresas_de_fazendas,
        escopos.fazendas,
    );
    let sig_pessoa = assinatura_pessoa(secret, txid, pessoa);
    for (k, v) in [
        ("app.pessoa", pessoa.to_string()),
        ("app.plataforma", escopos.plataforma.to_owned()),
        ("app.empresas", escopos.empresas.to_owned()),
        (
            "app.empresas_de_fazendas",
            escopos.empresas_de_fazendas.to_owned(),
        ),
        ("app.fazendas", escopos.fazendas.to_owned()),
        ("app.assinatura", sig),
        ("app.assinatura_pessoa", sig_pessoa),
    ] {
        sqlx::query("SELECT set_config($1, $2, true)")
            .bind(k)
            .bind(v)
            .execute(&mut *tx)
            .await?;
    }
    // O banco é a fonte da verdade: contexto com assinatura ou chave erradas não vira Ok(tx).
    let valido: bool = sqlx::query_scalar("SELECT app.contexto_valido()")
        .fetch_one(&mut *tx)
        .await?;
    if !valido {
        return Err(ErroBanco::ContextoInvalido);
    }
    Ok(tx)
}

pub async fn pode_na_transacao(
    tx: &mut Transaction<'_, Postgres>,
    pessoa: i64,
    empresa: i64,
    fazenda: i64,
    ver: bool,
) -> Result<bool, ErroBanco> {
    pode_na_transacao_com_regra(
        tx,
        pessoa,
        if ver { Acao::Ver } else { Acao::Editar },
        empresa,
        fazenda,
        None,
        0,
    )
    .await
}

/// Alcance de leitura de uma fazenda: `visivel` (a fazenda inteira ou alguma sub-área concedida, Django
/// `fazendas_das_sub_areas`, `servidor/territorio/listagem.py`) e `inteira` (a fazenda toda, dado que é só dela).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AlcanceFazenda {
    pub visivel: bool,
    pub inteira: bool,
}

// Usa só `app.autorizado`, sem predicado paralelo. A CTE é MATERIALIZED: a fazenda inteira é decidida uma vez, e a
// sub-área só é consultada quando ela não basta.
pub async fn alcance_da_fazenda_na_transacao(
    tx: &mut Transaction<'_, Postgres>,
    pessoa: i64,
    empresa: i64,
    fazenda: i64,
) -> Result<AlcanceFazenda, ErroBanco> {
    let (visivel, inteira): (bool, bool) = sqlx::query_as(
        "WITH base AS MATERIALIZED (
             SELECT app.autorizado($1, $2, NULL, 'ver') AS fazenda_inteira,
                    COALESCE((SELECT c.pessoa_id = $3 FROM app.contexto() c), false) AS mesma_pessoa
         )
         SELECT (CASE WHEN b.fazenda_inteira THEN true ELSE EXISTS (
                     SELECT 1 FROM app.sub_area s
                     WHERE s.empresa_id = $1 AND s.fazenda_id = $2 AND app.autorizado($1, $2, s.id, 'ver')
                 ) END) AND b.mesma_pessoa,
                b.fazenda_inteira AND b.mesma_pessoa
         FROM base b",
    )
    .bind(empresa)
    .bind(fazenda)
    .bind(pessoa)
    .fetch_one(&mut **tx)
    .await?;
    Ok(AlcanceFazenda { visivel, inteira })
}

// Publicar camada (chave `publicar_camada`, catálogo da 0012): fazenda inteira, sem sub-área (alvo sem sub-área não
// alcança concessão de sub-área). Mesma app.autorizado de pode_na_transacao_com_regra, sem lista de papéis.
pub async fn pode_publicar_na_transacao(
    tx: &mut Transaction<'_, Postgres>,
    pessoa: i64,
    empresa: i64,
    fazenda: i64,
) -> Result<bool, ErroBanco> {
    let (permitido,): (bool,) = sqlx::query_as(
        "SELECT app.autorizado($1, $2, NULL, 'publicar_camada') AND COALESCE((SELECT c.pessoa_id = $3 FROM app.contexto() c), false)",
    )
    .bind(empresa)
    .bind(fazenda)
    .bind(pessoa)
    .fetch_one(&mut **tx)
    .await?;
    Ok(permitido)
}

// Decide pela função SECURITY DEFINER app.autorizado (única regra de acesso do banco), sem
// SELECT direto em tabela de permissão. O último termo exige que a pessoa pedida seja a do contexto.
pub async fn pode_na_transacao_com_regra(
    tx: &mut Transaction<'_, Postgres>,
    pessoa: i64,
    acao: Acao,
    empresa: i64,
    fazenda: i64,
    sub_area: Option<i64>,
    nivel_requerido: i32,
) -> Result<bool, ErroBanco> {
    let chave = match acao {
        Acao::Ver => "ver",
        Acao::Editar => "editar",
        Acao::CriarFazenda => "criar_fazenda",
        Acao::CriarSubArea => "criar_sub_area",
        Acao::Renomear => "renomear",
        Acao::LancarMatricula => "lancar_matricula",
        Acao::TornarRevisaoVigente => "tornar_revisao_vigente",
        Acao::Arquivar => "arquivar",
        Acao::Desarquivar => "desarquivar",
    };
    let (permitido,): (bool,) = sqlx::query_as(
        "SELECT app.autorizado($1, $2, $3, $4, NULL, $5) AND COALESCE((SELECT c.pessoa_id = $6 FROM app.contexto() c), false)",
    )
    .bind(empresa)
    .bind(fazenda)
    .bind(sub_area)
    .bind(chave)
    .bind(nivel_requerido)
    .bind(pessoa)
    .fetch_one(&mut **tx)
    .await?;
    Ok(permitido)
}

fn database_url_de(valor: Option<&str>) -> Result<String, ErroBanco> {
    valor.map(str::to_owned).ok_or(ErroBanco::UrlAusente)
}

pub fn database_url() -> Result<String, ErroBanco> {
    let valor = std::env::var("DATABASE_URL").ok();
    database_url_de(valor.as_deref())
}

fn host_e_local(host: &str) -> bool {
    let host_sem_colchete = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(host);
    host_sem_colchete == "localhost"
        || host_sem_colchete
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}

fn hostaddr_ambiente_e_local(hostaddr: Option<&str>) -> bool {
    match hostaddr.map(str::trim) {
        None | Some("") => true,
        Some(valor) => valor
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback()),
    }
}

fn valor_hexadecimal(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

// Mesmo decoder do userinfo do sqlx (url::Url): percent-decoda sem transformar `+` em espaço.
pub fn percent_decodificar(texto: &str) -> String {
    let bytes = texto.as_bytes();
    let mut saida = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(alto), Some(baixo)) = (
                valor_hexadecimal(bytes[i + 1]),
                valor_hexadecimal(bytes[i + 2]),
            )
        {
            saida.push(alto * 16 + baixo);
            i += 3;
            continue;
        }
        saida.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&saida).into_owned()
}

fn url_tem_parametro_hostaddr(url: &str) -> bool {
    let Some((_, query)) = url.split_once('?') else {
        return false;
    };
    query.split('&').any(|parametro| {
        let chave = parametro.split('=').next().unwrap_or("");
        percent_decodificar(&chave.replace('+', " ")) == "hostaddr"
    })
}

fn opcoes_do_seed<'a>(
    ambiente: Option<&str>,
    dados: Option<&str>,
    url: Option<&'a str>,
) -> Result<(&'a str, PgConnectOptions), ErroBanco> {
    if ambiente != Some("teste") || dados != Some("sinteticos") {
        return Err(ErroBanco::AmbienteSinteticoAusente);
    }
    let url = url.ok_or(ErroBanco::UrlAusente)?;
    // sqlx 0.9.1 não expõe getter de hostaddr em PgConnectOptions (só o setter), então não dá
    // para inspecionar o valor já parseado: o parâmetro hostaddr na query é recusado e o
    // PGHOSTADDR herdado do ambiente só passa quando é loopback.
    let hostaddr_ambiente = std::env::var("PGHOSTADDR").ok();
    if !hostaddr_ambiente_e_local(hostaddr_ambiente.as_deref()) || url_tem_parametro_hostaddr(url) {
        return Err(ErroBanco::UrlNaoSintetica);
    }
    let opcoes = PgConnectOptions::from_str(url).map_err(|_| ErroBanco::UrlNaoSintetica)?;
    let banco_sintetico = opcoes
        .get_database()
        .is_some_and(|db| db.starts_with("phati_teste") || db.starts_with("phati020_seed_"));
    if !host_e_local(opcoes.get_host()) || !banco_sintetico {
        return Err(ErroBanco::UrlNaoSintetica);
    }
    Ok((url, opcoes))
}

// Semente da homologação Rust (spec 020 T5.5). Só o serviço `semente` do compose define PHATI_AMBIENTE=homologacao
// (nenhum serviço do `up` define; o padrão do compose não tem o valor). Não usa URL: conecta como dono pelas
// PHATI_BANCO_* da própria pilha, e só aceita o host `banco` e o banco `phati` dela, sem PGHOSTADDR.
const AMBIENTE_HOMOLOGACAO: &str = "homologacao";
const HOST_PILHA_HOMOLOGACAO: &str = "banco";
const BANCO_PILHA_HOMOLOGACAO: &str = "phati";

// Senha da semente de homologação vem de PHATI_SEED_SENHA (nunca versionada; o repositório é público).
const TAMANHO_MINIMO_SENHA_SEMENTE: usize = 16;

// Hash Argon2id (mesmo padrão do login) da senha da semente; a senha nunca é impressa nem persistida em claro.
fn hash_senha_de_homologacao(valor: impl Fn(&str) -> Option<String>) -> Result<String, ErroBanco> {
    let senha = valor("PHATI_SEED_SENHA").unwrap_or_default();
    if senha.trim().chars().count() < TAMANHO_MINIMO_SENHA_SEMENTE {
        return Err(ErroBanco::SenhaSementeInvalida);
    }
    use argon2::PasswordHasher;
    argon2::Argon2::default()
        .hash_password(senha.as_bytes())
        .map(|hash| hash.to_string())
        .map_err(|_| ErroBanco::SenhaSementeInvalida)
}

fn opcoes_de_homologacao(
    dados: Option<&str>,
    valor: impl Fn(&str) -> Option<String>,
) -> Result<PgConnectOptions, ErroBanco> {
    if dados != Some("sinteticos") {
        return Err(ErroBanco::AmbienteSinteticoAusente);
    }
    let host = valor("PHATI_BANCO_HOST").unwrap_or_else(|| HOST_PILHA_HOMOLOGACAO.to_owned());
    let banco = valor("PHATI_BANCO_NOME").unwrap_or_else(|| BANCO_PILHA_HOMOLOGACAO.to_owned());
    let hostaddr_presente = valor("PGHOSTADDR").is_some_and(|texto| !texto.trim().is_empty());
    if host != HOST_PILHA_HOMOLOGACAO || banco != BANCO_PILHA_HOMOLOGACAO || hostaddr_presente {
        return Err(ErroBanco::UrlNaoSintetica);
    }
    opcoes_migracao_de(&valor)
}

// Função pura: recebe os valores lidos do ambiente, para o teste cobrir cada caminho sem mexer em env global.
pub fn url_do_seed(
    ambiente: Option<&str>,
    dados: Option<&str>,
    url: Option<&str>,
) -> Result<String, ErroBanco> {
    let (url, _) = opcoes_do_seed(ambiente, dados, url)?;
    Ok(url.to_owned())
}

// CPF sintético é derivado dos nove dígitos-base com os verificadores calculados; não fica
// gravado em claro no arquivo nem no código do seed.
fn cpf_sintetico() -> String {
    let mut digitos = vec![5u32, 2, 9, 9, 8, 2, 2, 4, 7];
    for tamanho in [9usize, 10] {
        let soma: u32 = digitos[..tamanho]
            .iter()
            .enumerate()
            .map(|(i, digito)| digito * (tamanho as u32 + 1 - i as u32))
            .sum();
        digitos.push((soma * 10 % 11) % 10);
    }
    digitos
        .into_iter()
        .map(|digito| char::from_digit(digito, 10).expect("dígito decimal"))
        .collect()
}

// A trava roda antes de qualquer conexão: ambiente, dados, URL ou chave errados não conectam nem migram.
pub async fn executar_seed(
    ambiente: Option<&str>,
    dados: Option<&str>,
    url: Option<&str>,
    chave_cpf: Option<&str>,
) -> Result<(), ErroBanco> {
    let homologacao = ambiente == Some(AMBIENTE_HOMOLOGACAO);
    let (opcoes, hash_senha) = if homologacao {
        let opcoes = opcoes_de_homologacao(dados, |nome| std::env::var(nome).ok())?;
        let hash = hash_senha_de_homologacao(|nome| std::env::var(nome).ok())?;
        (opcoes, hash)
    } else {
        (
            opcoes_do_seed(ambiente, dados, url)?.1,
            HASH_SENHA_SINTETICO.to_owned(),
        )
    };
    let chave = ChaveCpf::de_variavel(chave_cpf)?;
    let pool = conectar_com_opcoes(opcoes).await?;
    if homologacao {
        verificar_banco_sintetico(&pool, &chave).await?;
    }
    migrar_com_chave(&pool, &chave).await?;
    semear(&pool, &chave, &hash_senha, homologacao).await
}

// Guarda da homologação: só leitura, em transação própria, antes de qualquer DDL ou INSERT. Sob FORCE RLS o dono
// não enxerga as linhas; por isso lê como o papel de migração (BYPASSRLS), do qual o dono é membro
// (servidor/banco/papeis.sql:34). Banco sem o schema (vazio) passa.
pub async fn verificar_banco_sintetico(pool: &PgPool, chave: &ChaveCpf) -> Result<(), ErroBanco> {
    let cpf_busca = chave.busca(&cpf_sintetico());
    let mut tx = pool.begin().await?;
    let existe: bool = sqlx::query_scalar("SELECT to_regclass('app.empresa') IS NOT NULL")
        .fetch_one(&mut *tx)
        .await?;
    if !existe {
        tx.rollback().await?;
        return Ok(());
    }
    sqlx::query("SET LOCAL ROLE phati_migracao")
        .execute(&mut *tx)
        .await?;
    let nao_sinteticos = contar_nao_sinteticos(&mut tx, &cpf_busca).await?;
    tx.rollback().await?;
    if nao_sinteticos > 0 {
        return Err(ErroBanco::BancoNaoSintetico);
    }
    Ok(())
}

// Linhas fora do sintético. `IS NOT TRUE` conta também a condição que dá NULL (cpf_busca nulo), que NOT(...) deixava passar.
async fn contar_nao_sinteticos(
    conexao: &mut sqlx::PgConnection,
    cpf_busca: &str,
) -> Result<i64, ErroBanco> {
    let total: i64 = sqlx::query_scalar(
        "SELECT (SELECT count(*) FROM app.empresa WHERE ((id = 1 AND nome = 'Empresa Sintetica') OR (id = 2 AND nome = 'Empresa Sintetica Dois')) IS NOT TRUE)
              + (SELECT count(*) FROM app.fazenda WHERE ((empresa_id = 1 AND nome IN ('Fazenda Sintetica Um', 'Fazenda Sintetica Dois')) OR (empresa_id = 2 AND nome = 'Fazenda Sintetica Um')) IS NOT TRUE)
              + (SELECT count(*) FROM app.pessoa WHERE (id = 1 AND cpf_busca = $1) IS NOT TRUE)",
    )
    .bind(cpf_busca)
    .fetch_one(conexao)
    .await?;
    Ok(total)
}

// Escrita da semente numa transação. Na homologação, a transação inteira roda como papel de migração (o dono é
// NOBYPASSRLS e sob FORCE RLS recusa o INSERT). Antes da escrita, a guarda. Depois dela, duas checagens: linha
// pré-existente alterada, e contagem de `pessoa` mais as tabelas do sintetico.sql igual à de uma semente em tabelas
// vazias (`conteudos_de_referencia`), linha a linha. Só se as duas passarem a semente ajusta as sequências (setval),
// que não é transacional: por isso ele roda por último. Recusa desfaz a transação sem mexer em sequência.
pub async fn semear(
    pool: &PgPool,
    chave: &ChaveCpf,
    hash_senha: &str,
    homologacao: bool,
) -> Result<(), ErroBanco> {
    let cpf = cpf_sintetico();
    debug_assert!(dominio::cpf_normalizado(&cpf).is_some());
    let cpf_busca = chave.busca(&cpf);
    let cpf_cifrado = chave.cifrar(&cpf)?;
    let mut tx = pool.begin().await?;
    let tabelas = tabelas_da_semente();
    if homologacao {
        sqlx::query("SET LOCAL ROLE phati_migracao")
            .execute(&mut *tx)
            .await?;
        if contar_nao_sinteticos(&mut tx, &cpf_busca).await? > 0 {
            return Err(ErroBanco::BancoNaoSintetico);
        }
        // Foto das tabelas que a semente escreve: se o seed sobrescrever linha pré-existente, a escrita é desfeita.
        for tabela in &tabelas {
            sqlx::query(sqlx::AssertSqlSafe(format!(
                "CREATE TEMP TABLE snap_{tabela} ON COMMIT DROP AS SELECT * FROM app.{tabela}"
            )))
            .execute(&mut *tx)
            .await?;
        }
    }
    // Modo teste: setval segue no fluxo normal (inalterado). Homologação: setval fica para depois das checagens.
    escrever_semente(
        &mut tx,
        &cpf_busca,
        &cpf_cifrado,
        hash_senha,
        homologacao,
        !homologacao,
    )
    .await?;
    if homologacao {
        if linhas_pre_existentes_alteradas(&mut tx, &tabelas).await? > 0 {
            return Err(ErroBanco::BancoNaoSintetico);
        }
        // `pessoa` tem o INSERT no código, então entra na comparação junto das tabelas do sintetico.sql.
        let mut comparadas = tabelas.clone();
        comparadas.push("pessoa");
        let esperado =
            conteudos_de_referencia(&mut tx, &comparadas, &cpf_busca, &cpf_cifrado, hash_senha)
                .await?;
        let real = conteudos_das_tabelas(&mut tx, &comparadas).await?;
        if esperado != real {
            return Err(ErroBanco::BancoNaoSintetico);
        }
        ajustar_sequencias(&mut tx).await?;
        sqlx::query("RESET ROLE").execute(&mut *tx).await?;
    }
    tx.commit().await?;
    Ok(())
}

// Os INSERTs e UPDATEs da semente. Na homologação, o segredo RLS fica de fora (é do provisionar, compose.yaml).
async fn escrever_semente(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    cpf_busca: &str,
    cpf_cifrado: &[u8],
    hash_senha: &str,
    homologacao: bool,
    com_sequencias: bool,
) -> Result<(), ErroBanco> {
    sqlx::query(
        "INSERT INTO app.pessoa (id, cpf, cpf_busca, cpf_cifrado, senha_hash)
         VALUES (1, $1, $2, $3, $4) ON CONFLICT DO NOTHING",
    )
    .bind(valor_legado(1))
    .bind(cpf_busca)
    .bind(cpf_cifrado)
    .bind(hash_senha)
    .execute(&mut **tx)
    .await?;
    if homologacao {
        // Zera também o que o login grava (falhas_login, bloqueado_ate): sem isso a re-semeadura recusa por conteúdo.
        sqlx::query(
            "UPDATE app.pessoa SET senha_hash = $1, falhas_login = 0, bloqueado_ate = NULL WHERE id = 1",
        )
            .bind(hash_senha)
            .execute(&mut **tx)
            .await?;
    }
    for consulta in consultas_da_semente() {
        if homologacao && consulta.contains("app.rls_segredo") {
            continue;
        }
        if consulta.contains("setval") && !com_sequencias {
            continue;
        }
        sqlx::query(consulta).execute(&mut **tx).await?;
    }
    Ok(())
}

// setval não é desfeito por ROLLBACK: só a semente sem recusa ajusta as sequências (ver `semear`).
async fn ajustar_sequencias(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
) -> Result<(), ErroBanco> {
    for consulta in consultas_da_semente().filter(|c| c.contains("setval")) {
        sqlx::query(consulta).execute(&mut **tx).await?;
    }
    Ok(())
}

fn consultas_da_semente() -> impl Iterator<Item = &'static str> {
    include_str!("../seed/sintetico.sql")
        .split(';')
        .map(str::trim)
        .filter(|consulta| !consulta.is_empty())
}

// Conteúdo de cada tabela depois de uma semente em tabelas vazias. Roda dentro de um SAVEPOINT: as tabelas são
// esvaziadas, a semente é refeita, lê-se o conteúdo para o Rust, e o ROLLBACK TO devolve o estado real. TRUNCATE é
// transacional no Postgres. `app.permissao` não entra na comparação (saiu de `tabelas_da_semente`): as migrações a gravam com
// ids fixos. `app.cargo_permissao` entra; a 0011 também grava nela `ver_tabela_atributos`.
async fn conteudos_de_referencia(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    tabelas: &[&str],
    cpf_busca: &str,
    cpf_cifrado: &[u8],
    hash_senha: &str,
) -> Result<Vec<Vec<String>>, ErroBanco> {
    sqlx::query("SAVEPOINT referencia_semente")
        .execute(&mut **tx)
        .await?;
    let lista = tabelas
        .iter()
        .map(|tabela| format!("app.{tabela}"))
        .collect::<Vec<_>>()
        .join(", ");
    // Fail-closed: sem o lock em poucos segundos, o TRUNCATE falha e a semente recusa (não espera indefinidamente).
    sqlx::query("SET LOCAL lock_timeout = '5s'")
        .execute(&mut **tx)
        .await?;
    sqlx::query(sqlx::AssertSqlSafe(format!("TRUNCATE {lista} CASCADE")))
        .execute(&mut **tx)
        .await?;
    escrever_semente(tx, cpf_busca, cpf_cifrado, hash_senha, true, false).await?;
    let conteudos = conteudos_das_tabelas(tx, tabelas).await?;
    sqlx::query("ROLLBACK TO SAVEPOINT referencia_semente")
        .execute(&mut **tx)
        .await?;
    Ok(conteudos)
}

// Linhas de cada tabela como JSON texto, ordenadas pelo próprio banco (a referência e a real ficam na mesma ordem).
// Fora da comparação, colunas que não podem ser iguais entre uma semente e outra: com default que chama função
// (now(), nextval()), e as de tipo bytea, que o cpf_cifrado usa com nonce aleatório (cpf.rs). A coluna de identidade
// entra: o sintetico.sql e o INSERT de pessoa dão id explícito em toda tabela da semente com coluna de identidade
// (medido: 10 tabelas e pessoa), então o id é determinístico e trocar ids entre linhas é divergência. Tabela de identidade que a semente
// não preenche daria falso positivo na re-semeadura (TRUNCATE sem RESTART IDENTITY); hoje não há (cargo_permissao
// não tem id). A lista sai do catálogo (pg_attribute, pg_attrdef), não é escrita à mão. Sem colunas comparáveis, recusa.
async fn conteudos_das_tabelas(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    tabelas: &[&str],
) -> Result<Vec<Vec<String>>, ErroBanco> {
    let mut conteudos = Vec::with_capacity(tabelas.len());
    for tabela in tabelas {
        let colunas: Option<String> = sqlx::query_scalar(
            "SELECT string_agg(quote_ident(a.attname), ', ' ORDER BY a.attnum)
             FROM pg_attribute AS a
             WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped
               AND a.atttypid <> 'bytea'::regtype
               AND NOT EXISTS (
                   SELECT 1 FROM pg_attrdef AS d
                   WHERE d.adrelid = a.attrelid AND d.adnum = a.attnum
                     AND pg_get_expr(d.adbin, d.adrelid) LIKE '%(%')",
        )
        .bind(format!("app.{tabela}"))
        .fetch_one(&mut **tx)
        .await?;
        let colunas = colunas.ok_or(ErroBanco::BancoNaoSintetico)?;
        let linhas: Vec<String> = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "SELECT row_to_json(x)::text FROM (SELECT {colunas} FROM app.{tabela}) AS x ORDER BY 1"
        )))
        .fetch_all(&mut **tx)
        .await?;
        conteudos.push(linhas);
    }
    Ok(conteudos)
}

// Tabelas que o próprio sintetico.sql escreve (INSERT INTO app.<tabela>), sem lista à mão. `rls_segredo` fica de fora:
// a foto não copia segredo para memória; a semente só faz DO NOTHING nele. `pessoa` tem o INSERT no código e o UPDATE
// da senha e dos campos de login; entra na comparação de conteúdo, e a guarda dela antes da escrita é a de
// contar_nao_sinteticos (id e cpf_busca).
fn tabelas_da_semente() -> Vec<&'static str> {
    let mut tabelas: Vec<&'static str> = include_str!("../seed/sintetico.sql")
        .split("INSERT INTO app.")
        .skip(1)
        .filter_map(|trecho| {
            trecho
                .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                .next()
        })
        .filter(|tabela| *tabela != "rls_segredo")
        // O catálogo `app.permissao` é gravado pelas migrações (0011 e 0012, com 44 ações do Django e 'ver_tabela_atributos').
        // A semente só acrescenta 'ver' e 900 com ON CONFLICT: comparar a tabela com a referência da semente daria
        // BancoNaoSintetico em toda homologação migrada. Fonte única: a migração, sem repetir as linhas no sintetico.sql.
        .filter(|tabela| *tabela != "permissao")
        .collect();
    tabelas.sort_unstable();
    tabelas.dedup();
    tabelas
}

// Linhas que já existiam na foto e mudaram ou sumiram. Compara a linha inteira como texto (serve a qualquer tipo).
async fn linhas_pre_existentes_alteradas(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    tabelas: &[&str],
) -> Result<i64, ErroBanco> {
    let mut alteradas = 0;
    for tabela in tabelas {
        let total: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(format!(
            "SELECT count(*) FROM (SELECT t::text FROM snap_{tabela} AS t EXCEPT ALL SELECT t::text FROM app.{tabela} AS t) AS d"
        )))
        .fetch_one(&mut **tx)
        .await?;
        alteradas += total;
    }
    Ok(alteradas)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn segredo_rls_de_texto_exige_32_bytes_base64url_canonico() {
        let valido = URL_SAFE.encode([9u8; 32]);
        assert_eq!(segredo_rls_de_texto(&valido), Some(vec![9u8; 32]));
        assert_eq!(segredo_rls_de_texto(""), None);
        assert_eq!(segredo_rls_de_texto(&URL_SAFE.encode([9u8; 31])), None);
        assert_eq!(segredo_rls_de_texto(&URL_SAFE.encode([9u8; 33])), None);
        assert_eq!(segredo_rls_de_texto("!!!nao-base64!!!"), None);
        let mut nao_canonico = valido.clone().into_bytes();
        let pos = nao_canonico.len() - 2;
        const ALFABETO: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        let idx = ALFABETO
            .iter()
            .position(|&c| c == nao_canonico[pos])
            .expect("caractere base64url");
        nao_canonico[pos] = ALFABETO[(idx & !3) | 1];
        let nao_canonico = String::from_utf8(nao_canonico).expect("ASCII");
        assert_eq!(segredo_rls_de_texto(&nao_canonico), None);
        assert_eq!(segredo_rls_de_texto(valido.trim_end_matches('=')), None);
        assert_eq!(segredo_rls_de_texto(&format!(" {valido}")), None);
    }

    #[test]
    fn assinatura_muda_com_transacao_escopo_e_identidade() {
        let a = assinatura(b"segredo", 10, "1", "1", "1:2", "2");
        assert_ne!(a, assinatura(b"segredo", 11, "1", "1", "1:2", "2"));
        assert_ne!(a, assinatura(b"segredo", 10, "1", "1", "1:2", "3"));
        assert_eq!(a.len(), 64);
        assert_ne!(
            assinatura_pessoa(b"segredo", 10, 7),
            assinatura_pessoa(b"segredo", 10, 8)
        );
    }

    #[test]
    fn database_url_ausente_vira_erro_url_ausente() {
        assert!(matches!(database_url_de(None), Err(ErroBanco::UrlAusente)));
    }

    #[test]
    fn opcoes_de_migracao_reusam_variaveis_do_compose() {
        let ambiente = |nome: &str| match nome {
            "PHATI_BANCO_DONO_USUARIO" => Some("dono".to_owned()),
            "PHATI_BANCO_DONO_SENHA" => Some("senha".to_owned()),
            "PHATI_BANCO_HOST" => Some("banco".to_owned()),
            "PHATI_BANCO_PORTA" => Some("5432".to_owned()),
            "PHATI_BANCO_NOME" => Some("phati".to_owned()),
            _ => None,
        };
        assert_eq!(ambiente("OUTRA"), None);
        assert!(opcoes_migracao_de(ambiente).is_ok());
        let minimo = |nome: &str| (nome == "PHATI_BANCO_DONO_USUARIO").then(|| "dono".to_owned());
        assert!(opcoes_migracao_de(minimo).is_ok());
        assert!(matches!(
            opcoes_migracao_de(|_| None),
            Err(ErroBanco::UrlAusente)
        ));
        let porta_invalida = |nome: &str| {
            if nome == "PHATI_BANCO_PORTA" {
                Some("porta".to_owned())
            } else {
                ambiente(nome)
            }
        };
        assert!(matches!(
            opcoes_migracao_de(porta_invalida),
            Err(ErroBanco::UrlAusente)
        ));
    }

    #[test]
    fn database_url_presente_e_devolvida() {
        assert_eq!(
            database_url_de(Some("postgres://u@127.0.0.1:5432/phati")).unwrap(),
            "postgres://u@127.0.0.1:5432/phati"
        );
    }

    #[test]
    fn contexto_recusa_ids_hostis_sem_consultar_catalogo() {
        for valor in [
            "-1",
            "1,",
            "1\u{0000}2",
            "<script>alert(1)</script>",
            "999999999999999999999999",
        ] {
            assert!(
                validar_contexto(7, "", valor, "", "").is_err(),
                "id aceito: {valor:?}"
            );
        }
        assert!(validar_contexto(-1, "", "", "", "").is_err());
        assert!(validar_contexto(7, "", "", "", "").is_ok());
    }

    #[test]
    fn hostaddr_do_ambiente_so_aceita_loopback() {
        assert!(hostaddr_ambiente_e_local(None));
        assert!(hostaddr_ambiente_e_local(Some("")));
        assert!(hostaddr_ambiente_e_local(Some("127.0.0.1")));
        assert!(hostaddr_ambiente_e_local(Some("::1")));
        assert!(!hostaddr_ambiente_e_local(Some("10.0.0.5")));
        assert!(!hostaddr_ambiente_e_local(Some("exemplo.com")));
    }

    #[test]
    fn url_com_hostaddr_na_query_e_detectada_mesmo_codificada() {
        assert!(url_tem_parametro_hostaddr(
            "postgres://u@127.0.0.1:5432/phati_teste?hostaddr=10.0.0.5"
        ));
        assert!(url_tem_parametro_hostaddr(
            "postgres://u@127.0.0.1:5432/phati_teste?sslmode=disable&%68ostaddr=10.0.0.5"
        ));
        assert!(!url_tem_parametro_hostaddr(
            "postgres://u@127.0.0.1:5432/phati_teste?sslmode=disable"
        ));
    }

    // Ambiente da pilha de homologação: `valor` simula as variáveis; nenhum teste conecta.
    fn ambiente_pilha<'a>(pares: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<String> + 'a {
        move |nome| {
            pares
                .iter()
                .find(|(chave, _)| *chave == nome)
                .map(|(_, valor)| (*valor).to_owned())
                .or_else(|| (nome == "PHATI_BANCO_DONO_USUARIO").then(|| "dono".to_owned()))
        }
    }

    #[test]
    fn homologacao_feliz_conecta_no_host_e_banco_da_pilha() {
        let pares = [("PHATI_BANCO_HOST", "banco"), ("PHATI_BANCO_NOME", "phati")];
        let opcoes = opcoes_de_homologacao(Some("sinteticos"), ambiente_pilha(&pares)).unwrap();
        assert_eq!(opcoes.get_host(), "banco");
        assert_eq!(opcoes.get_database(), Some("phati"));
    }

    #[test]
    fn homologacao_sem_variaveis_usa_padrao_da_pilha() {
        let opcoes = opcoes_de_homologacao(Some("sinteticos"), ambiente_pilha(&[])).unwrap();
        assert_eq!(opcoes.get_host(), "banco");
        assert_eq!(opcoes.get_database(), Some("phati"));
    }

    #[test]
    fn homologacao_recusa_dados_ausentes_ou_reais() {
        for dados in [None, Some("reais"), Some("")] {
            assert!(
                matches!(
                    opcoes_de_homologacao(dados, ambiente_pilha(&[])),
                    Err(ErroBanco::AmbienteSinteticoAusente)
                ),
                "dados {dados:?} deveriam ser recusados"
            );
        }
    }

    #[test]
    fn homologacao_recusa_host_fora_da_pilha() {
        for host in ["127.0.0.1", "exemplo.com", "banco.exemplo.com", "Banco", ""] {
            let pares = [("PHATI_BANCO_HOST", host), ("PHATI_BANCO_NOME", "phati")];
            assert!(
                matches!(
                    opcoes_de_homologacao(Some("sinteticos"), ambiente_pilha(&pares)),
                    Err(ErroBanco::UrlNaoSintetica)
                ),
                "host {host:?} deveria ser recusado"
            );
        }
    }

    #[test]
    fn homologacao_recusa_banco_fora_da_pilha() {
        for banco in ["producao", "phati_teste", "phati2", ""] {
            let pares = [("PHATI_BANCO_HOST", "banco"), ("PHATI_BANCO_NOME", banco)];
            assert!(
                matches!(
                    opcoes_de_homologacao(Some("sinteticos"), ambiente_pilha(&pares)),
                    Err(ErroBanco::UrlNaoSintetica)
                ),
                "banco {banco:?} deveria ser recusado"
            );
        }
    }

    #[test]
    fn homologacao_recusa_pghostaddr_presente() {
        for hostaddr in ["10.0.0.5", "127.0.0.1"] {
            let pares = [("PGHOSTADDR", hostaddr)];
            assert!(
                matches!(
                    opcoes_de_homologacao(Some("sinteticos"), ambiente_pilha(&pares)),
                    Err(ErroBanco::UrlNaoSintetica)
                ),
                "PGHOSTADDR {hostaddr} deveria ser recusado"
            );
        }
    }

    #[test]
    fn homologacao_aceita_pghostaddr_vazio() {
        let pares = [("PGHOSTADDR", "  ")];
        assert!(opcoes_de_homologacao(Some("sinteticos"), ambiente_pilha(&pares)).is_ok());
    }

    #[test]
    fn senha_semente_feliz_grava_hash_que_valida_a_senha() {
        use argon2::{PasswordHash, PasswordVerifier};
        let pares = [("PHATI_SEED_SENHA", "senha-da-semente-2026")];
        let hash = hash_senha_de_homologacao(ambiente_pilha(&pares)).unwrap();
        let hash = PasswordHash::new(&hash).unwrap();
        assert!(
            argon2::Argon2::default()
                .verify_password(b"senha-da-semente-2026", &hash)
                .is_ok()
        );
        assert!(
            argon2::Argon2::default()
                .verify_password(b"outra-senha-longa", &hash)
                .is_err()
        );
    }

    #[test]
    fn senha_semente_recusa_ausente_vazia_ou_curta() {
        let casos: [Vec<(&str, &str)>; 4] = [
            vec![],
            vec![("PHATI_SEED_SENHA", "")],
            vec![("PHATI_SEED_SENHA", "                ")],
            vec![("PHATI_SEED_SENHA", "curta-demais-15")],
        ];
        for pares in casos {
            assert!(
                matches!(
                    hash_senha_de_homologacao(ambiente_pilha(&pares)),
                    Err(ErroBanco::SenhaSementeInvalida)
                ),
                "pares {pares:?} deveriam ser recusados"
            );
        }
    }

    #[tokio::test]
    async fn executar_seed_homologacao_sem_dados_sinteticos_recusa_antes_de_conectar() {
        let erro = executar_seed(Some(AMBIENTE_HOMOLOGACAO), Some("reais"), None, None)
            .await
            .unwrap_err();
        assert!(matches!(erro, ErroBanco::AmbienteSinteticoAusente));
    }

    #[test]
    fn ambiente_forjado_nao_entra_no_modo_homologacao() {
        for ambiente in ["Homologacao", "homologacao ", "producao"] {
            assert!(
                matches!(
                    opcoes_do_seed(
                        Some(ambiente),
                        Some("sinteticos"),
                        Some("postgres://u@127.0.0.1:5432/phati")
                    ),
                    Err(ErroBanco::AmbienteSinteticoAusente)
                ),
                "ambiente {ambiente:?} deveria ser recusado"
            );
        }
    }
}
