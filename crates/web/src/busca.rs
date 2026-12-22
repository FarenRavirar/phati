//! Busca territorial e busca por coordenada (spec 020 T5.5.4, R23, R24, R27; D121).
//!
//! A ordem é fixa: sessão, validação de entrada (400), escopo sob RLS na transação com contexto (404 genérico
//! fora do alcance) e só então a consulta. A coordenada usa a mesma leitura autorizada de raster
//! (`banco::raster::buscar_fonte` + `consultar_celula`) que o tile da T5.5.3.

use axum::{
    Json,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode, Uri},
    response::{IntoResponse, Response},
};
use banco::busca::{Alvo, ErroBusca, Pagina, Pedido};
use banco::raster::{Amostragem, FonteRaster, Origem, ResultadoCelula};
use dominio::catalogo::{SEM_INFORMACAO, origem_para_exibicao, texto_ou_ausente};
use serde::Deserialize;
use serde_json::{Value, json};
use tower_sessions::Session;

use crate::{
    EstadoWeb,
    catalogo::{Falha, abrir_transacao, ids_validos, nao_encontrado, sessao_pessoa},
    marcar_resposta_privada, pede_json, raster,
};

/// Sessão da busca. Cliente que pede JSON recebe 401 (como o tile da T5.5.3); os demais vão ao login.
async fn sessao(session: &Session, uri: &Uri, headers: &HeaderMap) -> Result<i64, Response> {
    match sessao_pessoa(session, uri).await {
        Ok(pessoa) => Ok(pessoa),
        Err(resposta) if pede_json(headers) => {
            drop(resposta);
            Err(StatusCode::UNAUTHORIZED.into_response())
        }
        Err(resposta) => Err(resposta),
    }
}

#[derive(Debug, Deserialize, Default)]
pub struct ConsultaBusca {
    alvo: Option<String>,
    texto: Option<String>,
    pagina: Option<String>,
    tamanho: Option<String>,
    chave: Option<String>,
}

#[derive(Debug, Deserialize, Default)]
pub struct ConsultaCoordenada {
    crs: Option<String>,
    lon: Option<String>,
    lat: Option<String>,
}

fn entrada_invalida() -> Response {
    (StatusCode::BAD_REQUEST, "entrada invalida").into_response()
}

fn indisponivel() -> Response {
    (StatusCode::SERVICE_UNAVAILABLE, "indisponivel").into_response()
}

fn erro_interno() -> Response {
    (StatusCode::INTERNAL_SERVER_ERROR, "erro interno").into_response()
}

fn resposta_falha(falha: Falha) -> Response {
    match falha {
        Falha::NaoEncontrada => nao_encontrado(),
        Falha::Servico => indisponivel(),
    }
}

fn pedido_de(consulta: &ConsultaBusca) -> Result<Pedido, ErroBusca> {
    Ok(Pedido {
        texto: banco::busca::validar_texto(consulta.texto.as_deref())?,
        chave: banco::busca::validar_chave(consulta.chave.as_deref())?,
        pagina: banco::busca::pagina_da_busca(consulta.pagina.as_deref()),
        tamanho: banco::busca::tamanho_da_busca(consulta.tamanho.as_deref())?,
    })
}

/// Rastreabilidade do valor de atributo (R8, R25): o rótulo sai da regra única do `dominio`; campo ausente vira
/// "Sem informação", nunca zero, e "Estimativa" só com unidade, fonte, data e método presentes.
fn rastreio_json(rastreio: &banco::busca::Rastreio) -> Value {
    let rotulo = origem_para_exibicao(
        rastreio.origem.as_deref().unwrap_or(""),
        rastreio.metodo.as_deref(),
        rastreio.unidade.as_deref(),
        rastreio.fonte.as_deref(),
        rastreio.data_referencia.as_deref(),
    )
    .unwrap_or(SEM_INFORMACAO);
    json!({
        "origem": rotulo,
        "unidade": texto_ou_ausente(rastreio.unidade.as_deref()),
        "fonte": texto_ou_ausente(rastreio.fonte.as_deref()),
        "data_referencia": texto_ou_ausente(rastreio.data_referencia.as_deref()),
        "metodo": texto_ou_ausente(rastreio.metodo.as_deref()),
    })
}

fn resposta_pagina(alvo: &str, pedido: &Pedido, pagina: Pagina) -> Response {
    let total = pagina.total;
    let itens: Vec<Value> = pagina
        .itens
        .into_iter()
        .map(|item| {
            json!({
                "tipo": alvo,
                "identificador": item.identificador,
                "nome": item.nome,
                "escopo": {
                    "empresa_id": item.empresa_id,
                    "fazenda_id": item.fazenda_id,
                    "sub_area_id": item.sub_area_id,
                },
                "feicao_id": item.feicao_id,
                "valor": item.valor,
                "rastreabilidade": item.rastreio.as_ref().map(rastreio_json),
            })
        })
        .collect();
    marcar_resposta_privada(
        Json(json!({
            "alvo": alvo,
            "pagina": pedido.pagina,
            "tamanho": pedido.tamanho,
            "total": total,
            "itens": itens,
        }))
        .into_response(),
    )
}

/// Busca de imóvel: fazendas da empresa visíveis à pessoa (RLS de `fazenda_escopo`).
pub async fn buscar_imoveis(
    State(estado): State<EstadoWeb>,
    session: Session,
    uri: Uri,
    headers: HeaderMap,
    Path(empresa): Path<String>,
    Query(consulta): Query<ConsultaBusca>,
) -> Response {
    let pessoa = match sessao(&session, &uri, &headers).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    let Some(empresa_id) = crate::id_url_valido(&empresa) else {
        return nao_encontrado();
    };
    let Ok(pedido) = pedido_de(&consulta) else {
        return entrada_invalida();
    };
    match imoveis_impl(&estado, pessoa, empresa_id, &pedido).await {
        Ok(resposta) => resposta,
        Err(falha) => resposta_falha(falha),
    }
}

async fn imoveis_impl(
    estado: &EstadoWeb,
    pessoa: i64,
    empresa_id: i64,
    pedido: &Pedido,
) -> Result<Response, Falha> {
    let mut tx = abrir_transacao(estado, pessoa).await?;
    if !banco::busca::empresa_visivel(&mut tx, empresa_id).await? {
        return Ok(nao_encontrado());
    }
    let pagina = banco::busca::buscar_imoveis(&mut tx, empresa_id, pedido).await?;
    tx.commit().await?;
    Ok(resposta_pagina("imovel", pedido, pagina))
}

/// Busca de feição ou atributo dentro de uma fazenda (`alvo=feicao|atributo`).
pub async fn buscar_na_fazenda(
    State(estado): State<EstadoWeb>,
    session: Session,
    uri: Uri,
    headers: HeaderMap,
    Path((empresa, fazenda)): Path<(String, String)>,
    Query(consulta): Query<ConsultaBusca>,
) -> Response {
    let pessoa = match sessao(&session, &uri, &headers).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    let Some((empresa_id, fazenda_id)) = ids_validos(&empresa, &fazenda) else {
        return nao_encontrado();
    };
    let alvo = match consulta.alvo.as_deref().map(Alvo::de_texto) {
        Some(Ok(Alvo::Feicao)) => Alvo::Feicao,
        Some(Ok(Alvo::Atributo)) => Alvo::Atributo,
        _ => return entrada_invalida(),
    };
    let Ok(pedido) = pedido_de(&consulta) else {
        return entrada_invalida();
    };
    match fazenda_impl(&estado, pessoa, empresa_id, fazenda_id, alvo, &pedido).await {
        Ok(resposta) => resposta,
        Err(falha) => resposta_falha(falha),
    }
}

async fn fazenda_impl(
    estado: &EstadoWeb,
    pessoa: i64,
    empresa_id: i64,
    fazenda_id: i64,
    alvo: Alvo,
    pedido: &Pedido,
) -> Result<Response, Falha> {
    let mut tx = abrir_transacao(estado, pessoa).await?;
    if !banco::busca::fazenda_visivel(&mut tx, empresa_id, fazenda_id).await? {
        return Ok(nao_encontrado());
    }
    let (nome, pagina) = match alvo {
        Alvo::Atributo => (
            "atributo",
            banco::busca::buscar_atributos(&mut tx, empresa_id, fazenda_id, pessoa, pedido).await?,
        ),
        _ => (
            "feicao",
            banco::busca::buscar_feicoes(&mut tx, empresa_id, fazenda_id, pedido).await?,
        ),
    };
    tx.commit().await?;
    Ok(resposta_pagina(nome, pedido, pagina))
}

/// Busca por coordenada: CRS explícito (4326 ou 4674), depois o raster autorizado que cobre o ponto.
pub async fn buscar_coordenada(
    State(estado): State<EstadoWeb>,
    session: Session,
    uri: Uri,
    headers: HeaderMap,
    Path((empresa, fazenda)): Path<(String, String)>,
    Query(consulta): Query<ConsultaCoordenada>,
) -> Response {
    let pessoa = match sessao(&session, &uri, &headers).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    let Some((empresa_id, fazenda_id)) = ids_validos(&empresa, &fazenda) else {
        return nao_encontrado();
    };
    let coordenada = match banco::coordenada::validar_coordenada(
        consulta.crs.as_deref().unwrap_or(""),
        consulta.lon.as_deref().unwrap_or(""),
        consulta.lat.as_deref().unwrap_or(""),
    ) {
        Ok(coordenada) => coordenada,
        Err(_) => return entrada_invalida(),
    };
    match coordenada_impl(&estado, pessoa, empresa_id, fazenda_id, coordenada).await {
        Ok(resposta) => resposta,
        Err(falha) => resposta_falha(falha),
    }
}

async fn coordenada_impl(
    estado: &EstadoWeb,
    pessoa: i64,
    empresa_id: i64,
    fazenda_id: i64,
    coordenada: banco::coordenada::Coordenada,
) -> Result<Response, Falha> {
    let epsg = coordenada.crs.epsg();
    let mut tx = abrir_transacao(estado, pessoa).await?;
    if !banco::busca::fazenda_visivel(&mut tx, empresa_id, fazenda_id).await? {
        return Ok(nao_encontrado());
    }
    let raster = banco::busca::raster_que_cobre(
        &mut tx,
        empresa_id,
        fazenda_id,
        coordenada.lon,
        coordenada.lat,
        epsg,
    )
    .await?;
    let fonte = match raster {
        Some(id) => banco::raster::buscar_fonte(&mut tx, empresa_id, fazenda_id, id).await?,
        None => None,
    };
    // Sem fonte liberada (sem raster, ou autorização caiu entre as consultas): a extensão das feições decide
    // entre ausente e fora_da_extensao.
    let dentro = if fonte.is_none() {
        banco::busca::dentro_da_extensao_de_feicoes(
            &mut tx,
            empresa_id,
            fazenda_id,
            coordenada.lon,
            coordenada.lat,
            epsg,
        )
        .await?
    } else {
        false
    };
    tx.commit().await?;
    let Some(fonte) = fonte else {
        return Ok(resposta_coordenada(
            estado_sem_fonte(dentro),
            &coordenada,
            Value::Null,
        ));
    };
    match leitura_do_raster(estado, &fonte, &coordenada).await {
        Ok((estado_busca, valor)) => Ok(resposta_coordenada(estado_busca, &coordenada, valor)),
        Err(resposta) => Ok(resposta),
    }
}

/// R24: sem fonte liberada, `ausente` se o ponto está dentro da extensão das feições autorizadas (sem valor); senão `fora_da_extensao`.
fn estado_sem_fonte(dentro_da_extensao: bool) -> &'static str {
    if dentro_da_extensao {
        "ausente"
    } else {
        "fora_da_extensao"
    }
}

fn resposta_coordenada(
    estado_busca: &str,
    coordenada: &banco::coordenada::Coordenada,
    valor: Value,
) -> Response {
    marcar_resposta_privada(
        Json(json!({
            "estado": estado_busca,
            "crs": format!("EPSG:{}", coordenada.crs.epsg()),
            "lon": coordenada.lon,
            "lat": coordenada.lat,
            "valor": valor,
        }))
        .into_response(),
    )
}

/// Leitura pontual do raster autorizado (mesma leitura do tile), com a vaga do limite de leitura GDAL. Erro de
/// caminho, de GDAL ou de `CAMADAS_DIR` vira 500 distinto; saturação vira 503 `ocupado`; o 404 fica para fora do alcance.
async fn leitura_do_raster(
    estado: &EstadoWeb,
    fonte: &FonteRaster,
    coordenada: &banco::coordenada::Coordenada,
) -> Result<(&'static str, Value), Response> {
    let raiz = estado.camadas_dir.as_deref().ok_or_else(erro_interno)?;
    let caminho = banco::raster::resolver_caminho_privado(raiz, &fonte.caminho_relativo)
        .map_err(|_| erro_interno())?;
    let metadado = fonte.metadado.clone();
    let (epsg, lon, lat) = (coordenada.crs.epsg(), coordenada.lon, coordenada.lat);
    let leitura = raster::ler_com_limite(&estado.leitura_raster, move || {
        banco::raster::consultar_celula(
            &caminho,
            &metadado,
            epsg,
            lon,
            lat,
            Amostragem::VizinhoMaisProximo,
        )
    })
    .await;
    let leitura = match leitura {
        Ok(leitura) => leitura,
        Err(raster::ErroLeitura::Ocupado) => return Err(raster::ocupado()),
        Err(raster::ErroLeitura::Tarefa(_)) => return Err(erro_interno()),
    };
    match leitura {
        Ok(ResultadoCelula::Valor { valor, origem }) => {
            // Rótulo pela regra única da ficha (R8): "Estimativa" só com unidade, fonte, data e método presentes.
            let chave = match origem {
                Origem::MedicaoCampo => "medicao",
                Origem::Estimativa => "estimativa",
            };
            let m = &fonte.metadado;
            let rotulo = origem_para_exibicao(
                chave,
                Some(m.metodo.as_str()),
                Some(m.unidade.as_str()),
                Some(m.fonte.as_str()),
                m.data_referencia.as_deref(),
            )
            .unwrap_or(SEM_INFORMACAO);
            Ok((
                "valor",
                json!({
                    "tipo": "raster",
                    "raster_id": fonte.id,
                    "camada": fonte.nome,
                    "atributo": "banda 1",
                    "sub_area_id": fonte.sub_area_id,
                    "valor": valor,
                    "unidade": m.unidade,
                    "fonte": m.fonte,
                    "data_referencia": m.data_referencia,
                    "metodo": m.metodo,
                    "origem": rotulo,
                }),
            ))
        }
        Ok(ResultadoCelula::Nodata) => Ok(("nodata", Value::Null)),
        Ok(ResultadoCelula::ForaDaExtensao) => Ok(("fora_da_extensao", Value::Null)),
        Err(_) => Err(erro_interno()),
    }
}

#[cfg(test)]
mod testes {
    use super::estado_sem_fonte;

    #[test]
    fn sem_fonte_dentro_da_extensao_e_ausente_e_fora_e_fora_da_extensao() {
        assert_eq!(estado_sem_fonte(true), "ausente");
        assert_eq!(estado_sem_fonte(false), "fora_da_extensao");
    }
}
