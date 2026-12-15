use axum::{Router, routing::get};

// Só /saude por enquanto: /fazendas saiu porque autenticava pela mera presença de x-pessoa-id.
// Volta com autenticação real (assinatura e contexto, como no crate banco) em tarefa própria.
pub fn app() -> Router {
    Router::new().route("/saude", get(|| async { "ok" }))
}
#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:3000").await?;
    axum::serve(listener, app()).await?;
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        body::Body,
        http::{Request, StatusCode},
    };
    use tower::ServiceExt;
    #[tokio::test]
    async fn saude_responde_ok() {
        let r = app()
            .oneshot(Request::builder().uri("/saude").body(Body::empty()).unwrap())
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
