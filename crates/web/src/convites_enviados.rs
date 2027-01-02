//! Convites enviados (spec 021 Fase 2, F4; Django `permissao.api` `convites-enviados`, `permissao/api.py:343-364`, e
//! `permissao/convite.py:240-281`). Rotas `GET /convites-enviados`, `DELETE /convites-enviados/{id}` e
//! `POST /convites-enviados/{id}/reenviar`. Só quem convidou mexe no convite, e só onde ainda convida: outro id, id que não
//! é número, inexistente ou sem essa autoridade dão 404 sem corpo. Convite já respondido dá 400 `convite_encerrado`.
//! Sessão, CSRF e `no-store` vêm das camadas gerais e da lista de identidade. O e-mail do reenvio sai depois do commit,
//! e falha de envio não desfaz o reenvio. Nada de CPF nem nome de pessoa no log.
//!
//! Contrato de `GET /convites-enviados` (fatia 1 da Fase 4, paridade com o Django): objeto JSON
//! `{"itens", "pagina", "limite", "total"}`, com 25 convites por página (`?pagina=`, inválida vira 1, acima da última
//! vale a última; `ITENS_POR_PAGINA` do Django). Cada item é um objeto com `id`,
//! `cargo_nome`, `empresa_nome`, `criado_em` e `expira_em` (UTC, RFC 3339), `vencido`, mais `empresa_id` (número, a
//! empresa do convite) e `onde` (texto): "Empresa inteira" sem fazenda, "<Fazenda>" com fazenda, ou
//! "<Fazenda> › <Sub-área>" com sub-área (`_onde` do Django, `servidor/projeto/pessoas_paginas.py:115-119`). Lista de
//! todas as empresas em que quem chama ainda convida, como a API do Django (`permissao/api.py:343-350`, sem filtro de
//! empresa). Sem sessão, a rota responde o redirecionamento de login de todas as rotas protegidas.

use crate::EstadoWeb;
use crate::catalogo::sessao_pessoa;
use crate::envio;
use crate::responder_convite::{id_do_convite, resposta_de_erro};
use axum::{
    Json,
    extract::{OriginalUri, Path, Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use banco::busca::pagina_da_busca;
use banco::convite::{ConviteEnviado, Reenvio};
use serde::Deserialize;
use serde_json::{Value, json};
use tower_sessions::Session;

#[derive(Debug, Deserialize, Default)]
pub struct Parametros {
    pub pagina: Option<String>,
}

pub async fn listar(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Query(parametros): Query<Parametros>,
) -> Response {
    let quem = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    let pagina = pagina_da_busca(parametros.pagina.as_deref());
    match banco::convite::listar_enviados_pagina(&estado.pool, quem, pagina, &estado.segredo_rls)
        .await
    {
        Ok(pagina) => {
            let itens: Vec<Value> = pagina.itens.iter().map(de_convite).collect();
            let corpo = json!({
                "itens": itens,
                "pagina": pagina.pagina,
                "limite": pagina.limite,
                "total": pagina.total,
            });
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

// Forma da lista do Django (`SaidaConviteEnviado`, `permissao/api.py`), com as datas em UTC, `empresa_id` e `onde`.
// Sem dado da pessoa.
fn de_convite(convite: &ConviteEnviado) -> Value {
    json!({
        "id": convite.id,
        "cargo_nome": convite.cargo_nome,
        "empresa_nome": convite.empresa_nome,
        "criado_em": convite.criado_em,
        "expira_em": convite.expira_em,
        "vencido": convite.vencido,
        "empresa_id": convite.empresa_id,
        "onde": convite.onde,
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
            empresa_id: 3,
            onde: "Fazenda A › Sub-área Norte".to_owned(),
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
                "empresa_id",
                "empresa_nome",
                "expira_em",
                "id",
                "onde",
                "vencido"
            ]
        );
        assert_eq!(valor["vencido"], json!(false));
        assert_eq!(valor["empresa_id"], json!(3));
        assert_eq!(valor["onde"], json!("Fazenda A › Sub-área Norte"));
    }

    // Negativo: o `onde` e o `empresa_id` do banco saem como vieram, sem trocar por rótulo fixo.
    #[test]
    fn onde_vazio_do_banco_nao_vira_rotulo_inventado() {
        let convite = ConviteEnviado {
            id: 1,
            cargo_nome: "Cargo".to_owned(),
            empresa_nome: "Empresa".to_owned(),
            criado_em: "2999-01-01T00:00:00Z".to_owned(),
            expira_em: "2999-01-08T00:00:00Z".to_owned(),
            vencido: true,
            empresa_id: 0,
            onde: String::new(),
        };
        let valor = de_convite(&convite);
        assert_eq!(valor["onde"], json!(""));
        assert_eq!(valor["vencido"], json!(true));
    }
}
