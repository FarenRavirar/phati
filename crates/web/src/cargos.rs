//! Listagem de cargos e de categorias da empresa (spec 021 Fase 4, T4.1 parcial). Rotas `GET /cargos?empresa=<id>` e
//! `GET /categorias-dado?empresa=<id>`. A decisão de acesso é do banco (`banco::cargos`, `app.autorizado` com
//! `gerenciar_cargo` e `gerenciar_categoria_dado`). Empresa ausente, zero ou não numérica, ou sem concessão vigente nela,
//! dá 404 sem corpo (igual ao de fora do escopo); com concessão, mas sem a ação, dá 403 sem corpo; sem sessão, o
//! redirecionamento de login das rotas protegidas. Resposta com `no-store`
//! pela lista de identidade (`ROTAS_IDENTIDADE`). Nenhum CPF ou dado de pessoa sai aqui.

use crate::EstadoWeb;
use crate::catalogo::sessao_pessoa;
use axum::{
    Json,
    body::Bytes,
    extract::{OriginalUri, Path, Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use banco::cargos::{
    CargoLinha, CategoriaLinha, Detalhe, ErroEscrita, PermissaoCatalogo, Resposta,
};
use serde::Deserialize;
use serde_json::json;
use tower_sessions::Session;

/// Teto de caracteres do nome de cargo ou categoria (Django `Cargo.nome` e `NOME_MAXIMO` das categorias: 100).
const LIMITE_NOME: usize = 100;
/// Teto de permissões no pedido: o catálogo tem menos, e isto barra a lista gigante antes do banco.
const LIMITE_PERMISSOES: usize = 100;
/// Teto de caracteres de uma chave de permissão (Django `Permissao.codigo`, `max_length=64`).
const LIMITE_CHAVE_PERMISSAO: usize = 64;

#[derive(Debug, Deserialize, Default)]
pub struct Parametros {
    pub empresa: Option<String>,
}

// Nome de cargo ou categoria pela regra do Django (`dominio::nome_valido`): aparado, 1 a 100 caracteres e sem NUL.
fn validar_nome(nome: &str) -> Result<String, &'static str> {
    dominio::nome_valido(nome, LIMITE_NOME).ok_or("nome_invalido")
}

// Base do cargo: só as do catálogo; `administrador` segue ao banco para responder `cargo_fixo` pela autoridade.
fn validar_base(base: &str) -> Result<(), &'static str> {
    match base {
        "administrador" | "curador" | "tecnico" | "usuario" => Ok(()),
        _ => Err("base_invalida"),
    }
}

// Permissões do cargo: lista limitada e chaves dentro do formato do catálogo (sem NUL, vazia ou acima de 64).
fn validar_permissoes(permissoes: &[String]) -> Result<(), &'static str> {
    if permissoes.len() > LIMITE_PERMISSOES {
        return Err("entrada_invalida");
    }
    if permissoes.iter().any(|chave| {
        chave.is_empty() || chave.chars().count() > LIMITE_CHAVE_PERMISSAO || chave.contains('\0')
    }) {
        return Err("permissao_invalida");
    }
    Ok(())
}

pub async fn listar_cargos(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Query(parametros): Query<Parametros>,
) -> Response {
    let quem = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    let Some(empresa) = parametros.empresa.as_deref().and_then(id_positivo) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    match banco::cargos::listar_cargos(&estado.pool, quem, empresa, &estado.segredo_rls).await {
        Ok(Resposta::Lista(cargos)) => (StatusCode::OK, Json(de_cargos(&cargos))).into_response(),
        Ok(Resposta::SemAcesso) => StatusCode::NOT_FOUND.into_response(),
        Ok(Resposta::SemAlcance) => StatusCode::FORBIDDEN.into_response(),
        Err(_) => {
            tracing::error!(evento = "listar_cargos", motivo = "banco", quem = quem);
            crate::criar_empresa::erro(StatusCode::INTERNAL_SERVER_ERROR, "interno")
        }
    }
}

pub async fn listar_categorias(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Query(parametros): Query<Parametros>,
) -> Response {
    let quem = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    let Some(empresa) = parametros.empresa.as_deref().and_then(id_positivo) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    match banco::cargos::listar_categorias(&estado.pool, quem, empresa, &estado.segredo_rls).await {
        Ok(Resposta::Lista(categorias)) => {
            (StatusCode::OK, Json(de_categorias(&categorias))).into_response()
        }
        Ok(Resposta::SemAcesso) => StatusCode::NOT_FOUND.into_response(),
        Ok(Resposta::SemAlcance) => StatusCode::FORBIDDEN.into_response(),
        Err(_) => {
            tracing::error!(evento = "listar_categorias", motivo = "banco", quem = quem);
            crate::criar_empresa::erro(StatusCode::INTERNAL_SERVER_ERROR, "interno")
        }
    }
}

/// Catálogo de permissões para a tela de cargo (`GET /permissoes-cargo?empresa=<id>`). Mesma autoridade da listagem de cargos.
pub async fn catalogo_permissoes(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Query(parametros): Query<Parametros>,
) -> Response {
    let quem = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    let Some(empresa) = parametros.empresa.as_deref().and_then(id_positivo) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    match banco::cargos::catalogo_permissoes(&estado.pool, quem, empresa, &estado.segredo_rls).await
    {
        Ok(Resposta::Lista(permissoes)) => {
            (StatusCode::OK, Json(de_catalogo(&permissoes))).into_response()
        }
        Ok(Resposta::SemAcesso) => StatusCode::NOT_FOUND.into_response(),
        Ok(Resposta::SemAlcance) => StatusCode::FORBIDDEN.into_response(),
        Err(_) => {
            tracing::error!(
                evento = "catalogo_permissoes",
                motivo = "banco",
                quem = quem
            );
            crate::criar_empresa::erro(StatusCode::INTERNAL_SERVER_ERROR, "interno")
        }
    }
}

/// Um cargo da empresa com permissões e versão (`GET /cargos/{cargo_id}?empresa=<id>`). Inexistente ou de outra empresa: 404.
pub async fn detalhar_cargo(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(cargo_id): Path<String>,
    Query(parametros): Query<Parametros>,
) -> Response {
    let quem = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    let (Some(cargo), Some(empresa)) = (
        id_positivo(&cargo_id),
        parametros.empresa.as_deref().and_then(id_positivo),
    ) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    match banco::cargos::detalhar_cargo(&estado.pool, quem, empresa, cargo, &estado.segredo_rls)
        .await
    {
        Ok(Detalhe::Achado(linha)) => {
            (StatusCode::OK, Json(de_cargos(&[linha]).remove(0))).into_response()
        }
        Ok(Detalhe::NaoEncontrado | Detalhe::SemAcesso) => StatusCode::NOT_FOUND.into_response(),
        Ok(Detalhe::SemAlcance) => StatusCode::FORBIDDEN.into_response(),
        Err(_) => {
            tracing::error!(evento = "detalhar_cargo", motivo = "banco", quem = quem);
            crate::criar_empresa::erro(StatusCode::INTERNAL_SERVER_ERROR, "interno")
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EntradaCargo {
    empresa: i64,
    nome: String,
    base: String,
    permissoes: Vec<String>,
}

// Sem `nivel` nem `empresa` de destino: nível e empresa são imutáveis e campo extra recusa com 400.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EntradaAlterarCargo {
    empresa: i64,
    nome: String,
    permissoes: Vec<String>,
    versao: i32,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EntradaCategoria {
    empresa: i64,
    nome: String,
}

// Renomear leva o nome que quem edita viu: sem ele o banco não detecta edição concorrente (409).
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EntradaRenomear {
    empresa: i64,
    nome: String,
    nome_visto: String,
}

pub async fn criar_cargo(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    corpo: Bytes,
) -> Response {
    let quem = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    let Some(empresa) = empresa_do_corpo(&corpo) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if let Some(resposta) =
        autoridade(&estado, quem, empresa, "gerenciar_cargo", "criar_cargo").await
    {
        return resposta;
    }
    let entrada: EntradaCargo = match serde_json::from_slice(&corpo) {
        Ok(entrada) => entrada,
        Err(_) => return crate::criar_empresa::erro(StatusCode::BAD_REQUEST, "entrada_invalida"),
    };
    let nome = match validar_nome(&entrada.nome) {
        Ok(nome) => nome,
        Err(codigo) => return crate::criar_empresa::erro(StatusCode::BAD_REQUEST, codigo),
    };
    if let Err(codigo) = validar_base(&entrada.base) {
        return crate::criar_empresa::erro(StatusCode::BAD_REQUEST, codigo);
    }
    if let Err(codigo) = validar_permissoes(&entrada.permissoes) {
        return crate::criar_empresa::erro(StatusCode::BAD_REQUEST, codigo);
    }
    let resultado = banco::cargos::criar_cargo(
        &estado.pool,
        quem,
        entrada.empresa,
        &nome,
        &entrada.base,
        &entrada.permissoes,
        &estado.segredo_rls,
    )
    .await;
    match resultado {
        Ok(cargo) => (StatusCode::CREATED, Json(json!({"id": cargo, "versao": 1}))).into_response(),
        Err(erro) => resposta_de_escrita(erro, quem, "criar_cargo"),
    }
}

pub async fn alterar_cargo(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(cargo_id): Path<String>,
    corpo: Bytes,
) -> Response {
    let quem = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    let Some(cargo) = id_positivo(&cargo_id) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Some(empresa) = empresa_do_corpo(&corpo) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if let Some(resposta) =
        autoridade(&estado, quem, empresa, "gerenciar_cargo", "alterar_cargo").await
    {
        return resposta;
    }
    let entrada: EntradaAlterarCargo = match serde_json::from_slice(&corpo) {
        Ok(entrada) => entrada,
        Err(_) => return crate::criar_empresa::erro(StatusCode::BAD_REQUEST, "entrada_invalida"),
    };
    let nome = match validar_nome(&entrada.nome) {
        Ok(nome) => nome,
        Err(codigo) => return crate::criar_empresa::erro(StatusCode::BAD_REQUEST, codigo),
    };
    if let Err(codigo) = validar_permissoes(&entrada.permissoes) {
        return crate::criar_empresa::erro(StatusCode::BAD_REQUEST, codigo);
    }
    let alteracao = banco::cargos::AlteracaoCargo {
        empresa: entrada.empresa,
        cargo,
        nome: &nome,
        permissoes: &entrada.permissoes,
        versao_lida: entrada.versao,
    };
    let resultado =
        banco::cargos::alterar_cargo(&estado.pool, quem, alteracao, &estado.segredo_rls).await;
    match resultado {
        Ok(versao) => (StatusCode::OK, Json(json!({"versao": versao}))).into_response(),
        Err(erro) => resposta_de_escrita(erro, quem, "alterar_cargo"),
    }
}

pub async fn criar_categoria(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    corpo: Bytes,
) -> Response {
    let quem = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    let Some(empresa) = empresa_do_corpo(&corpo) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if let Some(resposta) = autoridade(
        &estado,
        quem,
        empresa,
        "gerenciar_categoria_dado",
        "criar_categoria",
    )
    .await
    {
        return resposta;
    }
    let entrada: EntradaCategoria = match serde_json::from_slice(&corpo) {
        Ok(entrada) => entrada,
        Err(_) => return crate::criar_empresa::erro(StatusCode::BAD_REQUEST, "entrada_invalida"),
    };
    let nome = match validar_nome(&entrada.nome) {
        Ok(nome) => nome,
        Err(codigo) => return crate::criar_empresa::erro(StatusCode::BAD_REQUEST, codigo),
    };
    let resultado = banco::cargos::criar_categoria(
        &estado.pool,
        quem,
        entrada.empresa,
        &nome,
        &estado.segredo_rls,
    )
    .await;
    match resultado {
        Ok(categoria) => (StatusCode::CREATED, Json(json!({"id": categoria}))).into_response(),
        Err(erro) => resposta_de_escrita(erro, quem, "criar_categoria"),
    }
}

pub async fn renomear_categoria(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(categoria_id): Path<String>,
    corpo: Bytes,
) -> Response {
    let quem = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    let Some(categoria) = id_positivo(&categoria_id) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Some(empresa) = empresa_do_corpo(&corpo) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if let Some(resposta) = autoridade(
        &estado,
        quem,
        empresa,
        "gerenciar_categoria_dado",
        "renomear_categoria",
    )
    .await
    {
        return resposta;
    }
    let entrada: EntradaRenomear = match serde_json::from_slice(&corpo) {
        Ok(entrada) => entrada,
        Err(_) => return crate::criar_empresa::erro(StatusCode::BAD_REQUEST, "entrada_invalida"),
    };
    let nome = match validar_nome(&entrada.nome) {
        Ok(nome) => nome,
        Err(codigo) => return crate::criar_empresa::erro(StatusCode::BAD_REQUEST, codigo),
    };
    if entrada.nome_visto.contains('\0') {
        return crate::criar_empresa::erro(StatusCode::BAD_REQUEST, "entrada_invalida");
    }
    let resultado = banco::cargos::renomear_categoria(
        &estado.pool,
        quem,
        entrada.empresa,
        categoria,
        &nome,
        &entrada.nome_visto,
        &estado.segredo_rls,
    )
    .await;
    match resultado {
        Ok(()) => (StatusCode::OK, Json(json!({"id": categoria}))).into_response(),
        Err(erro) => resposta_de_escrita(erro, quem, "renomear_categoria"),
    }
}

// Arquivar e desarquivar levam só a empresa: qualquer outro campo recusa com 400.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EntradaArquivamento {
    empresa: i64,
}

pub async fn arquivar_categoria(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(categoria_id): Path<String>,
    corpo: Bytes,
) -> Response {
    alternar_arquivamento(
        estado,
        uri,
        session,
        categoria_id,
        corpo,
        Operacao::Arquivar,
    )
    .await
}

pub async fn desarquivar_categoria(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    Path(categoria_id): Path<String>,
    corpo: Bytes,
) -> Response {
    alternar_arquivamento(
        estado,
        uri,
        session,
        categoria_id,
        corpo,
        Operacao::Desarquivar,
    )
    .await
}

// Corpo comum de arquivar e desarquivar: sessão, id da categoria, empresa do corpo, autoridade (antes do 400), depois o banco.
#[derive(Clone, Copy)]
enum Operacao {
    Arquivar,
    Desarquivar,
}

async fn alternar_arquivamento(
    estado: EstadoWeb,
    uri: axum::http::Uri,
    session: Session,
    categoria_id: String,
    corpo: Bytes,
    operacao: Operacao,
) -> Response {
    let evento = match operacao {
        Operacao::Arquivar => "arquivar_categoria",
        Operacao::Desarquivar => "desarquivar_categoria",
    };
    let quem = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    let Some(categoria) = id_positivo(&categoria_id) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Some(empresa) = empresa_do_corpo(&corpo) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if let Some(resposta) =
        autoridade(&estado, quem, empresa, "gerenciar_categoria_dado", evento).await
    {
        return resposta;
    }
    let entrada: EntradaArquivamento = match serde_json::from_slice(&corpo) {
        Ok(entrada) => entrada,
        Err(_) => return crate::criar_empresa::erro(StatusCode::BAD_REQUEST, "entrada_invalida"),
    };
    let empresa = entrada.empresa;
    let resultado = match operacao {
        Operacao::Arquivar => {
            banco::cargos::arquivar_categoria(
                &estado.pool,
                quem,
                empresa,
                categoria,
                &estado.segredo_rls,
            )
            .await
        }
        Operacao::Desarquivar => {
            banco::cargos::desarquivar_categoria(
                &estado.pool,
                quem,
                empresa,
                categoria,
                &estado.segredo_rls,
            )
            .await
        }
    };
    match resultado {
        Ok(()) => (StatusCode::OK, Json(json!({"id": categoria}))).into_response(),
        Err(erro) => resposta_de_escrita(erro, quem, evento),
    }
}

// Empresa do corpo, antes da validação completa: a autoridade decide antes do 400 (quem não pode não aprende o formato).
// Corpo sem empresa positiva, ou que não é JSON, dá 404 para todos.
fn empresa_do_corpo(corpo: &[u8]) -> Option<i64> {
    serde_json::from_slice::<serde_json::Value>(corpo)
        .ok()?
        .get("empresa")?
        .as_i64()
        .filter(|empresa| *empresa > 0)
}

// Autoridade de escrita na empresa: `Some(resposta)` quando recusa (404, 403 ou 500), `None` quando a ação vale.
async fn autoridade(
    estado: &EstadoWeb,
    quem: i64,
    empresa: i64,
    acao: &str,
    evento: &str,
) -> Option<Response> {
    match banco::cargos::autoridade_de_escrita(
        &estado.pool,
        quem,
        empresa,
        acao,
        &estado.segredo_rls,
    )
    .await
    {
        Ok(None) => None,
        Ok(Some(recusa)) => Some(resposta_de_escrita(
            ErroEscrita::Recusado(recusa),
            quem,
            evento,
        )),
        Err(erro) => Some(resposta_de_escrita(ErroEscrita::Banco(erro), quem, evento)),
    }
}

// Tradução única das recusas de escrita: 404 e 403 sem corpo (igual ao de fora do escopo); regra com código.
fn resposta_de_escrita(erro: banco::cargos::ErroEscrita, quem: i64, evento: &str) -> Response {
    use banco::cargos::Recusa;
    match erro {
        ErroEscrita::Recusado(
            Recusa::SemAcesso | Recusa::CargoNaoEncontrado | Recusa::CategoriaNaoEncontrada,
        ) => StatusCode::NOT_FOUND.into_response(),
        ErroEscrita::Recusado(Recusa::SemAlcance) => StatusCode::FORBIDDEN.into_response(),
        ErroEscrita::Recusado(Recusa::VersaoAntiga) => {
            crate::criar_empresa::erro(StatusCode::CONFLICT, "cargo_alterado_por_outra_pessoa")
        }
        ErroEscrita::Recusado(Recusa::CategoriaDesatualizada) => {
            crate::criar_empresa::erro(StatusCode::CONFLICT, "categoria_desatualizada")
        }
        ErroEscrita::Recusado(Recusa::NomeRepetido) => {
            crate::criar_empresa::erro(StatusCode::CONFLICT, "nome_repetido")
        }
        ErroEscrita::Recusado(Recusa::NomeInvalido) => {
            crate::criar_empresa::erro(StatusCode::BAD_REQUEST, "nome_invalido")
        }
        ErroEscrita::Recusado(Recusa::PermissaoInvalida) => {
            crate::criar_empresa::erro(StatusCode::BAD_REQUEST, "permissao_invalida")
        }
        ErroEscrita::Recusado(Recusa::BaseInvalida) => {
            crate::criar_empresa::erro(StatusCode::BAD_REQUEST, "base_invalida")
        }
        ErroEscrita::Recusado(Recusa::CargoFixo) => {
            crate::criar_empresa::erro(StatusCode::BAD_REQUEST, "cargo_fixo")
        }
        ErroEscrita::Recusado(Recusa::CategoriaJaArquivada) => {
            crate::criar_empresa::erro(StatusCode::CONFLICT, "categoria_ja_arquivada")
        }
        ErroEscrita::Recusado(Recusa::CategoriaJaAtiva) => {
            crate::criar_empresa::erro(StatusCode::CONFLICT, "categoria_ja_ativa")
        }
        ErroEscrita::Recusado(Recusa::CategoriaUltimaAtiva) => {
            crate::criar_empresa::erro(StatusCode::CONFLICT, "categoria_ultima_ativa")
        }
        ErroEscrita::Banco(_) => {
            tracing::error!(evento = evento, motivo = "banco", quem = quem);
            crate::criar_empresa::erro(StatusCode::INTERNAL_SERVER_ERROR, "interno")
        }
    }
}

// Número de empresa em texto: positivo, ou `None`.
pub(crate) fn id_positivo(bruto: &str) -> Option<i64> {
    bruto
        .trim()
        .parse::<i64>()
        .ok()
        .filter(|numero| *numero > 0)
}

fn de_cargos(cargos: &[CargoLinha]) -> Vec<serde_json::Value> {
    cargos
        .iter()
        .map(|cargo| {
            serde_json::json!({
                "id": cargo.id,
                "nome": cargo.nome,
                "nivel": cargo.nivel,
                "de_base": cargo.de_base,
                "versao": cargo.versao,
                "permissoes": cargo.permissoes,
            })
        })
        .collect()
}

fn de_catalogo(permissoes: &[PermissaoCatalogo]) -> Vec<serde_json::Value> {
    permissoes
        .iter()
        .map(|permissao| {
            json!({
                "chave": permissao.chave,
                "descricao": permissao.descricao,
                "delegavel": permissao.delegavel,
            })
        })
        .collect()
}

fn de_categorias(categorias: &[CategoriaLinha]) -> Vec<serde_json::Value> {
    categorias
        .iter()
        .map(|categoria| {
            serde_json::json!({ "id": categoria.id, "nome": categoria.nome, "arquivada": categoria.arquivada })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    // Só id positivo passa: zero, negativo e texto dão 404 antes de consultar o banco.
    #[test]
    fn empresa_so_passa_com_id_positivo() {
        assert_eq!(id_positivo(" 4 "), Some(4));
        assert_eq!(id_positivo("0"), None);
        assert_eq!(id_positivo("-2"), None);
        assert_eq!(id_positivo("x"), None);
    }

    // A forma da lista de cargos traz os campos do contrato e nenhum campo de pessoa.
    #[test]
    fn forma_dos_cargos_sem_dado_de_pessoa() {
        let valor = de_cargos(&[CargoLinha {
            id: 1,
            nome: "Técnico".to_owned(),
            nivel: 3,
            de_base: true,
            versao: 2,
            permissoes: vec!["gerenciar_cargo".to_owned(), "ver".to_owned()],
        }]);
        assert_eq!(valor[0]["nome"], "Técnico");
        assert_eq!(valor[0]["versao"], 2);
        assert_eq!(
            valor[0]["permissoes"],
            serde_json::json!(["gerenciar_cargo", "ver"])
        );
        assert!(!valor[0].to_string().contains("pessoa"));
    }

    // Categoria arquivada sai marcada (`arquivada: true`); a ativa, `false`. Nunca some da lista pela forma.
    #[test]
    fn categoria_arquivada_sai_marcada() {
        let valor = de_categorias(&[
            CategoriaLinha {
                id: 1,
                nome: "Ativa".to_owned(),
                arquivada: false,
            },
            CategoriaLinha {
                id: 2,
                nome: "Antiga".to_owned(),
                arquivada: true,
            },
        ]);
        assert_eq!(valor[0]["arquivada"], false);
        assert_eq!(valor[1]["arquivada"], true);
    }

    // Cargo sem permissão vigente sai com lista vazia, não ausente nem nula.
    #[test]
    fn cargo_sem_permissao_sai_com_lista_vazia() {
        let valor = de_cargos(&[CargoLinha {
            id: 1,
            nome: "Usuário".to_owned(),
            nivel: 1,
            de_base: true,
            versao: 1,
            permissoes: Vec::new(),
        }]);
        assert_eq!(valor[0]["permissoes"], serde_json::json!([]));
    }
}
