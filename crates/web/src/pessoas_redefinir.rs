//! Redefinição de senha iniciada por quem administra (spec 021 T3.2; Django `pessoas_redefinir_senha`,
//! `servidor/projeto/pessoas_paginas.py:685` e a rota `api.py:270`). Rota `POST /empresa/{empresa_id}/pessoas/{pessoa_id}/redefinir-senha`.
//! A autoridade é do banco (`app.pode_redefinir_senha`, 0018). Negado, alvo sem vínculo, alvo inexistente e id hostil
//! saem com 404 igual ao de rota inexistente. Aceito: 204 sem corpo e sem o segredo; o e-mail sai em segundo plano,
//! como no esqueci, e a resposta não espera o SMTP. Quem administra nunca escolhe a senha.

use crate::catalogo::sessao_pessoa;
use crate::criar_empresa::erro;
use crate::{EstadoWeb, id_url_valido, redefinicao};
use axum::{
    extract::{OriginalUri, Path, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use tower_sessions::Session;

pub async fn redefinir_senha(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path((empresa, pessoa)): Path<(String, String)>,
) -> Response {
    let solicitante = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    let (Some(empresa_id), Some(pessoa_id)) = (id_url_valido(&empresa), id_url_valido(&pessoa))
    else {
        return negado();
    };
    let pode = match banco::redefinicao::pode_redefinir_senha(
        &estado.pool,
        solicitante,
        empresa_id,
        pessoa_id,
        &estado.segredo_rls,
    )
    .await
    {
        Ok(pode) => pode,
        Err(_) => {
            tracing::error!(
                evento = "redefinir_senha",
                motivo = "banco",
                quem = solicitante
            );
            return erro(StatusCode::INTERNAL_SERVER_ERROR, "interno");
        }
    };
    if !pode {
        return negado();
    }
    let Some(config) = estado.envio.clone() else {
        tracing::warn!(
            evento = "redefinir_senha",
            motivo = "envio_nao_configurado",
            quem = solicitante
        );
        return erro(StatusCode::SERVICE_UNAVAILABLE, "indisponivel");
    };
    tokio::spawn(async move {
        if redefinicao::pedir_e_enviar(&estado, &config, pessoa_id, Some(solicitante))
            .await
            .is_err()
        {
            tracing::warn!(
                evento = "redefinir_senha",
                motivo = "pedido_falhou",
                pessoa = pessoa_id
            );
        }
    });
    (
        StatusCode::NO_CONTENT,
        [(header::CACHE_CONTROL, "no-store")],
    )
        .into_response()
}

/// Mesma resposta da rota inexistente: sem corpo e sem dizer se a pessoa ou a empresa existem.
fn negado() -> Response {
    StatusCode::NOT_FOUND.into_response()
}
