//! Escrita do cadastro de território (spec 022 Fase 2, T2.2 a T2.4, e R15): criar fazenda e sub-área, renomear empresa,
//! fazenda e sub-área, cadastrar cartório, lançar e ajustar matrícula e tornar vigente. Cada rota é um adaptador fino: sessão, id de URL, entrada tipada, uma chamada à função do
//! `banco::territorio` e a tradução do erro. Quem pode e o que é nome válido ficam no domínio e no banco (`pode()` e
//! `dominio::territorio`); o handler não decide regra.
//!
//! Sem ação, inexistente, outra empresa e id hostil saem com o mesmo 404 (`nao_encontrado`, D063). CSRF e limite de corpo
//! (411/413) vêm das camadas globais do roteador (`proteger_mutacao`), não são repetidos aqui.

use crate::EstadoWeb;
use crate::catalogo::{nao_encontrado, sessao_pessoa};
use crate::criar_empresa::erro;
use axum::{
    Json,
    body::Bytes,
    extract::{OriginalUri, Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use banco::matricula::{DadosCartorio, DadosVersao};
use banco::territorio::{
    ConfirmacaoArquivamento, EfeitosArquivamento, ErroCadastro, OperacaoArquivamento, TipoAlvo,
};
use dominio::territorio::ErroTerritorio;
use serde::Deserialize;
use serde_json::json;
use tower_sessions::Session;

// Campos fora do contrato são recusados (`deny_unknown_fields`); o tipo já valida a forma da entrada.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EntradaNome {
    nome: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EntradaFazenda {
    nome: String,
    #[serde(default)]
    municipio: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EntradaRenomearFazenda {
    nome: String,
    municipio: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EntradaSubArea {
    nome: String,
    pai_id: Option<i64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EntradaCartorio {
    nome: String,
    comarca: String,
    uf: String,
    cns: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EntradaMatricula {
    cartorio_id: i64,
    numero: String,
    perimetro: String,
    area_ha: f64,
    titularidade: String,
    motivo: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EntradaVersao {
    perimetro: String,
    area_ha: f64,
    titularidade: String,
    motivo: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EntradaVigencia {
    versao_id: i64,
    justificativa: String,
}

/// Id da URL ou `None`. Id hostil (vazio, com letra, com NUL) sai pelo mesmo 404 do inexistente.
fn id(bruto: &str) -> Option<i64> {
    crate::id_url_valido(bruto)
}

/// Resposta de erro do domínio. A mensagem é a do próprio erro; o banco só aparece como tipo, sem SQL nem dado.
fn traduzir(erro_cadastro: ErroCadastro, solicitante: i64) -> Response {
    match erro_cadastro {
        ErroCadastro::NaoEncontrado => nao_encontrado(),
        ErroCadastro::Arquivado => erro_com_mensagem(
            StatusCode::CONFLICT,
            "arquivado",
            &erro_cadastro.to_string(),
        ),
        ErroCadastro::EfeitosMudaram => erro_com_mensagem(
            StatusCode::CONFLICT,
            "efeitos_mudaram",
            &erro_cadastro.to_string(),
        ),
        ErroCadastro::NomeDuplicado => erro_com_mensagem(
            StatusCode::BAD_REQUEST,
            "nome_duplicado",
            &erro_cadastro.to_string(),
        ),
        ErroCadastro::DadoInvalido(_) => erro_com_mensagem(
            StatusCode::BAD_REQUEST,
            "dado_invalido",
            &erro_cadastro.to_string(),
        ),
        ErroCadastro::CartorioDuplicado => erro_com_mensagem(
            StatusCode::CONFLICT,
            "cartorio_duplicado",
            &erro_cadastro.to_string(),
        ),
        ErroCadastro::NumeroDuplicado => erro_com_mensagem(
            StatusCode::CONFLICT,
            "numero_duplicado",
            &erro_cadastro.to_string(),
        ),
        ErroCadastro::JaVigente => erro_com_mensagem(
            StatusCode::CONFLICT,
            "ja_vigente",
            &erro_cadastro.to_string(),
        ),
        ErroCadastro::Dominio(motivo) => erro_com_mensagem(
            StatusCode::BAD_REQUEST,
            codigo_do_dominio(motivo),
            &motivo.to_string(),
        ),
        ErroCadastro::Banco(_) => {
            tracing::error!(
                evento = "territorio_escrita",
                motivo = "banco",
                pessoa = solicitante
            );
            erro(StatusCode::INTERNAL_SERVER_ERROR, "interno")
        }
    }
}

/// Código estável do erro de domínio para o front. Só nomeia; a regra continua no domínio.
fn codigo_do_dominio(motivo: ErroTerritorio) -> &'static str {
    match motivo {
        ErroTerritorio::NomeInvalido => "nome_invalido",
        ErroTerritorio::NomeComMarcacao => "nome_com_marcacao",
        ErroTerritorio::MunicipioInvalido => "municipio_invalido",
        ErroTerritorio::PaiDeOutraFazenda => "pai_de_outra_fazenda",
        ErroTerritorio::NivelMaximo => "nivel_maximo",
        ErroTerritorio::NivelInvalido => "nivel_invalido",
        ErroTerritorio::NaoArquivado => "nao_arquivado",
        ErroTerritorio::AncestralArquivado => "ancestral_arquivado",
    }
}

fn erro_com_mensagem(status: StatusCode, codigo: &str, mensagem: &str) -> Response {
    (
        status,
        Json(json!({ "erro": codigo, "mensagem": mensagem })),
    )
        .into_response()
}

/// Sessão, id válido e corpo tipado, nessa ordem. Falha de sessão sai antes de tocar no corpo.
async fn entrada<T: for<'de> Deserialize<'de>>(
    session: &Session,
    uri: &axum::http::Uri,
    corpo: &[u8],
) -> Result<(i64, T), Response> {
    let pessoa = sessao_pessoa(session, uri).await?;
    let tipada = serde_json::from_slice(corpo)
        .map_err(|_| erro(StatusCode::BAD_REQUEST, "entrada_invalida"))?;
    Ok((pessoa, tipada))
}

pub async fn renomear_empresa(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(empresa): Path<String>,
    corpo: Bytes,
) -> Response {
    let Some(empresa_id) = id(&empresa) else {
        return nao_encontrado();
    };
    let (pessoa, nova): (i64, EntradaNome) = match entrada(&session, &uri, &corpo).await {
        Ok(par) => par,
        Err(resposta) => return resposta,
    };
    match banco::territorio::renomear_empresa(
        &estado.pool,
        pessoa,
        &estado.segredo_rls,
        empresa_id,
        &nova.nome,
    )
    .await
    {
        Ok(()) => (StatusCode::OK, Json(json!({ "id": empresa_id }))).into_response(),
        Err(erro_cadastro) => traduzir(erro_cadastro, pessoa),
    }
}

pub async fn criar_fazenda(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(empresa): Path<String>,
    corpo: Bytes,
) -> Response {
    let Some(empresa_id) = id(&empresa) else {
        return nao_encontrado();
    };
    let (pessoa, nova): (i64, EntradaFazenda) = match entrada(&session, &uri, &corpo).await {
        Ok(par) => par,
        Err(resposta) => return resposta,
    };
    match banco::territorio::criar_fazenda(
        &estado.pool,
        pessoa,
        &estado.segredo_rls,
        empresa_id,
        &nova.nome,
        &nova.municipio,
    )
    .await
    {
        Ok(fazenda_id) => (StatusCode::CREATED, Json(json!({ "id": fazenda_id }))).into_response(),
        Err(erro_cadastro) => traduzir(erro_cadastro, pessoa),
    }
}

pub async fn renomear_fazenda(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(fazenda): Path<String>,
    corpo: Bytes,
) -> Response {
    let Some(fazenda_id) = id(&fazenda) else {
        return nao_encontrado();
    };
    let (pessoa, nova): (i64, EntradaRenomearFazenda) = match entrada(&session, &uri, &corpo).await
    {
        Ok(par) => par,
        Err(resposta) => return resposta,
    };
    match banco::territorio::renomear_fazenda(
        &estado.pool,
        pessoa,
        &estado.segredo_rls,
        fazenda_id,
        &nova.nome,
        &nova.municipio,
    )
    .await
    {
        Ok(()) => (StatusCode::OK, Json(json!({ "id": fazenda_id }))).into_response(),
        Err(erro_cadastro) => traduzir(erro_cadastro, pessoa),
    }
}

pub async fn criar_sub_area(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(fazenda): Path<String>,
    corpo: Bytes,
) -> Response {
    let Some(fazenda_id) = id(&fazenda) else {
        return nao_encontrado();
    };
    let (pessoa, nova): (i64, EntradaSubArea) = match entrada(&session, &uri, &corpo).await {
        Ok(par) => par,
        Err(resposta) => return resposta,
    };
    match banco::territorio::criar_sub_area(
        &estado.pool,
        pessoa,
        &estado.segredo_rls,
        fazenda_id,
        nova.pai_id,
        &nova.nome,
    )
    .await
    {
        Ok(sub_area_id) => {
            (StatusCode::CREATED, Json(json!({ "id": sub_area_id }))).into_response()
        }
        Err(erro_cadastro) => traduzir(erro_cadastro, pessoa),
    }
}

pub async fn renomear_sub_area(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(sub_area): Path<String>,
    corpo: Bytes,
) -> Response {
    let Some(sub_area_id) = id(&sub_area) else {
        return nao_encontrado();
    };
    let (pessoa, nova): (i64, EntradaNome) = match entrada(&session, &uri, &corpo).await {
        Ok(par) => par,
        Err(resposta) => return resposta,
    };
    match banco::territorio::renomear_sub_area(
        &estado.pool,
        pessoa,
        &estado.segredo_rls,
        sub_area_id,
        &nova.nome,
    )
    .await
    {
        Ok(()) => (StatusCode::OK, Json(json!({ "id": sub_area_id }))).into_response(),
        Err(erro_cadastro) => traduzir(erro_cadastro, pessoa),
    }
}

pub async fn listar_cartorios(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(empresa): Path<String>,
) -> Response {
    let Some(empresa_id) = id(&empresa) else {
        return nao_encontrado();
    };
    let pessoa = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    match banco::matricula::listar_cartorios(&estado.pool, pessoa, &estado.segredo_rls, empresa_id)
        .await
    {
        Ok(cartorios) => {
            let lista: Vec<_> = cartorios
                .into_iter()
                .map(|cartorio| {
                    json!({
                        "id": cartorio.id,
                        "nome": cartorio.nome,
                        "cns": cartorio.cns,
                    })
                })
                .collect();
            crate::marcar_resposta_privada(
                (StatusCode::OK, Json(json!({ "cartorios": lista }))).into_response(),
            )
        }
        Err(erro_cadastro) => traduzir(erro_cadastro, pessoa),
    }
}

pub async fn cadastrar_cartorio(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(empresa): Path<String>,
    corpo: Bytes,
) -> Response {
    let Some(empresa_id) = id(&empresa) else {
        return nao_encontrado();
    };
    let (pessoa, novo): (i64, EntradaCartorio) = match entrada(&session, &uri, &corpo).await {
        Ok(par) => par,
        Err(resposta) => return resposta,
    };
    let dados = DadosCartorio {
        nome: &novo.nome,
        comarca: &novo.comarca,
        uf: &novo.uf,
        cns: &novo.cns,
    };
    match banco::matricula::cadastrar_cartorio(
        &estado.pool,
        pessoa,
        &estado.segredo_rls,
        empresa_id,
        &dados,
    )
    .await
    {
        Ok(cartorio_id) => {
            (StatusCode::CREATED, Json(json!({ "id": cartorio_id }))).into_response()
        }
        Err(erro_cadastro) => traduzir(erro_cadastro, pessoa),
    }
}

pub async fn lancar_matricula(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(fazenda): Path<String>,
    corpo: Bytes,
) -> Response {
    let Some(fazenda_id) = id(&fazenda) else {
        return nao_encontrado();
    };
    let (pessoa, nova): (i64, EntradaMatricula) = match entrada(&session, &uri, &corpo).await {
        Ok(par) => par,
        Err(resposta) => return resposta,
    };
    let dados = DadosVersao {
        perimetro: &nova.perimetro,
        area_ha: nova.area_ha,
        titularidade: &nova.titularidade,
        motivo: nova.motivo.as_deref(),
    };
    match banco::matricula::lancar_matricula(
        &estado.pool,
        pessoa,
        &estado.segredo_rls,
        fazenda_id,
        nova.cartorio_id,
        &nova.numero,
        &dados,
    )
    .await
    {
        Ok((matricula_id, versao_id)) => (
            StatusCode::CREATED,
            Json(json!({ "id": matricula_id, "versao_id": versao_id })),
        )
            .into_response(),
        Err(erro_cadastro) => traduzir(erro_cadastro, pessoa),
    }
}

pub async fn ajustar_perimetro(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(matricula): Path<String>,
    corpo: Bytes,
) -> Response {
    let Some(matricula_id) = id(&matricula) else {
        return nao_encontrado();
    };
    let (pessoa, nova): (i64, EntradaVersao) = match entrada(&session, &uri, &corpo).await {
        Ok(par) => par,
        Err(resposta) => return resposta,
    };
    let dados = DadosVersao {
        perimetro: &nova.perimetro,
        area_ha: nova.area_ha,
        titularidade: &nova.titularidade,
        motivo: nova.motivo.as_deref(),
    };
    match banco::matricula::ajustar_perimetro(
        &estado.pool,
        pessoa,
        &estado.segredo_rls,
        matricula_id,
        &dados,
    )
    .await
    {
        Ok(versao_id) => {
            (StatusCode::CREATED, Json(json!({ "versao_id": versao_id }))).into_response()
        }
        Err(erro_cadastro) => traduzir(erro_cadastro, pessoa),
    }
}

pub async fn pode_aprovar(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(matricula): Path<String>,
) -> Response {
    let Some(matricula_id) = id(&matricula) else {
        return nao_encontrado();
    };
    let pessoa = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    match banco::matricula::pode_aprovar(&estado.pool, pessoa, &estado.segredo_rls, matricula_id)
        .await
    {
        Ok(pode) => crate::marcar_resposta_privada(
            (StatusCode::OK, Json(json!({ "pode_aprovar": pode }))).into_response(),
        ),
        Err(erro_cadastro) => traduzir(erro_cadastro, pessoa),
    }
}

pub async fn tornar_vigente(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(matricula): Path<String>,
    corpo: Bytes,
) -> Response {
    let Some(matricula_id) = id(&matricula) else {
        return nao_encontrado();
    };
    let (pessoa, nova): (i64, EntradaVigencia) = match entrada(&session, &uri, &corpo).await {
        Ok(par) => par,
        Err(resposta) => return resposta,
    };
    match banco::matricula::tornar_vigente(
        &estado.pool,
        pessoa,
        &estado.segredo_rls,
        matricula_id,
        nova.versao_id,
        &nova.justificativa,
    )
    .await
    {
        Ok(()) => (StatusCode::OK, Json(json!({ "id": matricula_id }))).into_response(),
        Err(erro_cadastro) => traduzir(erro_cadastro, pessoa),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EntradaArquivamento {
    efeitos: [i64; 3],
}

fn json_da_confirmacao(confirmacao: &ConfirmacaoArquivamento) -> serde_json::Value {
    json!({
        "id": confirmacao.id,
        "nome": confirmacao.nome,
        "tipo": confirmacao.tipo.nome(),
        "arquivada": confirmacao.arquivada,
        "efeitos": {
            "fazendas": confirmacao.efeitos.fazendas,
            "sub_areas": confirmacao.efeitos.sub_areas,
            "convites": confirmacao.efeitos.convites,
        },
    })
}

pub async fn confirmar_arquivar_empresa(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(empresa): Path<String>,
) -> Response {
    confirmar_operacao(
        &estado,
        &session,
        &uri,
        &empresa,
        TipoAlvo::Empresa,
        OperacaoArquivamento::Arquivar,
    )
    .await
}

pub async fn confirmar_desarquivar_empresa(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(empresa): Path<String>,
) -> Response {
    confirmar_operacao(
        &estado,
        &session,
        &uri,
        &empresa,
        TipoAlvo::Empresa,
        OperacaoArquivamento::Desarquivar,
    )
    .await
}

pub async fn confirmar_arquivar_fazenda(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(fazenda): Path<String>,
) -> Response {
    confirmar_operacao(
        &estado,
        &session,
        &uri,
        &fazenda,
        TipoAlvo::Fazenda,
        OperacaoArquivamento::Arquivar,
    )
    .await
}

pub async fn confirmar_desarquivar_fazenda(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(fazenda): Path<String>,
) -> Response {
    confirmar_operacao(
        &estado,
        &session,
        &uri,
        &fazenda,
        TipoAlvo::Fazenda,
        OperacaoArquivamento::Desarquivar,
    )
    .await
}

pub async fn confirmar_arquivar_sub_area(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(sub_area): Path<String>,
) -> Response {
    confirmar_operacao(
        &estado,
        &session,
        &uri,
        &sub_area,
        TipoAlvo::SubArea,
        OperacaoArquivamento::Arquivar,
    )
    .await
}

pub async fn confirmar_desarquivar_sub_area(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(sub_area): Path<String>,
) -> Response {
    confirmar_operacao(
        &estado,
        &session,
        &uri,
        &sub_area,
        TipoAlvo::SubArea,
        OperacaoArquivamento::Desarquivar,
    )
    .await
}

async fn confirmar_operacao(
    estado: &EstadoWeb,
    session: &Session,
    uri: &axum::http::Uri,
    id_bruto: &str,
    tipo: TipoAlvo,
    operacao: OperacaoArquivamento,
) -> Response {
    let Some(id) = id(id_bruto) else {
        return nao_encontrado();
    };
    let pessoa = match sessao_pessoa(session, uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    match banco::territorio::confirmar_arquivamento(
        &estado.pool,
        pessoa,
        &estado.segredo_rls,
        tipo,
        id,
        operacao,
    )
    .await
    {
        Ok(confirmacao) => crate::marcar_resposta_privada(
            (StatusCode::OK, Json(json_da_confirmacao(&confirmacao))).into_response(),
        ),
        Err(erro_cadastro) => traduzir(erro_cadastro, pessoa),
    }
}

pub async fn arquivar_empresa(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(empresa): Path<String>,
    corpo: Bytes,
) -> Response {
    executar_arquivamento(
        &estado,
        &session,
        &uri,
        &empresa,
        &corpo,
        TipoAlvo::Empresa,
        true,
    )
    .await
}

pub async fn desarquivar_empresa(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(empresa): Path<String>,
) -> Response {
    executar_arquivamento(
        &estado,
        &session,
        &uri,
        &empresa,
        &[],
        TipoAlvo::Empresa,
        false,
    )
    .await
}

pub async fn arquivar_fazenda(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(fazenda): Path<String>,
    corpo: Bytes,
) -> Response {
    executar_arquivamento(
        &estado,
        &session,
        &uri,
        &fazenda,
        &corpo,
        TipoAlvo::Fazenda,
        true,
    )
    .await
}

pub async fn desarquivar_fazenda(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(fazenda): Path<String>,
) -> Response {
    executar_arquivamento(
        &estado,
        &session,
        &uri,
        &fazenda,
        &[],
        TipoAlvo::Fazenda,
        false,
    )
    .await
}

pub async fn arquivar_sub_area(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(sub_area): Path<String>,
    corpo: Bytes,
) -> Response {
    executar_arquivamento(
        &estado,
        &session,
        &uri,
        &sub_area,
        &corpo,
        TipoAlvo::SubArea,
        true,
    )
    .await
}

pub async fn desarquivar_sub_area(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(sub_area): Path<String>,
) -> Response {
    executar_arquivamento(
        &estado,
        &session,
        &uri,
        &sub_area,
        &[],
        TipoAlvo::SubArea,
        false,
    )
    .await
}

async fn executar_arquivamento(
    estado: &EstadoWeb,
    session: &Session,
    uri: &axum::http::Uri,
    id_bruto: &str,
    corpo: &[u8],
    tipo: TipoAlvo,
    arquivar: bool,
) -> Response {
    let Some(id) = id(id_bruto) else {
        return nao_encontrado();
    };
    let pessoa = match sessao_pessoa(session, uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    let resultado = if arquivar {
        let entrada: EntradaArquivamento = match serde_json::from_slice(corpo) {
            Ok(entrada) => entrada,
            Err(_) => return erro(StatusCode::BAD_REQUEST, "entrada_invalida"),
        };
        if entrada.efeitos.iter().any(|valor| *valor < 0) {
            return erro(StatusCode::BAD_REQUEST, "entrada_invalida");
        }
        let esperados = EfeitosArquivamento {
            fazendas: entrada.efeitos[0],
            sub_areas: entrada.efeitos[1],
            convites: entrada.efeitos[2],
        };
        banco::territorio::arquivar(
            &estado.pool,
            pessoa,
            &estado.segredo_rls,
            tipo,
            id,
            Some(esperados),
        )
        .await
    } else {
        banco::territorio::desarquivar(&estado.pool, pessoa, &estado.segredo_rls, tipo, id).await
    };
    match resultado {
        Ok(()) => (
            StatusCode::OK,
            Json(json!({ "id": id, "arquivada": arquivar })),
        )
            .into_response(),
        Err(erro_cadastro) => traduzir(erro_cadastro, pessoa),
    }
}

#[cfg(test)]
mod testes_traducao {
    use super::*;
    use axum::body::to_bytes;

    async fn corpo_e_status(erro: ErroCadastro) -> (StatusCode, serde_json::Value) {
        let resposta = traduzir(erro, 1);
        let status = resposta.status();
        let bytes = to_bytes(resposta.into_body(), 4096).await.unwrap();
        (status, serde_json::from_slice(&bytes).unwrap())
    }

    #[tokio::test]
    async fn dado_invalido_sai_400_com_codigo_e_mensagem_do_campo() {
        let (status, corpo) = corpo_e_status(ErroCadastro::DadoInvalido("uf")).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(corpo["erro"], "dado_invalido");
        assert_eq!(corpo["mensagem"], "dado inválido: uf");
    }

    #[tokio::test]
    async fn arquivado_sai_409_com_codigo_e_mensagem() {
        let (status, corpo) = corpo_e_status(ErroCadastro::Arquivado).await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert_eq!(corpo["erro"], "arquivado");
        assert!(corpo["mensagem"].as_str().is_some_and(|m| !m.is_empty()));
    }

    #[tokio::test]
    async fn cartorio_numero_e_vigencia_duplicados_saem_409() {
        for (erro, codigo) in [
            (ErroCadastro::CartorioDuplicado, "cartorio_duplicado"),
            (ErroCadastro::NumeroDuplicado, "numero_duplicado"),
            (ErroCadastro::JaVigente, "ja_vigente"),
        ] {
            let (status, corpo) = corpo_e_status(erro).await;
            assert_eq!(status, StatusCode::CONFLICT, "{codigo}");
            assert_eq!(corpo["erro"], codigo);
            assert!(corpo["mensagem"].as_str().is_some_and(|m| !m.is_empty()));
        }
    }

    #[tokio::test]
    async fn nao_encontrado_continua_404_sem_vazar_detalhe() {
        let resposta = traduzir(ErroCadastro::NaoEncontrado, 1);
        assert_eq!(resposta.status(), StatusCode::NOT_FOUND);
        let bytes = to_bytes(resposta.into_body(), 4096).await.unwrap();
        assert_eq!(&bytes[..], b"nao encontrado");
    }
}
