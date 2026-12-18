use banco::{ChaveCpf, conectar, database_url};
use sqlx::PgPool;
use web::{INTERVALO_LIMPEZA_SESSOES, agendar_limpeza_sessoes, roteador};

fn origem_publica() -> String {
    std::env::var("PHATI_ORIGEM_PUBLICA").unwrap_or_else(|_| "http://127.0.0.1:3000".to_owned())
}

// Bind configurável (R9): dev/teste mantêm 127.0.0.1 (só a própria máquina); a homologação atrás do nginx
// usa 0.0.0.0 dentro do contêiner, para o blue-green (app_azul/app_verde) ser alcançado pela rede do compose.
fn endereco_bind() -> String {
    std::env::var("PHATI_BIND").unwrap_or_else(|_| "127.0.0.1".to_owned())
}

// Porta configurável para o teste subir o binário em porta livre; produção mantém 3000.
fn endereco_servidor() -> String {
    endereco_de(
        &endereco_bind(),
        std::env::var("PHATI_PORTA").ok().as_deref(),
    )
}

fn endereco_de(bind: &str, porta: Option<&str>) -> String {
    match porta {
        Some(porta) => format!("{bind}:{porta}"),
        None => format!("{bind}:3000"),
    }
}

fn confiar_proxy() -> bool {
    confiar_proxy_de(std::env::var("PHATI_CONFIAR_PROXY").ok().as_deref())
}

fn confiar_proxy_de(valor: Option<&str>) -> bool {
    matches!(valor, Some("1") | Some("true"))
}

pub fn app(pool: PgPool, chave_cpf: ChaveCpf) -> axum::Router {
    roteador(pool, chave_cpf, origem_publica(), confiar_proxy())
}
// Serve num listener já aberto: o teste sobe na porta 0 pelo mesmo caminho de produção.
pub async fn servir(
    listener: tokio::net::TcpListener,
    pool: PgPool,
    chave_cpf: ChaveCpf,
) -> std::io::Result<()> {
    struct AbortarAoFim(tokio::task::JoinHandle<()>);
    impl Drop for AbortarAoFim {
        fn drop(&mut self) {
            self.0.abort();
        }
    }
    let _limpeza = AbortarAoFim(agendar_limpeza_sessoes(
        pool.clone(),
        INTERVALO_LIMPEZA_SESSOES,
    ));
    axum::serve(listener, app(pool, chave_cpf)).await
}

// Bind e servidor no mesmo caminho do main, com a porta efetiva devolvida para o teste.
async fn iniciar(
    endereco: &str,
    pool: PgPool,
    chave_cpf: ChaveCpf,
) -> std::io::Result<(u16, tokio::task::JoinHandle<std::io::Result<()>>)> {
    let listener = tokio::net::TcpListener::bind(endereco).await?;
    let porta = listener.local_addr()?.port();
    let servidor = tokio::spawn(servir(listener, pool, chave_cpf));
    Ok((porta, servidor))
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    web::log_global::instalar_log_global()?;
    let chave_cpf = ChaveCpf::do_ambiente()?;
    let url = database_url()?;
    // Sem preenchimento aqui: o papel app não escreve em app.pessoa (RLS). Os CPFs legados são
    // protegidos por `banco migrar`, com as variáveis de dono PHATI_BANCO_DONO_*, antes de subir o processo.
    let pool = conectar(&url).await?;
    let (_, servidor) = iniciar(&endereco_servidor(), pool, chave_cpf).await?;
    servidor.await??;
    Ok(())
}
#[cfg(test)]
#[path = "../tests/common/mod.rs"]
mod common;

#[cfg(test)]
mod tests {
    use super::{app, common, confiar_proxy_de, endereco_bind, endereco_de, iniciar, servir};
    use axum::http::{Request, StatusCode};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tower::ServiceExt;

    async fn requisitar(porta: u16, caminho: &str) -> String {
        let mut conexao = tokio::net::TcpStream::connect(("127.0.0.1", porta))
            .await
            .unwrap();
        conexao
            .write_all(
                format!("GET {caminho} HTTP/1.1\r\nHost: teste\r\nConnection: close\r\n\r\n")
                    .as_bytes(),
            )
            .await
            .unwrap();
        let mut resposta = Vec::new();
        conexao.read_to_end(&mut resposta).await.unwrap();
        String::from_utf8_lossy(&resposta).into_owned()
    }

    #[tokio::test]
    async fn servidor_real_responde_saude_pelo_listener_com_pool_encaminhado() {
        let (pool, base, nome) = common::banco_isolado().await;
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let porta = listener.local_addr().unwrap().port();
        let servidor = tokio::spawn(servir(listener, pool.clone(), common::chave_teste()));
        let saude = requisitar(porta, "/saude").await;
        assert!(saude.starts_with("HTTP/1.1 200"), "{saude}");
        assert!(saude.ends_with("ok"), "{saude}");
        servidor.abort();
        let _ = servidor.await;
        common::limpar(&base, &nome).await;
        pool.close().await;
    }

    #[tokio::test]
    async fn iniciar_liga_e_responde_saude_em_porta_zero() {
        let (pool, base, nome) = common::banco_isolado().await;
        let (porta, servidor) = iniciar("127.0.0.1:0", pool.clone(), common::chave_teste())
            .await
            .unwrap();
        let saude = requisitar(porta, "/saude").await;
        assert!(saude.starts_with("HTTP/1.1 200"), "{saude}");
        assert!(saude.ends_with("ok"), "{saude}");
        servidor.abort();
        let _ = servidor.await;
        common::limpar(&base, &nome).await;
        pool.close().await;
    }

    #[tokio::test]
    async fn iniciar_falha_em_porta_ocupada_e_endereco_invalido() {
        let (pool, base, nome) = common::banco_isolado().await;
        let ocupado = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let endereco = ocupado.local_addr().unwrap().to_string();
        assert!(
            iniciar(&endereco, pool.clone(), common::chave_teste())
                .await
                .is_err()
        );
        assert!(
            iniciar("127.0.0.1:99999", pool.clone(), common::chave_teste())
                .await
                .is_err()
        );
        drop(ocupado);
        common::limpar(&base, &nome).await;
        pool.close().await;
    }

    #[tokio::test]
    async fn roteador_responde_saude_ok() {
        let (pool, base, nome) = common::banco_isolado().await;
        let resposta = app(pool.clone(), common::chave_teste())
            .oneshot(
                Request::builder()
                    .uri("/saude")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resposta.status(), StatusCode::OK);
        common::limpar(&base, &nome).await;
        pool.close().await;
    }

    #[test]
    fn proxy_so_e_confiavel_com_valor_explicito() {
        assert!(!confiar_proxy_de(None));
        assert!(!confiar_proxy_de(Some("false")));
        assert!(confiar_proxy_de(Some("true")));
        assert!(confiar_proxy_de(Some("1")));
    }

    #[test]
    fn endereco_usa_porta_do_ambiente_e_mantem_3000_por_padrao() {
        assert_eq!(endereco_de("127.0.0.1", None), "127.0.0.1:3000");
        assert_eq!(endereco_de("127.0.0.1", Some("45001")), "127.0.0.1:45001");
        // Homologação atrás do nginx: bind 0.0.0.0 no contêiner, sem publicar porta no host.
        assert_eq!(endereco_de("0.0.0.0", None), "0.0.0.0:3000");
        assert_eq!(endereco_de("0.0.0.0", Some("3000")), "0.0.0.0:3000");
    }

    // O teste mexe em `PHATI_BIND` (process-wide): serializa com o mutex e restaura o valor ao final.
    static BIND_AMBIENTE: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn endereco_bind_usa_127_0_0_1_quando_ausente_e_le_0_0_0_0() {
        let _guarda = BIND_AMBIENTE.lock().unwrap_or_else(|e| e.into_inner());
        let anterior = std::env::var_os("PHATI_BIND");
        // Sem a variável: só a própria máquina (padrão seguro de dev/teste).
        unsafe { std::env::remove_var("PHATI_BIND") };
        assert_eq!(endereco_bind(), "127.0.0.1");
        // Homologação atrás do nginx: 0.0.0.0 dentro do contêiner (o nome do serviço no compose alcança).
        unsafe { std::env::set_var("PHATI_BIND", "0.0.0.0") };
        assert_eq!(endereco_bind(), "0.0.0.0");
        match anterior {
            Some(v) => unsafe { std::env::set_var("PHATI_BIND", v) },
            None => unsafe { std::env::remove_var("PHATI_BIND") },
        }
    }
}
