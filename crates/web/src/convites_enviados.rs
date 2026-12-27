//! Convites enviados (spec 021 Fase 2, F4; Django `permissao.api` `convites-enviados`, `permissao/api.py:343-364`, e
//! `permissao/convite.py:240-281`). Rotas `GET /convites-enviados`, `DELETE /convites-enviados/{id}` e
//! `POST /convites-enviados/{id}/reenviar`. Só quem convidou mexe no convite, e só onde ainda convida: outro id, id que não
//! é número, inexistente ou sem essa autoridade dão 404 sem corpo. Convite já respondido dá 400 `convite_encerrado`.
//! Sessão, CSRF e `no-store` vêm das camadas gerais e da lista de identidade. O e-mail do reenvio sai depois do commit,
//! e falha de envio não desfaz o reenvio. Nada de CPF nem nome de pessoa no log.

use crate::EstadoWeb;
use crate::catalogo::sessao_pessoa;
use crate::envio;
use crate::responder_convite::{id_do_convite, resposta_de_erro};
use axum::{
    Json,
    extract::{OriginalUri, Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use banco::convite::{ConviteEnviado, Reenvio};
use serde_json::{Value, json};
use tower_sessions::Session;

pub async fn listar(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
) -> Response {
    let quem = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    match banco::convite::listar_enviados(&estado.pool, quem, &estado.segredo_rls).await {
        Ok(convites) => {
            let corpo: Vec<Value> = convites.iter().map(de_convite).collect();
            (StatusCode::OK, Json(corpo)).into_response()
        }
        Err(_) => {
            tracing::error!(
                evento = "listar_convites_enviados",
                motivo = "banco",
                quem = quem
            );
            crate::criar_empresa::erro(StatusCode::INTERNAL_SERVER_ERROR, "interno")
        }
    }
}

pub async fn cancelar(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(convite): Path<String>,
) -> Response {
    let quem = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    let Some(convite_id) = id_do_convite(&convite) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    match banco::convite::cancelar(&estado.pool, quem, convite_id, &estado.segredo_rls).await {
        Ok(()) => {
            tracing::info!(evento = "cancelar_convite_enviado");
            StatusCode::NO_CONTENT.into_response()
        }
        Err(erro_resposta) => resposta_de_erro(quem, erro_resposta),
    }
}

pub async fn reenviar(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(convite): Path<String>,
) -> Response {
    let quem = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    let Some(convite_id) = id_do_convite(&convite) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    match banco::convite::reenviar(&estado.pool, quem, convite_id, &estado.segredo_rls).await {
        Ok(reenvio) => {
            tracing::info!(evento = "reenviar_convite");
            enviar_depois_do_commit(&estado, &reenvio);
            StatusCode::NO_CONTENT.into_response()
        }
        Err(erro_resposta) => resposta_de_erro(quem, erro_resposta),
    }
}

// Forma da lista do Django (`SaidaConviteEnviado`, `permissao/api.py`), com as datas em UTC. Sem dado da pessoa.
fn de_convite(convite: &ConviteEnviado) -> Value {
    json!({
        "id": convite.id,
        "cargo_nome": convite.cargo_nome,
        "empresa_nome": convite.empresa_nome,
        "criado_em": convite.criado_em,
        "expira_em": convite.expira_em,
        "vencido": convite.vencido,
    })
}

// E-mail de convite com a validade nova, depois do commit. Sem destinatário ou sem SMTP, só vai para o log.
fn enviar_depois_do_commit(estado: &EstadoWeb, reenvio: &Reenvio) {
    let url_base = estado.origem_publica.trim_end_matches('/');
    let mensagem = envio::mensagem_convite(
        &reenvio.destino_nome,
        &reenvio.empresa_nome,
        &reenvio.cargo_nome,
        url_base,
        &reenvio.validade,
    );
    envio::enviar_depois_do_commit(
        estado.envio.as_ref(),
        reenvio.destino_email.as_deref(),
        "convite",
        mensagem,
        reenvio.pessoa_id,
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    // A forma da lista: só os campos do contrato, sem pessoa convidada.
    #[test]
    fn forma_da_lista_so_tem_os_campos_do_contrato() {
        let convite = ConviteEnviado {
            id: 9,
            cargo_nome: "Cargo".to_owned(),
            empresa_nome: "Empresa".to_owned(),
            criado_em: "2999-01-01T00:00:00Z".to_owned(),
            expira_em: "2999-01-08T00:00:00Z".to_owned(),
            vencido: false,
        };
        let valor = de_convite(&convite);
        let mut chaves: Vec<&str> = valor
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        chaves.sort_unstable();
        assert_eq!(
            chaves,
            vec![
                "cargo_nome",
                "criado_em",
                "empresa_nome",
                "expira_em",
                "id",
                "vencido"
            ]
        );
        assert_eq!(valor["vencido"], json!(false));
    }
}
