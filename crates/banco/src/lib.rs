use dominio::Acao;
use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;
use sqlx::{
    PgPool, Postgres, Transaction,
    postgres::{PgConnectOptions, PgPoolOptions},
};
use std::{str::FromStr, time::Duration};

pub type HmacSha256 = Hmac<Sha256>;
pub const CONNECT_TIMEOUT_SECS: u64 = 5;
pub const ACQUIRE_TIMEOUT_SECS: u64 = 5;
pub const REQUEST_TIMEOUT_SECS: u64 = 30;
pub const LOCK_TIMEOUT_MS: u64 = 5_000;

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
    #[error("contexto de acesso inválido")]
    ContextoInvalido,
    #[error("conexão excedeu o tempo limite")]
    ConexaoTimeout,
    #[error(transparent)]
    Sqlx(#[from] sqlx::Error),
    #[error(transparent)]
    Migracao(#[from] sqlx::migrate::MigrateError),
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

pub async fn conectar(url: &str) -> Result<PgPool, ErroBanco> {
    let opcoes = PgConnectOptions::from_str(url)?;
    Ok(tokio::time::timeout(
        Duration::from_secs(CONNECT_TIMEOUT_SECS),
        pool_options().connect_with(opcoes),
    )
    .await
    .map_err(|_| ErroBanco::ConexaoTimeout)??)
}

pub async fn migrar(pool: &PgPool) -> Result<(), ErroBanco> {
    sqlx::migrate!().run(pool).await?;
    Ok(())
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

pub async fn transacao_com_contexto<'a>(
    pool: &'a PgPool,
    pessoa: i64,
    plataforma: &str,
    empresas: &str,
    empresas_de_fazendas: &str,
    fazendas: &str,
    secret: &[u8],
) -> Result<Transaction<'a, Postgres>, ErroBanco> {
    validar_contexto(pessoa, plataforma, empresas, empresas_de_fazendas, fazendas)?;
    let mut tx = pool.begin().await?;
    sqlx::query("SELECT set_config('lock_timeout', $1, true)")
        .bind(format!("{LOCK_TIMEOUT_MS}ms"))
        .execute(&mut *tx)
        .await?;
    let txid: i64 = sqlx::query_scalar("SELECT txid_current()::bigint")
        .fetch_one(&mut *tx)
        .await?;
    let sig = assinatura(
        secret,
        txid,
        plataforma,
        empresas,
        empresas_de_fazendas,
        fazendas,
    );
    let sig_pessoa = assinatura_pessoa(secret, txid, pessoa);
    for (k, v) in [
        ("app.pessoa", pessoa.to_string()),
        ("app.plataforma", plataforma.to_owned()),
        ("app.empresas", empresas.to_owned()),
        ("app.empresas_de_fazendas", empresas_de_fazendas.to_owned()),
        ("app.fazendas", fazendas.to_owned()),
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

pub fn database_url() -> Result<String, ErroBanco> {
    std::env::var("DATABASE_URL").map_err(|_| ErroBanco::UrlAusente)
}

// Função pura: recebe os valores lidos do ambiente, para o teste cobrir cada caminho sem mexer em env global.
pub fn url_do_seed(
    ambiente: Option<&str>,
    dados: Option<&str>,
    url: Option<&str>,
) -> Result<String, ErroBanco> {
    if ambiente != Some("teste") || dados != Some("sinteticos") {
        return Err(ErroBanco::AmbienteSinteticoAusente);
    }
    let url = url.ok_or(ErroBanco::UrlAusente)?;
    let opcoes = PgConnectOptions::from_str(url).map_err(|_| ErroBanco::UrlNaoSintetica)?;
    let host = opcoes.get_host();
    let host_sem_colchete = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(host);
    let host_local = host_sem_colchete == "localhost"
        || host_sem_colchete
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback());
    let banco_sintetico = opcoes
        .get_database()
        .is_some_and(|db| db.starts_with("phati_teste") || db.starts_with("phati020_seed_"));
    if !host_local || !banco_sintetico {
        return Err(ErroBanco::UrlNaoSintetica);
    }
    Ok(url.to_owned())
}

// A trava roda antes de qualquer conexão: ambiente ou dados errados não conectam nem migram.
pub async fn executar_seed(
    ambiente: Option<&str>,
    dados: Option<&str>,
    url: Option<&str>,
) -> Result<(), ErroBanco> {
    let url = url_do_seed(ambiente, dados, url)?;
    let pool = conectar(&url).await?;
    migrar(&pool).await?;
    let mut tx = pool.begin().await?;
    for consulta in include_str!("../seed/sintetico.sql").split(';') {
        if !consulta.trim().is_empty() {
            sqlx::query(consulta).execute(&mut *tx).await?;
        }
    }
    tx.commit().await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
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
}
