//! Convites recebidos (spec 021 Fase 2, F3; Django `permissao.api` `convites`, `convites/{id}/aceitar` e `recusar`, e o
//! Início em `servidor/projeto/inicio.py:207-241`). Rotas `GET /convites`, `POST /convites/{id}/aceitar` e `.../recusar`.
//! Só a própria pessoa lê e responde: convite de outra e inexistente dão 404 sem corpo. Erros de regra têm o código do
//! Django (`convite_encerrado`, `convite_vencido`, `convite_sem_autoridade`, `categoria_arquivada`). Sessão, CSRF e
//! `no-store` vêm das camadas gerais e da lista de identidade. Nada de CPF nem nome de pessoa no log.

use crate::EstadoWeb;
use crate::catalogo::sessao_pessoa;
use crate::criar_empresa::erro;
use axum::{
    Json,
    extract::{OriginalUri, Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use banco::convite::{ConviteRecebido, ErroResposta};
use serde_json::{Value, json};
use tower_sessions::Session;

pub async fn listar(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
) -> Response {
    let pessoa = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    match banco::convite::listar_recebidos(&estado.pool, pessoa, &estado.segredo_rls).await {
        Ok(convites) => {
            let corpo: Vec<Value> = convites.iter().map(de_convite).collect();
            (StatusCode::OK, Json(corpo)).into_response()
        }
        Err(_) => {
            tracing::error!(evento = "listar_convites", motivo = "banco", quem = pessoa);
            erro(StatusCode::INTERNAL_SERVER_ERROR, "interno")
        }
    }
}

pub async fn aceitar(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(convite): Path<String>,
) -> Response {
    let pessoa = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    let Some(convite_id) = id_do_convite(&convite) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    match banco::convite::aceitar(&estado.pool, pessoa, convite_id, &estado.segredo_rls).await {
        Ok(resultado) => {
            tracing::info!(evento = "aceitar_convite", criada = resultado.criada);
            StatusCode::NO_CONTENT.into_response()
        }
        Err(erro_resposta) => resposta_de_erro(pessoa, erro_resposta),
    }
}

pub async fn recusar(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(convite): Path<String>,
) -> Response {
    let pessoa = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    let Some(convite_id) = id_do_convite(&convite) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    match banco::convite::recusar(&estado.pool, pessoa, convite_id, &estado.segredo_rls).await {
        Ok(()) => {
            tracing::info!(evento = "recusar_convite");
            StatusCode::NO_CONTENT.into_response()
        }
        Err(erro_resposta) => resposta_de_erro(pessoa, erro_resposta),
    }
}

// Id que não é inteiro de 64 bits não existe como convite: mesma resposta 404 do convite inexistente.
pub(crate) fn id_do_convite(texto: &str) -> Option<i64> {
    texto.parse::<i64>().ok()
}

// Forma da lista do Django (`SaidaConviteRecebido`, `permissao/api.py:142-149`), com as datas em UTC.
fn de_convite(convite: &ConviteRecebido) -> Value {
    json!({
        "id": convite.id,
        "empresa_nome": convite.empresa_nome,
        "cargo_nome": convite.cargo_nome,
        "convidado_por_nome": convite.convidado_por_nome,
        "inicio": convite.inicio,
        "fim": convite.fim,
        "expira_em": convite.expira_em,
    })
}

pub(crate) fn resposta_de_erro(pessoa: i64, erro_resposta: ErroResposta) -> Response {
    match erro_resposta {
        // Convite de outra pessoa e inexistente: a mesma resposta vazia, sem dizer qual dos dois.
        ErroResposta::NaoEncontrado => StatusCode::NOT_FOUND.into_response(),
        ErroResposta::Encerrado => erro(StatusCode::BAD_REQUEST, "convite_encerrado"),
        ErroResposta::Vencido => erro(StatusCode::BAD_REQUEST, "convite_vencido"),
        ErroResposta::SemAutoridade => erro(StatusCode::BAD_REQUEST, "convite_sem_autoridade"),
        ErroResposta::CategoriaArquivada => erro(StatusCode::BAD_REQUEST, "categoria_arquivada"),
        ErroResposta::CategoriaIncompativel => {
            erro(StatusCode::BAD_REQUEST, "categoria_incompativel")
        }
        ErroResposta::ReenvioEsgotado => erro(StatusCode::BAD_REQUEST, "reenvio_esgotado"),
        ErroResposta::ReenvioCedo => erro(StatusCode::BAD_REQUEST, "reenvio_cedo"),
        ErroResposta::Banco(_) => {
            // Só o tipo: o erro do banco pode citar SQL ou dado.
            tracing::error!(
                evento = "responder_convite",
                motivo = "banco",
                quem = pessoa
            );
            erro(StatusCode::INTERNAL_SERVER_ERROR, "interno")
        }
    }
}
