//! Opções de convite de quem chama (spec 021 Fase 4): `GET /convites/opcoes?empresa=<id>`. Cargos, categorias e lugares
//! em que a pessoa pode convidar; a decisão é do banco (`banco::convite_opcoes`, `app.pode_convidar`). Sem concessão na
//! empresa, 404 sem corpo (igual ao de fora do escopo); com concessão, mas sem convite possível, 403 sem corpo; empresa
//! ausente ou inválida, 404. Sem sessão, o redirecionamento de login. Resposta `no-store` pelo prefixo `/convites/` de
//! `ROTAS_IDENTIDADE`. Nenhum CPF ou dado de pessoa sai aqui.

use crate::EstadoWeb;
use crate::catalogo::sessao_pessoa;
use axum::{
    Json,
    extract::{OriginalUri, Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use banco::convite_opcoes::{CargoOpcao, CategoriaOpcao, LugarOpcao, Opcoes, Resposta};
use serde::Deserialize;
use serde_json::json;
use tower_sessions::Session;

#[derive(Debug, Deserialize, Default)]
pub struct Parametros {
    pub empresa: Option<String>,
}

pub async fn opcoes(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Query(parametros): Query<Parametros>,
) -> Response {
    let quem = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    let Some(empresa) = parametros
        .empresa
        .as_deref()
        .and_then(crate::cargos::id_positivo)
    else {
        return StatusCode::NOT_FOUND.into_response();
    };
    match banco::convite_opcoes::opcoes_de_convite(&estado.pool, quem, empresa, &estado.segredo_rls)
        .await
    {
        Ok(Resposta::Opcoes(opcoes)) => (StatusCode::OK, Json(de_opcoes(&opcoes))).into_response(),
        Ok(Resposta::SemAcesso) => StatusCode::NOT_FOUND.into_response(),
        Ok(Resposta::SemAlcance) => StatusCode::FORBIDDEN.into_response(),
        Err(_) => {
            tracing::error!(evento = "opcoes_de_convite", motivo = "banco", quem = quem);
            crate::criar_empresa::erro(StatusCode::INTERNAL_SERVER_ERROR, "interno")
        }
    }
}

// Forma do JSON: `cargos` (id, nome, base), `categorias` (id, nome) e `lugares` (fazenda_id, sub_area_id, onde); os ids
// de fazenda e sub-área são nulos quando o lugar é a empresa inteira ou a fazenda inteira.
fn de_opcoes(opcoes: &Opcoes) -> serde_json::Value {
    json!({
        "cargos": opcoes.cargos.iter().map(de_cargo).collect::<Vec<_>>(),
        "categorias": opcoes.categorias.iter().map(de_categoria).collect::<Vec<_>>(),
        "lugares": opcoes.lugares.iter().map(de_lugar).collect::<Vec<_>>(),
    })
}

fn de_cargo(cargo: &CargoOpcao) -> serde_json::Value {
    json!({"id": cargo.id, "nome": cargo.nome, "base": cargo.base})
}

fn de_categoria(categoria: &CategoriaOpcao) -> serde_json::Value {
    json!({"id": categoria.id, "nome": categoria.nome})
}

fn de_lugar(lugar: &LugarOpcao) -> serde_json::Value {
    json!({"fazenda_id": lugar.fazenda_id, "sub_area_id": lugar.sub_area_id, "onde": lugar.onde})
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forma_do_json_traz_ids_nulos_para_empresa_inteira() {
        let opcoes = Opcoes {
            cargos: vec![CargoOpcao {
                id: 7,
                nome: "Curador".into(),
                base: "curador".into(),
            }],
            categorias: vec![],
            lugares: vec![LugarOpcao {
                fazenda_id: None,
                sub_area_id: None,
                onde: "Empresa inteira".into(),
            }],
        };
        let json = de_opcoes(&opcoes);
        assert_eq!(json["cargos"][0]["base"], "curador");
        assert!(json["lugares"][0]["fazenda_id"].is_null());
        assert_eq!(json["lugares"][0]["onde"], "Empresa inteira");
        assert_eq!(json["categorias"].as_array().map(Vec::len), Some(0));
    }
}
