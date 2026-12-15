use axum::{Router, routing::get};

// Só /saude por enquanto: /fazendas saiu porque autenticava pela mera presença de x-pessoa-id.
// Volta com autenticação real (assinatura e contexto, como no crate banco) em tarefa própria.
pub fn app() -> Router {
    Router::new().route("/saude", get(|| async { "ok" }))
}
// Serve num listener já aberto: o teste sobe na porta 0 pelo mesmo caminho de produção.
pub async fn servir(listener: tokio::net::TcpListener) -> std::io::Result<()> {
    axum::serve(listener, app()).await
}

// Bind e servidor no mesmo caminho do main, com a porta efetiva devolvida para o teste.
async fn iniciar(
    endereco: &str,
) -> std::io::Result<(u16, tokio::task::JoinHandle<std::io::Result<()>>)> {
    let listener = tokio::net::TcpListener::bind(endereco).await?;
    let porta = listener.local_addr()?.port();
    let servidor = tokio::spawn(servir(listener));
    Ok((porta, servidor))
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let (_, servidor) = iniciar("127.0.0.1:3000").await?;
    servidor.await??;
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::Body,
        http::{Request, StatusCode},
    };
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tower::ServiceExt;

    // HTTP/1.1 escrito à mão, sem cliente novo: a resposta inteira até o fechamento da conexão.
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
    async fn servidor_real_responde_saude_e_nega_rota_removida() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let porta = listener.local_addr().unwrap().port();
        let servidor = tokio::spawn(servir(listener));
        let saude = requisitar(porta, "/saude").await;
        assert!(saude.starts_with("HTTP/1.1 200"), "{saude}");
        assert!(saude.ends_with("ok"), "{saude}");
        let fazendas = requisitar(porta, "/fazendas").await;
        assert!(fazendas.starts_with("HTTP/1.1 404"), "{fazendas}");
        servidor.abort();
    }
    #[tokio::test]
    async fn iniciar_liga_e_responde_saude_em_porta_zero() {
        let (porta, servidor) = iniciar("127.0.0.1:0").await.unwrap();
        let saude = requisitar(porta, "/saude").await;
        assert!(saude.starts_with("HTTP/1.1 200"), "{saude}");
        assert!(saude.ends_with("ok"), "{saude}");
        servidor.abort();
    }
    #[tokio::test]
    async fn saude_responde_ok() {
        let r = app()
            .oneshot(
                Request::builder()
                    .uri("/saude")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::OK);
    }

    // Caso negativo: /fazendas não existe mais, então nem com x-pessoa-id válido há acesso.
    #[tokio::test]
    async fn fazendas_nao_expostas_com_ou_sem_identidade() {
        for cabecalho in [None, Some(""), Some("30"), Some("abc")] {
            let mut req = Request::builder().uri("/fazendas");
            if let Some(valor) = cabecalho {
                req = req.header("x-pessoa-id", valor);
            }
            let r = app()
                .oneshot(req.body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(r.status(), StatusCode::NOT_FOUND, "cabeçalho {cabecalho:?}");
        }
    }
}
