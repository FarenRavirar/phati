use banco::{conectar, database_url};
use sqlx::PgPool;
use web::roteador;

fn origem_publica() -> String {
    std::env::var("PHATI_ORIGEM_PUBLICA").unwrap_or_else(|_| "http://127.0.0.1:3000".to_owned())
}

fn confiar_proxy() -> bool {
    confiar_proxy_de(std::env::var("PHATI_CONFIAR_PROXY").ok().as_deref())
}

fn confiar_proxy_de(valor: Option<&str>) -> bool {
    matches!(valor, Some("1") | Some("true"))
}

pub fn app(pool: PgPool) -> axum::Router {
    roteador(pool, origem_publica(), confiar_proxy())
}
// Serve num listener já aberto: o teste sobe na porta 0 pelo mesmo caminho de produção.
pub async fn servir(listener: tokio::net::TcpListener, pool: PgPool) -> std::io::Result<()> {
    axum::serve(listener, app(pool)).await
}

// Bind e servidor no mesmo caminho do main, com a porta efetiva devolvida para o teste.
async fn iniciar(
    endereco: &str,
    pool: PgPool,
) -> std::io::Result<(u16, tokio::task::JoinHandle<std::io::Result<()>>)> {
    let listener = tokio::net::TcpListener::bind(endereco).await?;
    let porta = listener.local_addr()?.port();
    let servidor = tokio::spawn(servir(listener, pool));
    Ok((porta, servidor))
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let url = database_url()?;
    let pool = conectar(&url).await?;
    let (_, servidor) = iniciar("127.0.0.1:3000", pool).await?;
    servidor.await??;
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::confiar_proxy_de;

    #[test]
    fn proxy_so_e_confiavel_com_valor_explicito() {
        assert!(!confiar_proxy_de(None));
        assert!(!confiar_proxy_de(Some("false")));
        assert!(confiar_proxy_de(Some("true")));
        assert!(confiar_proxy_de(Some("1")));
    }
}
