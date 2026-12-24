//! Esqueci a senha (spec 020 T6.1, paridade P1 com `servidor/projeto/paginas_acesso.py:esqueci_senha`).
//!
//! GET entrega a casca do SvelteKit com o token CSRF por JSON (mesmo molde do `/entrar`). POST recebe o CPF e
//! responde igual para qualquer CPF: existente, inexistente ou com formato ruim, e sem diferença de tempo, porque o
//! trabalho (busca, pedido e envio) sai depois da resposta, como `pedir_redefinicao_anonimo` do Django. Sem canal de
//! e-mail configurado (`PHATI_EMAIL_*`), o POST responde 503 `indisponivel`.

use crate::envio::{self, ConfigEmail};
use crate::{EstadoWeb, casca_do_build, pede_json, redefinicao};
use axum::{
    Form,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use axum_tower_sessions_csrf::get_or_create_token;
use serde::Deserialize;
use serde_json::json;
use tower_sessions::Session;

/// Teto do CPF digitado: o formato completo tem 11 dígitos, com máscara 14 caracteres. Acima disso nem chega à
/// checagem, como no `/entrar` (`LIMITE_CORPO` e o teto por campo).
const LIMITE_CPF: usize = 32;

#[derive(Debug, Deserialize)]
pub struct EntradaEsqueci {
    pub cpf: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErroEnvio {
    /// Sem `PHATI_EMAIL_*` completo: o canal de e-mail está desligado.
    NaoConfigurado,
}

/// Resposta do pedido: sucesso e canal desligado saem com corpo fixo, sem o CPF e sem o motivo interno.
pub fn responder(envio: Result<(), ErroEnvio>) -> Response {
    match envio {
        Ok(()) => (StatusCode::OK, axum::Json(json!({ "recebido": true }))).into_response(),
        Err(_) => (
            StatusCode::SERVICE_UNAVAILABLE,
            axum::Json(json!({ "erro": "indisponivel" })),
        )
            .into_response(),
    }
}

/// Token CSRF por JSON ou a casca do build em `caminho_casca`: o mesmo molde do `/entrar` e do `/redefinir-senha`.
pub(crate) async fn pagina_com_token(
    estado: &EstadoWeb,
    session: &Session,
    headers: &HeaderMap,
    caminho_casca: &str,
) -> Response {
    let token = match get_or_create_token(session).await {
        Ok(token) => token,
        Err(_) => return StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    };
    if pede_json(headers) {
        return (
            StatusCode::OK,
            axum::Json(crate::contrato::TokenCsrf { csrf_token: token }),
        )
            .into_response();
    }
    casca_do_build(estado, caminho_casca).await
}

pub async fn get_esqueci(
    State(estado): State<EstadoWeb>,
    session: Session,
    headers: HeaderMap,
) -> Response {
    pagina_com_token(&estado, &session, &headers, "/esqueci-senha/index.html").await
}

pub async fn post_esqueci(
    State(estado): State<EstadoWeb>,
    Form(entrada): Form<EntradaEsqueci>,
) -> Response {
    if entrada.cpf.len() > LIMITE_CPF {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let Some(config) = estado.envio.clone() else {
        // Só o evento: o CPF nunca vai ao log.
        tracing::warn!(evento = "esqueci_senha", motivo = "envio_nao_configurado");
        return responder(Err(ErroEnvio::NaoConfigurado));
    };
    // A resposta sai antes do trabalho (busca, pedido e envio): o tempo não revela se o CPF existe.
    tokio::spawn(pedir_em_segundo_plano(estado, config, entrada.cpf));
    responder(Ok(()))
}

async fn pedir_em_segundo_plano(estado: EstadoWeb, config: ConfigEmail, cpf: String) {
    let Some(cpf) = dominio::cpf_normalizado(&cpf) else {
        return;
    };
    let pessoa = match redefinicao::pessoa_do_cpf(&estado.pool, &estado.chave_cpf, &cpf).await {
        Ok(Some(pessoa)) => pessoa,
        Ok(None) => return,
        Err(_) => {
            tracing::warn!(evento = "esqueci_senha", motivo = "consulta_falhou");
            return;
        }
    };
    let (pessoa_id, nome, email) = pessoa;
    let segredo = match redefinicao::registrar_pedido(&estado, pessoa_id).await {
        Ok(Some(segredo)) => segredo,
        Ok(None) => return,
        Err(_) => {
            tracing::warn!(
                evento = "esqueci_senha",
                motivo = "pedido_falhou",
                pessoa = pessoa_id
            );
            return;
        }
    };
    let Some(email) = email else {
        tracing::warn!(
            evento = "esqueci_senha",
            motivo = "sem_email",
            pessoa = pessoa_id
        );
        return;
    };
    let link = format!(
        "{}/redefinir-senha#segredo={segredo}",
        estado.origem_publica.trim_end_matches('/')
    );
    let mensagem = envio::mensagem_redefinicao(&nome, &link);
    if let Err(erro) = envio::enviar(&config, &email, &mensagem).await {
        // Falha só no log, com o tipo do erro: o link e o endereço não saem.
        tracing::warn!(
            evento = "email_falhou",
            modelo = "redefinicao",
            motivo = erro.nome(),
            pessoa = pessoa_id
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;

    async fn corpo_de(resposta: Response) -> (StatusCode, String) {
        let status = resposta.status();
        let bytes = to_bytes(resposta.into_body(), 4096).await.unwrap();
        (status, String::from_utf8(bytes.to_vec()).unwrap())
    }

    #[tokio::test]
    async fn envio_feito_responde_recebido_sem_dizer_se_o_cpf_existe() {
        let (status, corpo) = corpo_de(responder(Ok(()))).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(corpo, r#"{"recebido":true}"#);
    }

    #[tokio::test]
    async fn canal_desligado_responde_indisponivel_sem_motivo_interno() {
        let (status, corpo) = corpo_de(responder(Err(ErroEnvio::NaoConfigurado))).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(corpo, r#"{"erro":"indisponivel"}"#);
        assert!(!corpo.contains("NaoConfigurado") && !corpo.contains("SMTP"));
    }
}
