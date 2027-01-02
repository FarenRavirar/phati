//! Página de destino do link de redefinição (spec 020 T6.1; Django `paginas.redefinir_senha` e
//! `identidade/api.py:confirmar_redefinicao`). GET entrega a casca (ou o token CSRF por JSON). POST confirma com o
//! segredo do link e a senha nova: 204 quando grava, 400 com `{"erro": codigo}` quando recusa. O segredo vem no corpo
//! do POST, nunca na URL; a casca lê o fragmento `#segredo=` e o envia.

use crate::EstadoWeb;
use crate::envio;
use crate::esqueci::pagina_com_token;
use crate::redefinicao::{self, ErroConfirmacao};
use axum::{
    Form,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use serde_json::json;
use tower_sessions::Session;

#[derive(Debug, Deserialize)]
pub struct EntradaConfirmar {
    pub segredo: String,
    pub senha_nova: String,
}

pub async fn get_redefinir(
    State(estado): State<EstadoWeb>,
    session: Session,
    headers: HeaderMap,
) -> Response {
    pagina_com_token(&estado, &session, &headers, "/redefinir-senha/index.html").await
}

pub async fn post_confirmar(
    State(estado): State<EstadoWeb>,
    Form(entrada): Form<EntradaConfirmar>,
) -> Response {
    match redefinicao::confirmar(&estado, &entrada.segredo, &entrada.senha_nova).await {
        Ok(pessoa_id) => {
            // O aviso de troca sai depois do commit, em segundo plano (Django `enviar_aviso_de_troca`).
            tokio::spawn(avisar_troca(estado.clone(), pessoa_id));
            StatusCode::NO_CONTENT.into_response()
        }
        Err(ErroConfirmacao::LinkInvalido) => {
            responder_erro(StatusCode::BAD_REQUEST, "link_invalido")
        }
        Err(ErroConfirmacao::Senha(codigo)) => responder_erro(StatusCode::BAD_REQUEST, codigo),
        Err(ErroConfirmacao::Interno(motivo)) => {
            tracing::error!(evento = "redefinicao_confirmar", motivo = motivo.as_str());
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                axum::Json(json!({ "erro": "interno" })),
            )
                .into_response()
        }
    }
}

/// Nome e e-mail da pessoa para o aviso de troca (a coluna de nome pode estar vazia).
type Contato = (Option<String>, Option<String>);

fn responder_erro(status: StatusCode, codigo: &str) -> Response {
    (status, axum::Json(json!({ "erro": codigo }))).into_response()
}

/// Aviso de troca de senha (Django `enviar_aviso_de_troca`). Chamado depois do commit, em segundo plano; a troca voluntária
/// (`trocar_senha.rs`) usa esta mesma função.
pub(crate) async fn avisar_troca(estado: EstadoWeb, pessoa_id: i64) {
    let Some(config) = estado.envio.clone() else {
        // Sem canal, o aviso não sai; a troca já foi gravada, então é só o log.
        tracing::warn!(
            evento = "email_falhou",
            modelo = "aviso_de_troca",
            motivo = "envio_nao_configurado"
        );
        return;
    };
    let contato: Result<Option<Contato>, sqlx::Error> =
        sqlx::query_as("SELECT nome, email FROM app.pessoa WHERE id = $1")
            .bind(pessoa_id)
            .fetch_optional(&estado.pool)
            .await;
    let Ok(Some((nome, Some(email)))) = contato else {
        tracing::warn!(
            evento = "email_falhou",
            modelo = "aviso_de_troca",
            motivo = "sem_contato",
            pessoa = pessoa_id
        );
        return;
    };
    let mensagem = envio::mensagem_aviso_de_troca(&nome.unwrap_or_default());
    if let Err(erro) = envio::enviar(&config, &email, &mensagem).await {
        tracing::warn!(
            evento = "email_falhou",
            modelo = "aviso_de_troca",
            motivo = erro.nome(),
            pessoa = pessoa_id
        );
    }
}
