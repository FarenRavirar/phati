//! Concessão de cargo e revogação (spec 021 Fase 4, T4.2 e T4.3; Django `permissao.api.conceder` e `revogar`, e as telas
//! `pessoa_conceder` e `pessoa_revogar`). Rotas: `POST /pessoas/{pessoa_id}/concessoes` (conceder); `GET` e `POST
//! /pessoas/{pessoa_id}/concessoes/{concessao_id}/revogar` (confirmação que descreve o efeito, e revogar com motivo
//! opcional). A autoridade é do banco (`banco::concessoes`, migração 0023); aqui só entra o formato, validado com tipo.
//! Inexistente, fora do escopo, de outra pessoa ou id inválido: 404 sem corpo. Negado pela autoridade: 404 (mesma resposta).
//! Titular protegido e concessão já revogada: 409 com código. CSRF é do roteador; sem sessão, o login. Sem CPF nem nome de
//! pessoa na resposta; o motivo só vai para a auditoria, sanitizado pelo banco.

use crate::EstadoWeb;
use crate::cargos::id_positivo;
use crate::catalogo::sessao_pessoa;
use crate::convidar::periodos;
use crate::criar_empresa::erro;
use axum::{
    Json,
    body::Bytes,
    extract::{OriginalUri, Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use banco::concessoes::{Confirmacao, ErroConcessao, NovaConcessao, ResultadoConcessao};
use serde::Deserialize;
use serde_json::json;
use tower_sessions::Session;

/// Teto de categorias do pedido, como em convidar (`api.py:42`, `max_length=100`).
const LIMITE_CATEGORIAS: usize = 100;
/// Teto de bytes do motivo digitado. O banco ainda corta em caracteres; isto barra o corpo gigante antes.
const LIMITE_MOTIVO: usize = 1000;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EntradaConcessao {
    cargo_id: i64,
    empresa_id: i64,
    #[serde(default)]
    fazenda_id: Option<i64>,
    #[serde(default)]
    sub_area_id: Option<i64>,
    #[serde(default)]
    inicio: Option<String>,
    #[serde(default)]
    fim: Option<String>,
    #[serde(default)]
    categorias: Vec<i64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EntradaRevogacao {
    #[serde(default)]
    motivo: Option<String>,
}

pub async fn conceder(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(pessoa_id): Path<String>,
    corpo: Bytes,
) -> Response {
    let quem = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    let Some(pessoa) = id_positivo(&pessoa_id) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let entrada: EntradaConcessao = match serde_json::from_slice(&corpo) {
        Ok(entrada) => entrada,
        Err(_) => return erro(StatusCode::BAD_REQUEST, "entrada_invalida"),
    };
    if entrada.categorias.len() > LIMITE_CATEGORIAS {
        return erro(StatusCode::BAD_REQUEST, "entrada_invalida");
    }
    let (inicio, fim) = match periodos(entrada.inicio.as_deref(), entrada.fim.as_deref()) {
        Ok(periodo) => periodo,
        Err(codigo) => return erro(StatusCode::BAD_REQUEST, codigo),
    };
    let nova = NovaConcessao {
        pessoa,
        cargo_id: entrada.cargo_id,
        empresa_id: entrada.empresa_id,
        fazenda_id: entrada.fazenda_id,
        sub_area_id: entrada.sub_area_id,
        inicio: inicio.as_deref(),
        fim: fim.as_deref(),
        categorias: &entrada.categorias,
    };
    match banco::concessoes::conceder(&estado.pool, quem, nova, &estado.segredo_rls).await {
        Ok(ResultadoConcessao { concessao, criada }) => {
            let status = if criada {
                StatusCode::CREATED
            } else {
                StatusCode::OK
            };
            (status, Json(json!({"id": concessao, "criada": criada}))).into_response()
        }
        Err(erro_concessao) => resposta_de_erro(quem, erro_concessao, "conceder"),
    }
}

pub async fn confirmar_revogacao(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path((pessoa_id, concessao_id)): Path<(String, String)>,
) -> Response {
    let quem = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    let Some((pessoa, concessao)) = ids_do_caminho(&pessoa_id, &concessao_id) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    match banco::concessoes::descrever_revogacao(&estado.pool, quem, concessao, &estado.segredo_rls)
        .await
    {
        Ok(confirmacao) if confirmacao.pessoa_id == pessoa => {
            (StatusCode::OK, Json(de_confirmacao(&confirmacao))).into_response()
        }
        Ok(_) => StatusCode::NOT_FOUND.into_response(),
        Err(erro_concessao) => resposta_de_erro(quem, erro_concessao, "confirmar_revogacao"),
    }
}

pub async fn revogar(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path((pessoa_id, concessao_id)): Path<(String, String)>,
    corpo: Bytes,
) -> Response {
    let quem = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    let Some((pessoa, concessao)) = ids_do_caminho(&pessoa_id, &concessao_id) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let motivo = match motivo_do_corpo(&corpo) {
        Ok(motivo) => motivo,
        Err(()) => return erro(StatusCode::BAD_REQUEST, "entrada_invalida"),
    };
    // A concessão tem de ser desta pessoa, e quem age tem de poder revogar: a confirmação já responde as duas coisas.
    match banco::concessoes::descrever_revogacao(&estado.pool, quem, concessao, &estado.segredo_rls)
        .await
    {
        Ok(confirmacao) if confirmacao.pessoa_id == pessoa => {}
        Ok(_) => return StatusCode::NOT_FOUND.into_response(),
        Err(erro_concessao) => return resposta_de_erro(quem, erro_concessao, "revogar"),
    }
    match banco::concessoes::revogar(
        &estado.pool,
        quem,
        concessao,
        motivo.as_deref(),
        &estado.segredo_rls,
    )
    .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(erro_concessao) => resposta_de_erro(quem, erro_concessao, "revogar"),
    }
}

// Pessoa e concessão do caminho; zero, negativo ou não numérico vira 404 (o mesmo do inexistente).
fn ids_do_caminho(pessoa: &str, concessao: &str) -> Option<(i64, i64)> {
    Some((id_positivo(pessoa)?, id_positivo(concessao)?))
}

// Corpo vazio é revogar sem motivo. Motivo que não é texto, ou grande demais, é entrada inválida.
fn motivo_do_corpo(corpo: &[u8]) -> Result<Option<String>, ()> {
    if corpo.is_empty() {
        return Ok(None);
    }
    let entrada: EntradaRevogacao = serde_json::from_slice(corpo).map_err(|_| ())?;
    match entrada.motivo {
        Some(texto) if texto.len() > LIMITE_MOTIVO => Err(()),
        motivo => Ok(motivo),
    }
}

fn de_confirmacao(confirmacao: &Confirmacao) -> serde_json::Value {
    let efeito = if confirmacao.titular_protegido {
        "O Administrador titular só sai por transferência de titularidade."
    } else if confirmacao.ja_revogada {
        "Esta concessão já foi revogada."
    } else {
        "A pessoa perde este cargo neste escopo a partir da próxima requisição dela."
    };
    json!({
        "cargo": confirmacao.cargo_nome,
        "cargo_base": confirmacao.cargo_base,
        "fazenda_id": confirmacao.fazenda_id,
        "sub_area_id": confirmacao.sub_area_id,
        "titular_protegido": confirmacao.titular_protegido,
        "ja_revogada": confirmacao.ja_revogada,
        "efeito": efeito,
    })
}

// Mapa único de recusa: autoridade e inexistência viram 404 sem corpo; regra de negócio vira 400 ou 409 com código;
// falha de banco vira 500 sem detalhe (o erro vai para o log, sem CPF nem motivo).
fn resposta_de_erro(quem: i64, erro_concessao: ErroConcessao, acao: &str) -> Response {
    match erro_concessao {
        ErroConcessao::SemAutoridade
        | ErroConcessao::NaoEncontrada
        | ErroConcessao::PessoaNaoEncontrada => StatusCode::NOT_FOUND.into_response(),
        ErroConcessao::CategoriaIncompativel => {
            erro(StatusCode::BAD_REQUEST, "categoria_incompativel")
        }
        ErroConcessao::CategoriaArquivada => erro(StatusCode::BAD_REQUEST, "categoria_arquivada"),
        ErroConcessao::PeriodoInvalido => erro(StatusCode::BAD_REQUEST, "periodo_invalido"),
        ErroConcessao::TitularProtegido => erro(StatusCode::CONFLICT, "titular_protegido"),
        ErroConcessao::JaRevogada => erro(StatusCode::CONFLICT, "concessao_ja_revogada"),
        ErroConcessao::Banco(_) => {
            tracing::error!(
                evento = "concessao",
                acao = acao,
                motivo = "banco",
                quem = quem
            );
            erro(StatusCode::INTERNAL_SERVER_ERROR, "interno")
        }
    }
}
