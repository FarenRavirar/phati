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

fn percent_decodificar(texto: &str) -> String {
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
        if bytes[i] == b'+' {
            saida.push(b' ');
        } else {
            saida.push(bytes[i]);
        }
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
        percent_decodificar(chave) == "hostaddr"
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

// Função pura: recebe os valores lidos do ambiente, para o teste cobrir cada caminho sem mexer em env global.
pub fn url_do_seed(
    ambiente: Option<&str>,
    dados: Option<&str>,
    url: Option<&str>,
) -> Result<String, ErroBanco> {
    let (url, _) = opcoes_do_seed(ambiente, dados, url)?;
    Ok(url.to_owned())
}

// A trava roda antes de qualquer conexão: ambiente ou dados errados não conectam nem migram.
pub async fn executar_seed(
    ambiente: Option<&str>,
    dados: Option<&str>,
    url: Option<&str>,
) -> Result<(), ErroBanco> {
    let (_, opcoes) = opcoes_do_seed(ambiente, dados, url)?;
    let pool = conectar_com_opcoes(opcoes).await?;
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

    #[test]
    fn database_url_ausente_vira_erro_url_ausente() {
        assert!(matches!(database_url_de(None), Err(ErroBanco::UrlAusente)));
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
}
