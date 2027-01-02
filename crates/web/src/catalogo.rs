//! Catálogo mínimo, listagem paginada, árvore de sub-áreas e camadas GeoJSON (spec 020, R5/R6/R10/R16/R18).

use std::{
    collections::{BTreeSet, HashMap, HashSet},
    sync::LazyLock,
};

use axum::{
    Json,
    extract::{Path, Query, State},
    http::{HeaderMap, HeaderValue, StatusCode, Uri, header},
    response::{IntoResponse, Response},
};
use banco::ErroBanco;
use dominio::catalogo::{
    PerfilBase, SEM_DADOS, SEM_INFORMACAO, alerta_visivel, atributo_visivel, origem_para_exibicao,
    situacao_exibida, texto_ou_ausente, valor_exibido,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{Postgres, Row, Transaction, postgres::PgRow};
use tower_sessions::Session;

use crate::{EstadoWeb, SESSAO_PESSOA, resposta_login, sessao_valida};

pub const ITENS_POR_PAGINA: i64 = 25;
pub const TAMANHO_MAXIMO_BUSCA: usize = 100;
const PALETA_CAMADAS_V1: &str = include_str!("../fixtures/paleta_camadas_v1.json");

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct EstiloCamada {
    cor: String,
    preenchimento: String,
    contorno: String,
    transparencia: f64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct PaletaCamadas {
    versao: String,
    tipos: HashMap<String, EstiloCamada>,
    fallback: EstiloCamada,
}

static PALETA_CAMADAS: LazyLock<Result<PaletaCamadas, String>> =
    LazyLock::new(|| carregar_paleta(PALETA_CAMADAS_V1));

// Cor em `#rrggbb`: é o que o front põe em `border-left-color` (web/src/lib/mapa/modelo.ts). Fora desse formato a paleta
// não carrega, e o catálogo responde falha de serviço, sem mandar valor não confiável ao navegador.
fn cor_hex_valida(cor: &str) -> bool {
    cor.len() == 7 && cor.starts_with('#') && cor[1..].bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn carregar_paleta(json: &str) -> Result<PaletaCamadas, String> {
    let paleta: PaletaCamadas = serde_json::from_str(json).map_err(|erro| erro.to_string())?;
    for estilo in paleta
        .tipos
        .values()
        .chain(std::iter::once(&paleta.fallback))
    {
        for cor in [&estilo.cor, &estilo.preenchimento, &estilo.contorno] {
            if !cor_hex_valida(cor) {
                return Err(format!("cor de camada fora de #rrggbb: {cor}"));
            }
        }
    }
    Ok(paleta)
}

#[derive(Debug)]
pub(crate) enum Falha {
    NaoEncontrada,
    Servico,
}

impl From<ErroBanco> for Falha {
    fn from(erro: ErroBanco) -> Self {
        match erro {
            ErroBanco::ContextoInvalido => Self::NaoEncontrada,
            _ => Self::Servico,
        }
    }
}

impl From<sqlx::Error> for Falha {
    fn from(_: sqlx::Error) -> Self {
        Self::Servico
    }
}

pub(crate) fn resposta_falha(falha: Falha) -> Response {
    match falha {
        Falha::NaoEncontrada => nao_encontrado(),
        Falha::Servico => (StatusCode::SERVICE_UNAVAILABLE, "indisponivel").into_response(),
    }
}

pub(crate) fn nao_encontrado() -> Response {
    // Mesmo corpo e mesmo status para inexistente, fora do escopo e sem contexto (D063).
    (StatusCode::NOT_FOUND, "nao encontrado").into_response()
}

pub(crate) async fn sessao_pessoa(session: &Session, uri: &Uri) -> Result<i64, Response> {
    if !sessao_valida(session).await {
        return Err(resposta_login(uri));
    }
    match session.get::<i64>(SESSAO_PESSOA).await {
        Ok(Some(id)) if id > 0 => Ok(id),
        _ => Err(resposta_login(uri)),
    }
}

pub(crate) async fn abrir_transacao<'a>(
    estado: &'a EstadoWeb,
    pessoa: i64,
) -> Result<Transaction<'a, Postgres>, ErroBanco> {
    if estado.segredo_rls.len() != 32 {
        return Err(ErroBanco::ContextoInvalido);
    }
    let escopo = banco::escopo_da_pessoa(&estado.pool, pessoa, &estado.segredo_rls).await?;
    let mut tx = banco::transacao_com_contexto_repetivel(
        &estado.pool,
        pessoa,
        &escopo.plataforma,
        &escopo.empresas,
        &escopo.empresas_de_fazendas,
        &escopo.fazendas,
        &estado.segredo_rls,
    )
    .await?;
    sqlx::query("SET LOCAL ROLE app").execute(&mut *tx).await?;
    Ok(tx)
}

pub(crate) fn ids_validos(empresa: &str, fazenda: &str) -> Option<(i64, i64)> {
    Some((
        crate::id_url_valido(empresa)?,
        crate::id_url_valido(fazenda)?,
    ))
}

type LinhaFazenda = (i64, i64, String, Option<f64>, Option<String>);
// Linha de `fazenda_autorizada`: a de `LinhaFazenda` mais o arquivamento (true se arquivada).
type LinhaFazendaAutorizada = (
    i64,
    i64,
    String,
    Option<f64>,
    Option<String>,
    bool,
    Option<String>,
    Option<String>,
    Option<String>,
);
type LinhaAtributoCatalogo = (i64, String, bool, bool, Option<String>, Option<i64>);

struct FazendaBasica {
    id: i64,
    empresa_id: i64,
    nome: String,
    area_ha: Option<f64>,
    municipio: Option<String>,
    // Fazenda arquivada: a árvore mostra as sub-áreas arquivadas também (Django fazenda.py:205-207, R11).
    arquivada: bool,
    // Fonte e data da área (migração 0009, fase 6): ausentes ficam None, e a tela mostra "Sem informação".
    area_fonte: Option<String>,
    area_data: Option<String>,
    // Data da última atualização da linha (Django `listagem.py:228`): a criação da fazenda ou a versão vigente mais nova.
    atualizado: Option<String>,
}

async fn fazenda_autorizada(
    tx: &mut Transaction<'_, Postgres>,
    pessoa: i64,
    empresa_id: i64,
    fazenda_id: i64,
) -> Result<Option<FazendaBasica>, Falha> {
    // Fazenda visível pela fazenda inteira ou por uma sub-área concedida (Django `fazendas_das_sub_areas`). O dado da
    // fazenda inteira (raster) tem checagem própria em raster.rs, e a feição e a camada saem filtradas pela RLS.
    let alcance =
        banco::alcance_da_fazenda_na_transacao(tx, pessoa, empresa_id, fazenda_id).await?;
    if !alcance.visivel {
        return Ok(None);
    }
    let linha: Option<LinhaFazendaAutorizada> = sqlx::query_as(
        "SELECT f.id, f.empresa_id, f.nome, f.area_ha, f.municipio, f.arquivada_em IS NOT NULL, f.area_fonte, f.area_data::text,
                (GREATEST(f.criada_em, (
                    SELECT max(v.criada_em) FROM app.versao_camada v
                    WHERE v.empresa_id = f.empresa_id AND v.fazenda_id = f.id AND v.vigente
                )) AT TIME ZONE 'America/Sao_Paulo')::date::text
         FROM app.fazenda f
         WHERE f.id = $1 AND f.empresa_id = $2",
    )
    .bind(fazenda_id)
    .bind(empresa_id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some((
        id,
        empresa_id,
        nome,
        area_ha,
        municipio,
        arquivada,
        area_fonte,
        area_data,
        atualizado,
    )) = linha
    else {
        return Ok(None);
    };
    // Área, fonte e data só com `ver` na fazenda inteira (Django `areas_das_fazendas`): quem vê só a sub-área recebe "Sem dados".
    let fazenda_inteira = alcance.inteira;
    // A data de atualização cruza versões de todas as sub-áreas: quem só alcança uma sub-área não a recebe (sem vazar a versão alheia).
    let (area_ha, area_fonte, area_data, atualizado) = if fazenda_inteira {
        (area_ha, area_fonte, area_data, atualizado)
    } else {
        (None, None, None, None)
    };
    Ok(Some(FazendaBasica {
        id,
        empresa_id,
        nome,
        area_ha,
        municipio,
        arquivada,
        area_fonte,
        area_data,
        atualizado,
    }))
}

pub(crate) async fn fazenda_tem_acesso(
    tx: &mut Transaction<'_, Postgres>,
    pessoa: i64,
    empresa_id: i64,
    fazenda_id: i64,
) -> Result<bool, Falha> {
    Ok(fazenda_autorizada(tx, pessoa, empresa_id, fazenda_id)
        .await?
        .is_some())
}

fn escapar_like(texto: &str) -> String {
    let mut saida = String::with_capacity(texto.len());
    for caractere in texto.chars() {
        if matches!(caractere, '\\' | '%' | '_') {
            saida.push('\\');
        }
        saida.push(caractere);
    }
    saida
}

/// Busca validada como `territorio/listagem.py:151-155`: sem NUL, no máximo 100 caracteres,
/// espaço aparado; ausência ou valor vazio vira busca vazia.
pub fn texto_da_busca(bruto: Option<&str>) -> String {
    let Some(bruto) = bruto else {
        return String::new();
    };
    let sem_nul: String = bruto.chars().filter(|c| *c != '\0').collect();
    sem_nul
        .chars()
        .take(TAMANHO_MAXIMO_BUSCA)
        .collect::<String>()
        .trim()
        .to_owned()
}

/// Página inválida cai em página servível: não numérica vira 1; zero/negativa ou além do fim vão
/// para a última página (como `Paginator.get_page` medido em `test_listagem.py:420-432`).
pub fn pagina_servivel(pedida: Option<&str>, total_paginas: i64) -> i64 {
    let total = total_paginas.max(1);
    match pedida.map(str::trim) {
        None | Some("") => 1,
        Some(texto) => match texto.parse::<i64>() {
            Ok(numero) if numero <= 0 => total,
            Ok(numero) if numero > total => total,
            Ok(numero) => numero,
            Err(_) => 1,
        },
    }
}

fn formatar_area(valor: f64) -> String {
    if valor.is_finite() && valor.fract() == 0.0 {
        format!("{} ha", valor as i64)
    } else {
        format!("{valor} ha")
    }
}

#[derive(Debug, Deserialize, Default)]
pub struct ConsultaListagem {
    busca: Option<String>,
    pagina: Option<String>,
    empresa_id: Option<String>,
}

pub async fn listar_fazendas(
    State(estado): State<EstadoWeb>,
    session: Session,
    uri: Uri,
    Query(consulta): Query<ConsultaListagem>,
) -> Response {
    let pessoa = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    match listar_fazendas_impl(&estado, pessoa, consulta).await {
        Ok(resposta) => resposta,
        Err(falha) => resposta_falha(falha),
    }
}

/// Ações de cadastro da fazenda, com a mesma decisão de `app.autorizado` no alvo fazenda (spec 022).
#[derive(Serialize, Debug, Default, PartialEq, Eq)]
pub(crate) struct MenuDaFazenda {
    renomear_fazenda: bool,
    nova_sub_area: bool,
    lancar_matricula: bool,
    tornar_revisao_vigente: bool,
    camadas_pendentes: bool,
    arquivar: bool,
}

#[derive(Serialize, Debug, PartialEq)]
pub(crate) struct FazendaDoEscopo {
    id: i64,
    nome: String,
    municipio: Option<String>,
    menu: MenuDaFazenda,
}

/// Itens de menu que a pessoa vê nesta empresa (spec 021, aditivo). `pessoas` vem de `app.alcance_pessoas`, a mesma
/// checagem da lista de pessoas (qualquer ação de pessoas em qualquer escopo). `cargos` e `categorias` vêm de
/// `app.autorizado_empresa_inteira` (0021): só concessão da empresa inteira; concessão de fazenda esconde o item.
/// As ações de cadastro (022) vêm de `app.autorizado` no alvo: empresa inteira para nova fazenda, editar e cartório.
#[derive(Serialize, Debug, Default, PartialEq, Eq)]
pub(crate) struct MenuDaEmpresa {
    pessoas: bool,
    cargos: bool,
    categorias: bool,
    nova_fazenda: bool,
    editar_empresa: bool,
    novo_cartorio: bool,
    arquivar: bool,
}

#[derive(Serialize, Debug, PartialEq)]
pub(crate) struct EmpresaDoEscopo {
    id: i64,
    nome: String,
    menu: MenuDaEmpresa,
    fazendas: Vec<FazendaDoEscopo>,
}

// Linha de empresa com a fazenda ao lado (LEFT JOIN) e as flags de menu da empresa: fazenda `None` é empresa sem
// fazenda visível. Struct com `FromRow` (13 flags não cabem no limite de 16 campos da tupla do sqlx).
#[derive(sqlx::FromRow)]
struct LinhaEscopo {
    empresa_id: i64,
    empresa_nome: String,
    fazenda_id: Option<i64>,
    fazenda_nome: Option<String>,
    municipio: Option<String>,
    pessoas: bool,
    cargos: bool,
    categorias: bool,
    nova_fazenda: bool,
    editar_empresa: bool,
    novo_cartorio: bool,
    renomear_fazenda: bool,
    nova_sub_area: bool,
    lancar_matricula: bool,
    tornar_revisao_vigente: bool,
    camadas_pendentes: bool,
    arquivar_empresa: bool,
    arquivar_fazenda: bool,
}

/// Seletor de escopo (R11, P4): empresas e fazendas que a pessoa enxerga, pela RLS de `app.empresa` e `app.fazenda`.
/// A busca do seletor filtra no navegador sobre esta lista já permitida; o servidor não recebe busca.
// Sem paginação e sem teto, como o Django (`servidor/projeto/escopo.py::seletor_da_pessoa`, lista inteira).
pub async fn escopo(State(estado): State<EstadoWeb>, session: Session, uri: Uri) -> Response {
    let pessoa = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    match escopo_impl(&estado, pessoa).await {
        Ok(resposta) => resposta,
        Err(falha) => resposta_falha(falha),
    }
}

async fn escopo_impl(estado: &EstadoWeb, pessoa: i64) -> Result<Response, Falha> {
    let mut tx = abrir_transacao(estado, pessoa).await?;
    let linhas: Vec<LinhaEscopo> = sqlx::query_as(
        "SELECT e.id AS empresa_id, e.nome AS empresa_nome, f.id AS fazenda_id, f.nome AS fazenda_nome,
                f.municipio AS municipio, app.alcance_pessoas(e.id) AS pessoas,
                app.autorizado_empresa_inteira(e.id, 'gerenciar_cargo') AS cargos,
                app.autorizado_empresa_inteira(e.id, 'gerenciar_categoria_dado') AS categorias,
                app.autorizado(e.id, NULL, NULL, 'criar_fazenda') AS nova_fazenda,
                app.autorizado(e.id, NULL, NULL, 'renomear') AS editar_empresa,
                app.autorizado(e.id, NULL, NULL, 'lancar_matricula') AS novo_cartorio,
                CASE WHEN f.id IS NOT NULL THEN app.autorizado(e.id, f.id, NULL, 'renomear') ELSE false END AS renomear_fazenda,
                CASE WHEN f.id IS NOT NULL THEN app.autorizado(e.id, f.id, NULL, 'criar_sub_area') ELSE false END AS nova_sub_area,
                CASE WHEN f.id IS NOT NULL THEN app.autorizado(e.id, f.id, NULL, 'lancar_matricula') ELSE false END AS lancar_matricula,
                CASE WHEN f.id IS NOT NULL THEN app.autorizado(e.id, f.id, NULL, 'tornar_revisao_vigente') ELSE false END AS tornar_revisao_vigente,
                CASE WHEN f.id IS NOT NULL THEN app.autorizado(e.id, f.id, NULL, 'publicar_camada') ELSE false END AS camadas_pendentes,
                app.autorizado(e.id, NULL, NULL, 'arquivar') AS arquivar_empresa,
                CASE WHEN f.id IS NOT NULL THEN app.autorizado(e.id, f.id, NULL, 'arquivar') ELSE false END AS arquivar_fazenda
         FROM app.empresa e
         LEFT JOIN app.fazenda f ON f.empresa_id = e.id AND f.arquivada_em IS NULL
         WHERE e.arquivada_em IS NULL
         ORDER BY e.nome, e.id, f.nome, f.id",
    )
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(crate::marcar_resposta_privada(
        axum::Json(json!({ "empresas": agrupar_escopo(linhas) })).into_response(),
    ))
}

// Linhas ordenadas por empresa: empresas iguais ficam seguidas, então um passe basta.
fn agrupar_escopo(linhas: Vec<LinhaEscopo>) -> Vec<EmpresaDoEscopo> {
    let mut empresas: Vec<EmpresaDoEscopo> = Vec::new();
    for linha in linhas {
        if empresas
            .last()
            .is_none_or(|ultima| ultima.id != linha.empresa_id)
        {
            empresas.push(EmpresaDoEscopo {
                id: linha.empresa_id,
                nome: linha.empresa_nome,
                menu: MenuDaEmpresa {
                    pessoas: linha.pessoas,
                    cargos: linha.cargos,
                    categorias: linha.categorias,
                    nova_fazenda: linha.nova_fazenda,
                    editar_empresa: linha.editar_empresa,
                    novo_cartorio: linha.novo_cartorio,
                    arquivar: linha.arquivar_empresa,
                },
                fazendas: Vec::new(),
            });
        }
        if let (Some(id), Some(nome), Some(ultima)) =
            (linha.fazenda_id, linha.fazenda_nome, empresas.last_mut())
        {
            ultima.fazendas.push(FazendaDoEscopo {
                id,
                nome,
                municipio: linha.municipio,
                menu: MenuDaFazenda {
                    renomear_fazenda: linha.renomear_fazenda,
                    nova_sub_area: linha.nova_sub_area,
                    lancar_matricula: linha.lancar_matricula,
                    tornar_revisao_vigente: linha.tornar_revisao_vigente,
                    camadas_pendentes: linha.camadas_pendentes,
                    arquivar: linha.arquivar_fazenda,
                },
            });
        }
    }
    empresas
}

#[cfg(test)]
mod agrupar_escopo_tests {
    use super::{EmpresaDoEscopo, FazendaDoEscopo, LinhaEscopo, MenuDaEmpresa, agrupar_escopo};

    fn linha(e: i64, en: &str, f: Option<i64>, fnome: Option<&str>) -> LinhaEscopo {
        LinhaEscopo {
            empresa_id: e,
            empresa_nome: en.to_owned(),
            fazenda_id: f,
            fazenda_nome: fnome.map(str::to_owned),
            municipio: None,
            pessoas: false,
            cargos: false,
            categorias: false,
            nova_fazenda: false,
            editar_empresa: false,
            novo_cartorio: false,
            renomear_fazenda: false,
            nova_sub_area: false,
            lancar_matricula: false,
            tornar_revisao_vigente: false,
            camadas_pendentes: false,
            arquivar_empresa: false,
            arquivar_fazenda: false,
        }
    }

    fn linha_com_menu(
        e: i64,
        en: &str,
        f: Option<i64>,
        fnome: Option<&str>,
        pessoas: bool,
        cargos: bool,
        categorias: bool,
    ) -> LinhaEscopo {
        let mut linha = linha(e, en, f, fnome);
        linha.pessoas = pessoas;
        linha.cargos = cargos;
        linha.categorias = categorias;
        linha
    }

    // Cada flag de menu sai do banco pela linha da empresa: a da primeira linha vale para o grupo inteiro.
    #[test]
    fn flags_de_menu_seguem_a_linha_da_empresa() {
        let grupos = agrupar_escopo(vec![
            linha_com_menu(
                10,
                "Empresa A",
                Some(20),
                Some("Fazenda A"),
                true,
                false,
                true,
            ),
            linha_com_menu(
                10,
                "Empresa A",
                Some(21),
                Some("Fazenda B"),
                true,
                false,
                true,
            ),
            linha_com_menu(11, "Empresa B", None, None, false, true, false),
        ]);
        assert_eq!(
            grupos[0].menu,
            MenuDaEmpresa {
                pessoas: true,
                cargos: false,
                categorias: true,
                nova_fazenda: false,
                editar_empresa: false,
                novo_cartorio: false,
                arquivar: false
            }
        );
        assert_eq!(
            grupos[1].menu,
            MenuDaEmpresa {
                pessoas: false,
                cargos: true,
                categorias: false,
                nova_fazenda: false,
                editar_empresa: false,
                novo_cartorio: false,
                arquivar: false
            }
        );
    }

    // Negativo: sem nenhuma flag, o menu da empresa vem tudo falso, nunca ausente.
    #[test]
    fn sem_flag_o_menu_vem_tudo_falso() {
        let grupos = agrupar_escopo(vec![linha(12, "Empresa Vazia", None, None)]);
        assert_eq!(grupos[0].menu, MenuDaEmpresa::default());
    }

    #[test]
    fn agrupa_fazendas_sob_a_empresa_na_ordem_recebida() {
        let grupos = agrupar_escopo(vec![
            linha(10, "Empresa A", Some(20), Some("Fazenda A")),
            linha(10, "Empresa A", Some(21), Some("Fazenda B")),
            linha(11, "Empresa B", Some(22), Some("Fazenda C")),
        ]);
        assert_eq!(grupos.len(), 2);
        assert_eq!(grupos[0].fazendas.len(), 2);
        assert_eq!(grupos[1].fazendas[0].id, 22);
    }

    #[test]
    fn empresa_sem_fazenda_visivel_fica_com_lista_vazia() {
        let grupos = agrupar_escopo(vec![linha(12, "Empresa Vazia", None, None)]);
        assert_eq!(
            grupos,
            vec![EmpresaDoEscopo {
                id: 12,
                nome: "Empresa Vazia".to_owned(),
                menu: MenuDaEmpresa::default(),
                fazendas: Vec::<FazendaDoEscopo>::new(),
            }]
        );
    }

    #[test]
    fn sem_linhas_nao_ha_empresa() {
        assert!(agrupar_escopo(Vec::new()).is_empty());
    }

    #[test]
    fn fazenda_com_nome_ausente_nao_entra_na_lista() {
        let grupos = agrupar_escopo(vec![linha(10, "Empresa A", Some(20), None)]);
        assert!(grupos[0].fazendas.is_empty());
    }
}

#[derive(Debug, Deserialize, Default)]
pub struct ConsultaPagina {
    pagina: Option<String>,
}

/// Lista de arquivadas (D093 item 3): empresas e fazendas arquivadas que a pessoa alcançava, paginadas em 25 no
/// banco, na ordem do Django (empresas por nome e depois fazendas por nome). Só quem tem `ver` nas linhas lê pela RLS;
/// "Desarquivar" só quando o servidor confirma `desarquivar` no alvo e o ancestral não está arquivado.
pub async fn arquivadas_dados(
    State(estado): State<EstadoWeb>,
    session: Session,
    uri: Uri,
    Query(consulta): Query<ConsultaPagina>,
) -> Response {
    let pessoa = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    match arquivadas_impl(&estado, pessoa, consulta.pagina.as_deref()).await {
        Ok(resposta) => resposta,
        Err(falha) => resposta_falha(falha),
    }
}

async fn arquivadas_impl(
    estado: &EstadoWeb,
    pessoa: i64,
    pagina_pedida: Option<&str>,
) -> Result<Response, Falha> {
    let mut tx = abrir_transacao(estado, pessoa).await?;
    let total: i64 = sqlx::query_scalar(
        "SELECT (SELECT count(*) FROM app.empresa WHERE arquivada_em IS NOT NULL)
              + (SELECT count(*) FROM app.fazenda WHERE arquivada_em IS NOT NULL)",
    )
    .fetch_one(&mut *tx)
    .await?;
    let total_paginas = (total + ITENS_POR_PAGINA - 1) / ITENS_POR_PAGINA;
    let pagina = pagina_servivel(pagina_pedida, total_paginas);
    let linhas: Vec<(String, i64, String, i64, Option<i64>, bool)> = sqlx::query_as(
        "SELECT tipo, id, nome, empresa_id, fazenda_id, pode_desarquivar FROM (
             SELECT 0 AS ordem, 'Empresa'::text AS tipo, e.id, e.nome, e.id AS empresa_id,
                    NULL::bigint AS fazenda_id,
                    app.autorizado(e.id, NULL, NULL, 'desarquivar') AS pode_desarquivar
               FROM app.empresa e
              WHERE e.arquivada_em IS NOT NULL
             UNION ALL
             SELECT 1, 'Fazenda', f.id, f.nome, f.empresa_id, f.id,
                    app.autorizado(f.empresa_id, f.id, NULL, 'desarquivar')
                    AND NOT EXISTS (
                        SELECT 1 FROM app.empresa e
                         WHERE e.id = f.empresa_id AND e.arquivada_em IS NOT NULL
                    )
               FROM app.fazenda f
              WHERE f.arquivada_em IS NOT NULL
         ) lista
         ORDER BY ordem, app.normalizar_texto(nome), id
         LIMIT $1 OFFSET $2",
    )
    .bind(ITENS_POR_PAGINA)
    .bind((pagina - 1) * ITENS_POR_PAGINA)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let itens: Vec<Value> = linhas
        .into_iter()
        .map(
            |(tipo, id, nome, empresa_id, fazenda_id, pode_desarquivar)| {
                json!({
                    "id": id,
                    "tipo": tipo,
                    "nome": nome,
                    "empresa_id": empresa_id,
                    "fazenda_id": fazenda_id,
                    "pode_desarquivar": pode_desarquivar,
                })
            },
        )
        .collect();
    Ok(crate::marcar_resposta_privada(
        Json(json!({
            "pagina": pagina,
            "itens_por_pagina": ITENS_POR_PAGINA,
            "total": total,
            "itens": itens,
        }))
        .into_response(),
    ))
}

async fn contar_fazendas(
    tx: &mut Transaction<'_, Postgres>,
    empresa_id: Option<i64>,
    padrao: &str,
) -> Result<(i64, i64), sqlx::Error> {
    sqlx::query_as(
        r#"SELECT count(*)::bigint,
                  count(*) FILTER (WHERE $2 = ''
                      OR app.normalizar_texto(nome) LIKE '%' || app.normalizar_texto($2) || '%' ESCAPE E'\\'
                      OR app.normalizar_texto(COALESCE(municipio, '')) LIKE '%' || app.normalizar_texto($2) || '%' ESCAPE E'\\')::bigint
           FROM app.fazenda WHERE ($1::bigint IS NULL OR empresa_id = $1) AND arquivada_em IS NULL"#,
    )
    .bind(empresa_id)
    .bind(padrao)
    .fetch_one(&mut **tx)
    .await
}

async fn pagina_de_fazendas(
    tx: &mut Transaction<'_, Postgres>,
    empresa_id: Option<i64>,
    padrao: &str,
    pagina: i64,
) -> Result<Vec<LinhaFazenda>, sqlx::Error> {
    sqlx::query_as(
        r#"SELECT id, empresa_id, nome, area_ha, municipio FROM app.fazenda
           WHERE ($1::bigint IS NULL OR empresa_id = $1)
             AND arquivada_em IS NULL
             AND ($2 = ''
                  OR app.normalizar_texto(nome) LIKE '%' || app.normalizar_texto($2) || '%' ESCAPE E'\\'
                  OR app.normalizar_texto(COALESCE(municipio, '')) LIKE '%' || app.normalizar_texto($2) || '%' ESCAPE E'\\')
           ORDER BY app.normalizar_texto(nome), id
           LIMIT $3 OFFSET $4"#,
    )
    .bind(empresa_id)
    .bind(padrao)
    .bind(ITENS_POR_PAGINA)
    .bind((pagina - 1) * ITENS_POR_PAGINA)
    .fetch_all(&mut **tx)
    .await
}

fn resposta_listagem(
    total: i64,
    total_filtrado: i64,
    pagina: i64,
    linhas: Vec<LinhaFazenda>,
) -> Response {
    let itens: Vec<Value> = linhas
        .into_iter()
        .map(|(id, empresa_id, nome, area_ha, municipio)| {
            let area = area_ha
                .map(formatar_area)
                .unwrap_or_else(|| SEM_DADOS.to_owned());
            json!({
                "id": id,
                "empresa_id": empresa_id,
                "nome": nome,
                "municipio": municipio,
                "area_ha": area_ha,
                "area": area,
            })
        })
        .collect();
    Json(json!({
        "pagina": pagina,
        "itens_por_pagina": ITENS_POR_PAGINA,
        "total": total,
        "total_filtrado": total_filtrado,
        "itens": itens,
    }))
    .into_response()
}

// Área só com `ver` na fazenda inteira (Django `areas_das_fazendas`): uma consulta para a página, sem consulta por linha.
// Mesma chamada de `app.autorizado` que `pode_na_transacao` (sub-área NULL, nível 0), sobre o lote.
async fn fazendas_com_area_visivel(
    tx: &mut Transaction<'_, Postgres>,
    pessoa: i64,
    ids: &[i64],
) -> Result<HashSet<i64>, sqlx::Error> {
    let visiveis: Vec<(i64,)> = sqlx::query_as(
        "SELECT f.id FROM app.fazenda f
         WHERE f.id = ANY($1)
           AND app.autorizado(f.empresa_id, f.id, NULL, 'ver', NULL, 0)
           AND COALESCE((SELECT c.pessoa_id = $2 FROM app.contexto() c), false)",
    )
    .bind(ids)
    .bind(pessoa)
    .fetch_all(&mut **tx)
    .await?;
    Ok(visiveis.into_iter().map(|(id,)| id).collect())
}

async fn listar_fazendas_impl(
    estado: &EstadoWeb,
    pessoa: i64,
    consulta: ConsultaListagem,
) -> Result<Response, Falha> {
    let mut tx = abrir_transacao(estado, pessoa).await?;
    let empresa_id = consulta
        .empresa_id
        .as_deref()
        .and_then(crate::id_url_valido);
    let padrao = escapar_like(&texto_da_busca(consulta.busca.as_deref()));
    let (total, total_filtrado) = contar_fazendas(&mut tx, empresa_id, &padrao).await?;
    let total_paginas = (total_filtrado + ITENS_POR_PAGINA - 1) / ITENS_POR_PAGINA;
    let pagina = pagina_servivel(consulta.pagina.as_deref(), total_paginas);
    let mut linhas = pagina_de_fazendas(&mut tx, empresa_id, &padrao, pagina).await?;
    let ids: Vec<i64> = linhas.iter().map(|linha| linha.0).collect();
    let com_area = fazendas_com_area_visivel(&mut tx, pessoa, &ids).await?;
    for linha in &mut linhas {
        if !com_area.contains(&linha.0) {
            linha.3 = None;
        }
    }
    tx.commit().await?;
    Ok(crate::marcar_resposta_privada(resposta_listagem(
        total,
        total_filtrado,
        pagina,
        linhas,
    )))
}

pub async fn arvore_de_subareas(
    State(estado): State<EstadoWeb>,
    session: Session,
    uri: Uri,
    Path((empresa, fazenda)): Path<(String, String)>,
) -> Response {
    let pessoa = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    match arvore_impl(&estado, pessoa, &empresa, &fazenda).await {
        Ok(resposta) => resposta,
        Err(falha) => resposta_falha(falha),
    }
}

/// Painel "Arquivadas" da Divisão (Django fazenda.py:105-115): sub-áreas arquivadas visíveis da fazenda ativa;
/// "Desarquivar" só para quem pode e quando o pai não segue arquivado na lista visível.
async fn subareas_arquivadas_da_fazenda(
    tx: &mut Transaction<'_, Postgres>,
    empresa_id: i64,
    fazenda_id: i64,
) -> Result<Vec<Value>, sqlx::Error> {
    let linhas: Vec<(i64, String, Option<i64>, bool)> = sqlx::query_as(
        "SELECT s.id, s.nome, s.pai_id, app.autorizado(s.empresa_id, s.fazenda_id, s.id, 'desarquivar')
           FROM app.sub_area s
          WHERE s.empresa_id = $1 AND s.fazenda_id = $2
            AND s.arquivada_em IS NOT NULL AND s.nivel <= 3
          ORDER BY s.nivel, app.normalizar_texto(s.nome), s.id",
    )
    .bind(empresa_id)
    .bind(fazenda_id)
    .fetch_all(&mut **tx)
    .await?;
    let ids: HashSet<i64> = linhas.iter().map(|linha| linha.0).collect();
    Ok(linhas
        .into_iter()
        .map(|(id, nome, pai_id, pode)| {
            json!({
                "id": id,
                "nome": nome,
                "pode_desarquivar": pode && !pai_id.is_some_and(|pai| ids.contains(&pai)),
            })
        })
        .collect())
}

async fn arvore_impl(
    estado: &EstadoWeb,
    pessoa: i64,
    empresa: &str,
    fazenda: &str,
) -> Result<Response, Falha> {
    let Some((empresa_id, fazenda_id)) = ids_validos(empresa, fazenda) else {
        return Ok(nao_encontrado());
    };
    let mut tx = abrir_transacao(estado, pessoa).await?;
    let Some(fazenda) = fazenda_autorizada(&mut tx, pessoa, empresa_id, fazenda_id).await? else {
        return Ok(nao_encontrado());
    };
    // Sub-áreas arquivadas só aparecem quando a própria fazenda está arquivada (Django `arquivadas=None if arquivada else False`).
    let mostrar_arquivadas = fazenda.arquivada;
    let linhas: Vec<(i64, Option<i64>, String, i32)> = sqlx::query_as(
        "WITH RECURSIVE arvore AS (
             -- Raiz da árvore: sem pai, ou com pai que a RLS não mostra (sub-área concedida sem o ancestral).
             -- Django `sub_areas_da_fazenda`: a sub-área sem pai na lista vira raiz. O pai arquivado conta como visível.
             SELECT s.id, s.pai_id, s.nome, s.nivel
             FROM app.sub_area s
             WHERE s.empresa_id = $1 AND s.fazenda_id = $2 AND ($3 OR s.arquivada_em IS NULL)
               AND s.nivel <= 3 AND (s.pai_id IS NULL OR NOT EXISTS (
                   SELECT 1 FROM app.sub_area p
                   WHERE p.empresa_id = s.empresa_id AND p.fazenda_id = s.fazenda_id AND p.id = s.pai_id
               ))
             UNION ALL
             SELECT s.id, s.pai_id, s.nome, s.nivel
             FROM app.sub_area s
             JOIN arvore a ON s.pai_id = a.id AND s.empresa_id = $1 AND s.fazenda_id = $2
             WHERE a.nivel < 3 AND ($3 OR s.arquivada_em IS NULL)
         )
         -- Pai fora da árvore (raiz da visão da pessoa) sai como nulo: `montar_arvore` o trata como raiz.
         SELECT a.id, CASE WHEN EXISTS (SELECT 1 FROM arvore p WHERE p.id = a.pai_id) THEN a.pai_id END, a.nome, a.nivel
         FROM arvore a
         ORDER BY a.nivel, app.normalizar_texto(a.nome), a.id",
    )
    .bind(empresa_id)
    .bind(fazenda_id)
    .bind(mostrar_arquivadas)
    .fetch_all(&mut *tx)
    .await?;
    let arvore = montar_arvore(&linhas);
    let arquivadas: Vec<Value> = if mostrar_arquivadas {
        Vec::new()
    } else {
        subareas_arquivadas_da_fazenda(&mut tx, empresa_id, fazenda_id).await?
    };
    // Subtítulo da Divisão (Django `fazenda.py:130`): quantas sub-áreas são de nível 1 e o nome configurado do nível.
    let quantidade_nivel_um = linhas.iter().filter(|linha| linha.3 == 1).count();
    let nome_nivel_um = crate::subarea::nome_do_nivel(&mut tx, empresa_id, 1).await?;
    tx.commit().await?;
    Ok(crate::marcar_resposta_privada(
        Json(json!({
            "fazenda_id": fazenda_id,
            "niveis_maximos": 3,
            "nome_nivel_um": nome_nivel_um,
            "quantidade_nivel_um": quantidade_nivel_um,
            "arvore": arvore,
            "arquivadas": arquivadas,
        }))
        .into_response(),
    ))
}

pub(crate) type LinhaArvore = (i64, Option<i64>, String, i32);
type FilhosPorPai<'a> = HashMap<Option<i64>, Vec<&'a LinhaArvore>>;

pub(crate) fn montar_arvore(linhas: &[LinhaArvore]) -> Vec<Value> {
    let mut por_pai: FilhosPorPai<'_> = HashMap::new();
    for linha in linhas {
        por_pai.entry(linha.1).or_default().push(linha);
    }
    montar_filhos(&por_pai, None)
}

fn montar_filhos(por_pai: &FilhosPorPai<'_>, pai: Option<i64>) -> Vec<Value> {
    por_pai
        .get(&pai)
        .map(|filhos| {
            filhos
                .iter()
                .map(|linha| {
                    json!({
                        "id": linha.0,
                        "nome": linha.2,
                        "nivel": linha.3,
                        "filhos": montar_filhos(por_pai, Some(linha.0)),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

struct PerfilEfetivo {
    perfil: PerfilBase,
    categorias: Vec<String>,
}

struct Vinculo {
    base: Option<PerfilBase>,
    categorias: Vec<String>,
    sub_area_id: Option<i64>,
}

struct PerfisEfetivos {
    vinculos: Vec<Vinculo>,
    pais: HashMap<i64, Option<i64>>,
}

impl PerfisEfetivos {
    /// Mesmo alcance de app.autorizado: concessão de fazenda (sub_area_id NULL) cobre todas as
    /// sub-áreas; concessão local cobre a própria sub-área e as descendentes.
    fn alcanca(&self, concessao: Option<i64>, alvo: Option<i64>) -> bool {
        match (concessao, alvo) {
            (None, _) => true,
            (Some(_), None) => false,
            (Some(concessao), Some(alvo)) => {
                let mut visitados = BTreeSet::new();
                let mut atual = Some(alvo);
                while let Some(id) = atual {
                    if !visitados.insert(id) {
                        break;
                    }
                    if id == concessao {
                        return true;
                    }
                    atual = self.pais.get(&id).copied().flatten();
                }
                false
            }
        }
    }

    fn para(&self, sub_area_id: Option<i64>) -> PerfilEfetivo {
        let mut perfil = PerfilBase::Usuario;
        let mut categorias = BTreeSet::new();
        for vinculo in &self.vinculos {
            if !self.alcanca(vinculo.sub_area_id, sub_area_id) {
                continue;
            }
            if let Some(candidato) = vinculo.base
                && candidato.prioridade() > perfil.prioridade()
            {
                perfil = candidato;
            }
            categorias.extend(vinculo.categorias.iter().cloned());
        }
        PerfilEfetivo {
            perfil,
            categorias: categorias.into_iter().collect(),
        }
    }
}

async fn perfis_efetivos(
    tx: &mut Transaction<'_, Postgres>,
    pessoa: i64,
    empresa_id: i64,
    fazenda_id: i64,
) -> Result<PerfisEfetivos, Falha> {
    let de_plataforma: bool = sqlx::query_scalar("SELECT app.administrador_de_plataforma($1)")
        .bind(pessoa)
        .fetch_one(&mut **tx)
        .await?;
    if de_plataforma {
        // Administrador de plataforma lê todos os atributos, como servidor/catalogo/atributos.py (Django).
        return Ok(PerfisEfetivos {
            vinculos: vec![Vinculo {
                base: Some(PerfilBase::Administrador),
                categorias: Vec::new(),
                sub_area_id: None,
            }],
            pais: HashMap::new(),
        });
    }
    let linhas: Vec<(String, Vec<String>, Option<i64>)> = sqlx::query_as(
        "SELECT base, categorias, sub_area_id FROM app.vinculos_com_base($1, statement_timestamp())
         WHERE empresa_id = $2 AND (fazenda_id = $3 OR fazenda_id IS NULL)",
    )
    .bind(pessoa)
    .bind(empresa_id)
    .bind(fazenda_id)
    .fetch_all(&mut **tx)
    .await?;
    let pais: HashMap<i64, Option<i64>> = if linhas.iter().any(|(_, _, sub)| sub.is_some()) {
        let arvore: Vec<(i64, Option<i64>)> = sqlx::query_as(
            "SELECT id, pai_id FROM app.sub_area WHERE empresa_id = $1 AND fazenda_id = $2",
        )
        .bind(empresa_id)
        .bind(fazenda_id)
        .fetch_all(&mut **tx)
        .await?;
        arvore.into_iter().collect()
    } else {
        HashMap::new()
    };
    let vinculos = linhas
        .into_iter()
        .map(|(base, categorias, sub_area_id)| Vinculo {
            base: PerfilBase::de_texto(&base),
            categorias,
            sub_area_id,
        })
        .collect();
    Ok(PerfisEfetivos { vinculos, pais })
}

pub async fn catalogo_da_fazenda(
    State(estado): State<EstadoWeb>,
    session: Session,
    uri: Uri,
    Path((empresa, fazenda)): Path<(String, String)>,
) -> Response {
    let pessoa = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    match catalogo_impl(&estado, pessoa, &empresa, &fazenda).await {
        Ok(resposta) => resposta,
        Err(falha) => resposta_falha(falha),
    }
}

// Camada com tipos de geometria, a versão vigente mais recente (número, data e nome de quem enviou, nulos quando ausentes).
type LinhaCamadaCatalogo = (
    i64,
    String,
    i32,
    i64,
    Vec<String>,
    Option<i32>,
    Option<String>,
    Option<String>,
    String,
);

async fn camadas_do_catalogo(
    tx: &mut Transaction<'_, Postgres>,
    empresa_id: i64,
    fazenda_id: i64,
) -> Result<Vec<LinhaCamadaCatalogo>, sqlx::Error> {
    // A versão mostrada é a de maior número entre as vigentes da camada (uma por camada, sem duplicar a linha).
    // A data sai no fuso de `servidor/projeto/settings.py` (TIME_ZONE), como o Django mostra. Quem enviou é o nome da
    // pessoa em `app.pessoa`: o papel `app` lê só `nome` (GRANT da migração 0009), sem RLS na tabela.
    sqlx::query_as(
        "SELECT c.id, c.nome, c.ordem, count(f.id)::bigint,
                COALESCE(
                    array_agg(DISTINCT ST_GeometryType(f.geometria))
                        FILTER (WHERE f.id IS NOT NULL),
                    ARRAY[]::text[]
                ) AS tipos_geometria,
                ult.numero, ult.enviada_em, ult.enviada_por,
                COALESCE(app.grupo_da_camada(c.id), 'Sem informação') AS grupo
         FROM app.camada c
         JOIN app.versao_camada v
           ON v.empresa_id = c.empresa_id AND v.fazenda_id = c.fazenda_id
          AND v.camada_id = c.id AND v.vigente
         LEFT JOIN app.feicao f
           ON f.empresa_id = v.empresa_id AND f.fazenda_id = v.fazenda_id AND f.versao_id = v.id
         LEFT JOIN LATERAL (
            SELECT u.numero,
                   (u.criada_em AT TIME ZONE 'America/Sao_Paulo')::date::text AS enviada_em,
                   NULLIF(btrim(p.nome), '') AS enviada_por
            FROM app.versao_camada u
            LEFT JOIN app.pessoa p ON p.id = u.autor_envio_pessoa_id
            WHERE u.empresa_id = c.empresa_id AND u.fazenda_id = c.fazenda_id
              AND u.camada_id = c.id AND u.vigente
            ORDER BY u.numero DESC NULLS LAST, u.id DESC
            LIMIT 1
         ) ult ON true
         WHERE c.empresa_id = $1 AND c.fazenda_id = $2
         GROUP BY c.id, c.nome, c.ordem, ult.numero, ult.enviada_em, ult.enviada_por
         ORDER BY c.ordem, c.id",
    )
    .bind(empresa_id)
    .bind(fazenda_id)
    .fetch_all(&mut **tx)
    .await
}

fn tipo_camada(tipos: &[String]) -> &'static str {
    let mut resultado = None;
    for tipo in tipos {
        let normalizado = match tipo.as_str() {
            "ST_Point" | "ST_MultiPoint" => "ponto",
            "ST_LineString" | "ST_MultiLineString" => "linha",
            "ST_Polygon" | "ST_MultiPolygon" => "poligono",
            _ => return "desconhecido",
        };
        if resultado.is_some_and(|anterior| anterior != normalizado) {
            return "desconhecido";
        }
        resultado = Some(normalizado);
    }
    resultado.unwrap_or("desconhecido")
}

fn paleta_camadas() -> Result<&'static PaletaCamadas, Falha> {
    PALETA_CAMADAS.as_ref().map_err(|_| Falha::Servico)
}

fn estilo_camada<'a>(paleta: &'a PaletaCamadas, tipo: &str) -> &'a EstiloCamada {
    paleta.tipos.get(tipo).unwrap_or(&paleta.fallback)
}

// Raster da fazenda visível à pessoa (RLS de raster_fonte_escopo, migração 0006/0007): só id, nome e metadados para a legenda.
type LinhaRasterCatalogo = (i64, String, Option<i64>, String, String, String, String);

async fn rasters_do_catalogo(
    tx: &mut Transaction<'_, Postgres>,
    empresa_id: i64,
    fazenda_id: i64,
) -> Result<Vec<LinhaRasterCatalogo>, sqlx::Error> {
    sqlx::query_as(
        "SELECT id, nome, sub_area_id, fonte, data_referencia::text, unidade, metodo
         FROM app.raster_fonte
         WHERE empresa_id = $1 AND fazenda_id = $2
         ORDER BY id",
    )
    .bind(empresa_id)
    .bind(fazenda_id)
    .fetch_all(&mut **tx)
    .await
}

async fn atributos_do_catalogo(
    tx: &mut Transaction<'_, Postgres>,
    empresa_id: i64,
    fazenda_id: i64,
) -> Result<Vec<LinhaAtributoCatalogo>, sqlx::Error> {
    sqlx::query_as(
        "SELECT c.id, val.chave, val.restrito, val.oculto, val.categoria, f.sub_area_id
         FROM app.camada c
         JOIN app.versao_camada vc
           ON vc.empresa_id = c.empresa_id AND vc.fazenda_id = c.fazenda_id
          AND vc.camada_id = c.id AND vc.vigente
         JOIN app.feicao f
           ON f.empresa_id = vc.empresa_id AND f.fazenda_id = vc.fazenda_id AND f.versao_id = vc.id
         JOIN app.valor_atributo val
           ON val.empresa_id = f.empresa_id AND val.fazenda_id = f.fazenda_id AND val.feicao_id = f.id
         WHERE c.empresa_id = $1 AND c.fazenda_id = $2
         ORDER BY c.id, val.chave",
    )
    .bind(empresa_id)
    .bind(fazenda_id)
    .fetch_all(&mut **tx)
    .await
}

// Lista de rasters da resposta: id, nome e metadados de R25; o caminho do disco privado nunca sai (R21).
fn rasters_em_json(rasters: Vec<LinhaRasterCatalogo>) -> Vec<Value> {
    rasters
        .into_iter()
        .map(|(id, nome, sub_area_id, fonte, data, unidade, metodo)| {
            json!({
                "id": id,
                "nome": nome,
                "sub_area_id": sub_area_id,
                "fonte": fonte,
                "data_referencia": data,
                "unidade": unidade,
                "metodo": metodo,
            })
        })
        .collect()
}

// Área em texto; ausente vira "Sem dados" (o front troca por "Sem informação", R8).
fn area_do_catalogo(fazenda: &FazendaBasica) -> String {
    fazenda
        .area_ha
        .map(formatar_area)
        .unwrap_or_else(|| SEM_DADOS.to_owned())
}

// Nomes de atributo visíveis por camada, pelo perfil e pela categoria de cada sub-área (`perfis`), na ordem do catálogo.
fn atributos_visiveis_por_camada(
    atributos: Vec<LinhaAtributoCatalogo>,
    perfis: &PerfisEfetivos,
) -> HashMap<i64, BTreeSet<String>> {
    let mut visiveis: HashMap<i64, BTreeSet<String>> = HashMap::new();
    let mut por_subarea: HashMap<Option<i64>, PerfilEfetivo> = HashMap::new();
    for (camada_id, chave, restrito, oculto, categoria, sub_area_id) in atributos {
        let perfil = por_subarea
            .entry(sub_area_id)
            .or_insert_with(|| perfis.para(sub_area_id));
        if atributo_visivel(
            perfil.perfil,
            &perfil.categorias,
            restrito,
            oculto,
            categoria.as_deref(),
        ) {
            visiveis.entry(camada_id).or_default().insert(chave);
        }
    }
    visiveis
}

fn resposta_catalogo(
    fazenda: FazendaBasica,
    camadas: Vec<LinhaCamadaCatalogo>,
    atributos: Vec<LinhaAtributoCatalogo>,
    rasters: Vec<LinhaRasterCatalogo>,
    perfis: &PerfisEfetivos,
    fundo_google: serde_json::Value,
) -> Result<Response, Falha> {
    let paleta = paleta_camadas()?;
    let paleta_json = serde_json::to_value(paleta).map_err(|_| Falha::Servico)?;
    let mut visiveis = atributos_visiveis_por_camada(atributos, perfis);
    let camadas_json: Vec<Value> = camadas
        .into_iter()
        .map(
            |(id, nome, ordem, total_feicoes, tipos, numero, enviada_em, enviada_por, grupo)| {
                let tipo = tipo_camada(&tipos);
                let estilo = serde_json::to_value(estilo_camada(paleta, tipo))
                    .map_err(|_| Falha::Servico)?;
                let atributos = visiveis
                    .remove(&id)
                    .map(|nomes| nomes.into_iter().collect::<Vec<_>>())
                    .unwrap_or_default();
                Ok(json!({
                    "id": id,
                    "nome": nome,
                    "ordem": ordem,
                    "tipo": tipo,
                    "estilo": estilo,
                    "feicoes": total_feicoes,
                    "versao": numero,
                    "enviada_em": enviada_em,
                    "enviada_por": enviada_por,
                    "grupo": grupo,
                    "atributos": atributos,
                }))
            },
        )
        .collect::<Result<_, Falha>>()?;
    let rasters_json = rasters_em_json(rasters);
    let area = area_do_catalogo(&fazenda);
    Ok(Json(json!({
        "fazenda": {
            "id": fazenda.id,
            "empresa_id": fazenda.empresa_id,
            "nome": fazenda.nome,
            "area": area,
            "municipio": fazenda.municipio,
            "arquivada": fazenda.arquivada,
            "area_fonte": fazenda.area_fonte,
            "area_data": fazenda.area_data,
            "atualizado": fazenda.atualizado,
        },
        "paleta": paleta_json,
        "camadas": camadas_json,
        "rasters": rasters_json,
        "fundo_google": fundo_google,
    }))
    .into_response())
}

async fn catalogo_impl(
    estado: &EstadoWeb,
    pessoa: i64,
    empresa: &str,
    fazenda: &str,
) -> Result<Response, Falha> {
    let Some((empresa_id, fazenda_id)) = ids_validos(empresa, fazenda) else {
        return Ok(nao_encontrado());
    };
    let mut tx = abrir_transacao(estado, pessoa).await?;
    let Some(fazenda_basica) = fazenda_autorizada(&mut tx, pessoa, empresa_id, fazenda_id).await?
    else {
        return Ok(nao_encontrado());
    };
    let perfis = perfis_efetivos(&mut tx, pessoa, empresa_id, fazenda_id).await?;
    let camadas = camadas_do_catalogo(&mut tx, empresa_id, fazenda_id).await?;
    let atributos = atributos_do_catalogo(&mut tx, empresa_id, fazenda_id).await?;
    let rasters = rasters_do_catalogo(&mut tx, empresa_id, fazenda_id).await?;
    tx.commit().await?;
    let fundo_google = crate::fazenda::fundo_google_do_catalogo(&estado.configuracao_csp_mapa);
    resposta_catalogo(
        fazenda_basica,
        camadas,
        atributos,
        rasters,
        &perfis,
        fundo_google,
    )
    .map(crate::marcar_resposta_privada)
}

// Camadas aguardando publicação da fazenda (Django `servidor/catalogo/pendencias.py`): não publicadas, não vencidas e
// de qualquer autor. Exige `publicar_camada` na fazenda inteira, a mesma ação do menu e do Django; a fazenda precisa
// estar visível para a pessoa (ver na fazenda ou em sub-área, como `fazendas_autorizadas` do Django). A RLS de
// `app.envio_camada` soma `ver` e `publicar_camada` (0030), então quem vê o link vê os dados; sem isso, 404 de inexistente.
#[derive(Debug, Deserialize, Default)]
pub struct ConsultaPendencias {
    pagina: Option<String>,
}

#[derive(Serialize, Debug, PartialEq)]
pub(crate) struct PendenciaCamada {
    publico_id: String,
    nome_original: Option<String>,
    nome_camada: Option<String>,
    tipo: Option<String>,
    criado_em: String,
    expira_em: String,
    criado_por: Option<String>,
}

type LinhaPendencia = (
    String,
    Option<String>,
    Option<String>,
    Option<String>,
    String,
    String,
    Option<String>,
);

pub async fn pendencias_de_camadas(
    State(estado): State<EstadoWeb>,
    session: Session,
    uri: Uri,
    Path((empresa, fazenda)): Path<(String, String)>,
    Query(consulta): Query<ConsultaPendencias>,
) -> Response {
    let pessoa = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    match pendencias_impl(
        &estado,
        pessoa,
        &empresa,
        &fazenda,
        consulta.pagina.as_deref(),
    )
    .await
    {
        Ok(resposta) => resposta,
        Err(falha) => resposta_falha(falha),
    }
}

// Empresa ou fazenda arquivada não tem pendência, como o Django (`_arquivada`). Sob RLS, empresa ausente conta como
// arquivada (falha fechado).
async fn arquivada_na_transacao(
    tx: &mut Transaction<'_, Postgres>,
    empresa_id: i64,
    fazenda_arquivada: bool,
) -> Result<bool, Falha> {
    let empresa_ativa: Option<bool> =
        sqlx::query_scalar("SELECT arquivada_em IS NULL FROM app.empresa WHERE id = $1")
            .bind(empresa_id)
            .fetch_optional(&mut **tx)
            .await?;
    Ok(fazenda_arquivada || !empresa_ativa.unwrap_or(false))
}

async fn pendencias_impl(
    estado: &EstadoWeb,
    pessoa: i64,
    empresa: &str,
    fazenda: &str,
    pagina: Option<&str>,
) -> Result<Response, Falha> {
    let Some((empresa_id, fazenda_id)) = ids_validos(empresa, fazenda) else {
        return Ok(nao_encontrado());
    };
    let mut tx = abrir_transacao(estado, pessoa).await?;
    let Some(fazenda_basica) = fazenda_autorizada(&mut tx, pessoa, empresa_id, fazenda_id).await?
    else {
        return Ok(nao_encontrado());
    };
    if !banco::pode_publicar_na_transacao(&mut tx, pessoa, empresa_id, fazenda_id).await? {
        return Ok(nao_encontrado());
    }
    // A checagem de `publicar_camada` já foi feita acima, na mesma transação: não se repete por linha.
    let arquivada = arquivada_na_transacao(&mut tx, empresa_id, fazenda_basica.arquivada).await?;
    // Pendente (sem publicação), não vencida, da fazenda, de qualquer autor. Fazenda ou empresa arquivada (`$3`) não
    // tem pendência. SQL literal: sem texto montado.
    let (total,): (i64,) = sqlx::query_as(
        "SELECT count(*) FROM app.envio_camada e
         WHERE e.empresa_id = $1 AND e.fazenda_id = $2 AND NOT $3
           AND e.publicado_em IS NULL AND e.expira_em > now()",
    )
    .bind(empresa_id)
    .bind(fazenda_id)
    .bind(arquivada)
    .fetch_one(&mut *tx)
    .await?;
    let total_paginas = (total + ITENS_POR_PAGINA - 1) / ITENS_POR_PAGINA;
    let pagina = pagina_servivel(pagina, total_paginas);
    let deslocamento = (pagina - 1) * ITENS_POR_PAGINA;
    // Ordem estável: criação e id. A lista não traz caminho do arquivo nem hash (a RLS e o GRANT da 0028 limitam as colunas).
    // Datas em UTC no molde de 0015 (convites enviados): `YYYY-MM-DDTHH:MM:SSZ`.
    let linhas: Vec<LinhaPendencia> = sqlx::query_as(
        r#"SELECT e.publico_id::text, e.nome_original, e.nome_camada, e.tipo,
                to_char(e.criado_em AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
                to_char(e.expira_em AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
                NULLIF(btrim(p.nome), '')
         FROM app.envio_camada e
         LEFT JOIN app.pessoa p ON p.id = e.criado_por_id
         WHERE e.empresa_id = $1 AND e.fazenda_id = $2 AND NOT $3
           AND e.publicado_em IS NULL AND e.expira_em > now()
         ORDER BY e.criado_em, e.id
         LIMIT $4 OFFSET $5"#,
    )
    .bind(empresa_id)
    .bind(fazenda_id)
    .bind(arquivada)
    .bind(ITENS_POR_PAGINA)
    .bind(deslocamento)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let itens: Vec<PendenciaCamada> = linhas.into_iter().map(pendencia_da_linha).collect();
    Ok(crate::marcar_resposta_privada(
        axum::Json(json!({
            "total": total,
            "pagina": pagina,
            "total_paginas": total_paginas,
            "itens": itens,
        }))
        .into_response(),
    ))
}

fn pendencia_da_linha(linha: LinhaPendencia) -> PendenciaCamada {
    let (publico_id, nome_original, nome_camada, tipo, criado_em, expira_em, criado_por) = linha;
    PendenciaCamada {
        publico_id,
        nome_original,
        nome_camada,
        tipo,
        criado_em,
        expira_em,
        criado_por,
    }
}

struct LinhaAtributo {
    valor_id: Option<i64>,
    chave: Option<String>,
    valor: Option<String>,
    origem: Option<String>,
    unidade: Option<String>,
    fonte: Option<String>,
    data_texto: Option<String>,
    metodo: Option<String>,
    situacao: Option<String>,
    ressalva: Option<String>,
    restrito: bool,
    oculto: bool,
    categoria: Option<String>,
    camada_id: i64,
    camada_nome: String,
    feicao_id: i64,
    sub_area_id: Option<i64>,
    geometria_geojson: String,
}

impl<'r> sqlx::FromRow<'r, PgRow> for LinhaAtributo {
    fn from_row(row: &'r PgRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            valor_id: row.try_get("valor_id")?,
            chave: row.try_get("chave")?,
            valor: row.try_get("valor")?,
            origem: row.try_get("origem")?,
            unidade: row.try_get("unidade")?,
            fonte: row.try_get("fonte")?,
            data_texto: row.try_get("data_texto")?,
            metodo: row.try_get("metodo")?,
            situacao: row.try_get("situacao")?,
            ressalva: row.try_get("ressalva")?,
            restrito: row.try_get("restrito")?,
            oculto: row.try_get("oculto")?,
            categoria: row.try_get("categoria")?,
            camada_id: row.try_get("camada_id")?,
            camada_nome: row.try_get("camada_nome")?,
            feicao_id: row.try_get("feicao_id")?,
            sub_area_id: row.try_get("sub_area_id")?,
            geometria_geojson: row.try_get("geometria_geojson")?,
        })
    }
}

struct LinhaAlerta {
    id: i64,
    tipo: String,
    estado: String,
    motivo: String,
    visibilidade: String,
    autor_envio_pessoa_id: i64,
    geometria_geojson: String,
}

impl<'r> sqlx::FromRow<'r, PgRow> for LinhaAlerta {
    fn from_row(row: &'r PgRow) -> Result<Self, sqlx::Error> {
        Ok(Self {
            id: row.try_get("id")?,
            tipo: row.try_get("tipo")?,
            estado: row.try_get("estado")?,
            motivo: row.try_get("motivo")?,
            visibilidade: row.try_get("visibilidade")?,
            autor_envio_pessoa_id: row.try_get("autor_envio_pessoa_id")?,
            geometria_geojson: row.try_get("geometria_geojson")?,
        })
    }
}

pub async fn camadas_geojson(
    State(estado): State<EstadoWeb>,
    session: Session,
    uri: Uri,
    Path((empresa, fazenda)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let pessoa = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    match camadas_impl(&estado, pessoa, &empresa, &fazenda, &headers).await {
        Ok(resposta) => resposta,
        Err(falha) => resposta_falha(falha),
    }
}

async fn linhas_de_camadas(
    tx: &mut Transaction<'_, Postgres>,
    empresa_id: i64,
    fazenda_id: i64,
) -> Result<Vec<LinhaAtributo>, sqlx::Error> {
    sqlx::query_as(
        "SELECT v.id AS valor_id, v.chave, v.valor, v.origem, v.unidade, v.fonte,
                to_char(v.data_referencia, 'DD/MM/YYYY') AS data_texto,
                v.metodo, v.situacao, v.ressalva,
                COALESCE(v.restrito, false) AS restrito,
                COALESCE(v.oculto, false) AS oculto, v.categoria,
                c.id AS camada_id, c.nome AS camada_nome,
                f.id AS feicao_id, f.sub_area_id,
                ST_AsGeoJSON(f.geometria)::text AS geometria_geojson
         FROM app.feicao f
         JOIN app.versao_camada vc
           ON vc.id = f.versao_id AND vc.empresa_id = f.empresa_id AND vc.fazenda_id = f.fazenda_id
         JOIN app.camada c
           ON c.id = vc.camada_id AND c.empresa_id = vc.empresa_id AND c.fazenda_id = vc.fazenda_id
         LEFT JOIN app.valor_atributo v
           ON v.empresa_id = f.empresa_id AND v.fazenda_id = f.fazenda_id AND v.feicao_id = f.id
         WHERE f.empresa_id = $1 AND f.fazenda_id = $2 AND vc.vigente
         ORDER BY c.ordem, c.id, f.id, v.id",
    )
    .bind(empresa_id)
    .bind(fazenda_id)
    .fetch_all(&mut **tx)
    .await
}

async fn alertas_de_camadas(
    tx: &mut Transaction<'_, Postgres>,
    empresa_id: i64,
    fazenda_id: i64,
) -> Result<Vec<LinhaAlerta>, sqlx::Error> {
    sqlx::query_as(
        "SELECT a.id, a.tipo, a.estado, a.motivo, a.visibilidade, a.autor_envio_pessoa_id,
                ST_AsGeoJSON(a.geometria)::text AS geometria_geojson
         FROM app.alerta_estudo a
         JOIN app.versao_camada vc
           ON vc.id = a.versao_id AND vc.empresa_id = a.empresa_id AND vc.fazenda_id = a.fazenda_id
         WHERE a.empresa_id = $1 AND a.fazenda_id = $2 AND vc.vigente
         ORDER BY a.id",
    )
    .bind(empresa_id)
    .bind(fazenda_id)
    .fetch_all(&mut **tx)
    .await
}

fn linha_visivel(linha: &LinhaAtributo, perfil: &PerfilEfetivo) -> bool {
    linha.valor_id.is_some()
        && atributo_visivel(
            perfil.perfil,
            &perfil.categorias,
            linha.restrito,
            linha.oculto,
            linha.categoria.as_deref(),
        )
}

fn feature_camada(linha: LinhaAtributo) -> Result<Value, Falha> {
    let valor_id = linha.valor_id.ok_or(Falha::Servico)?;
    let chave = linha
        .chave
        .clone()
        .unwrap_or_else(|| SEM_INFORMACAO.to_owned());
    let rotulo = match linha
        .origem
        .as_deref()
        .filter(|origem| !origem.trim().is_empty())
    {
        None => SEM_INFORMACAO,
        Some(origem) => origem_para_exibicao(
            origem,
            linha.metodo.as_deref(),
            linha.unidade.as_deref(),
            linha.fonte.as_deref(),
            linha.data_texto.as_deref(),
        )
        .map_err(|_| Falha::Servico)?,
    };
    let geometria: Value =
        serde_json::from_str(&linha.geometria_geojson).map_err(|_| Falha::Servico)?;
    Ok(json!({
        "type": "Feature",
        "id": valor_id,
        "geometry": geometria,
        "properties": {
            "camada": linha.camada_nome,
            "atributo": chave,
            "valor": valor_exibido(linha.valor.as_deref(), linha.unidade.as_deref()),
            "unidade": texto_ou_ausente(linha.unidade.as_deref()),
            "fonte": texto_ou_ausente(linha.fonte.as_deref()),
            "data": linha.data_texto.unwrap_or_else(|| SEM_INFORMACAO.to_owned()),
            "situacao": situacao_exibida(linha.situacao.as_deref()),
            "ressalva": texto_ou_ausente(linha.ressalva.as_deref()),
            "origem": rotulo,
            "metodo": texto_ou_ausente(linha.metodo.as_deref()),
            "camada_id": linha.camada_id,
            "feicao_id": linha.feicao_id,
            "grupo": linha.camada_nome,
        }
    }))
}

fn feature_sem_informacao(linha: &LinhaAtributo) -> Result<Value, Falha> {
    let geometria: Value =
        serde_json::from_str(&linha.geometria_geojson).map_err(|_| Falha::Servico)?;
    Ok(json!({
        "type": "Feature",
        "id": null,
        "geometry": geometria,
        "properties": {
            "camada": linha.camada_nome.clone(),
            "atributo": SEM_INFORMACAO,
            "valor": SEM_INFORMACAO,
            "unidade": SEM_INFORMACAO,
            "fonte": SEM_INFORMACAO,
            "data": SEM_INFORMACAO,
            "situacao": SEM_INFORMACAO,
            "ressalva": SEM_INFORMACAO,
            "origem": SEM_INFORMACAO,
            "metodo": SEM_INFORMACAO,
            "camada_id": linha.camada_id,
            "feicao_id": linha.feicao_id,
            "grupo": linha.camada_nome,
        }
    }))
}

fn alerta_resposta(alerta: LinhaAlerta, pessoa: i64) -> Result<Option<Value>, Falha> {
    if !alerta_visivel(&alerta.visibilidade, alerta.autor_envio_pessoa_id, pessoa) {
        return Ok(None);
    }
    let geometria: Value =
        serde_json::from_str(&alerta.geometria_geojson).map_err(|_| Falha::Servico)?;
    Ok(Some(json!({
        "id": alerta.id,
        "tipo": alerta.tipo,
        "estado": alerta.estado,
        "motivo": alerta.motivo,
        "visibilidade": alerta.visibilidade,
        "geometria": geometria,
    })))
}

fn resposta_camadas(
    features: Vec<Value>,
    alertas: Vec<Value>,
    camadas: Vec<LinhaCamadaCatalogo>,
    headers: &HeaderMap,
) -> Result<Response, Falha> {
    let paleta = paleta_camadas()?;
    let paleta_json = serde_json::to_value(paleta).map_err(|_| Falha::Servico)?;
    let camadas_json: Vec<Value> = camadas
        .into_iter()
        .map(|(id, nome, ordem, _, tipos, _, _, _, _)| {
            let tipo = tipo_camada(&tipos);
            let estilo =
                serde_json::to_value(estilo_camada(paleta, tipo)).map_err(|_| Falha::Servico)?;
            Ok(json!({
                "id": id,
                "nome": nome,
                "ordem": ordem,
                "tipo": tipo,
                "estilo": estilo,
            }))
        })
        .collect::<Result<_, Falha>>()?;
    let corpo = json!({
        "type": "FeatureCollection",
        "features": features,
        "alertas": alertas,
        "paleta": paleta_json,
        "camadas": camadas_json,
    });
    let bytes = serde_json::to_vec(&corpo).map_err(|_| Falha::Servico)?;
    let etag = format!("\"{}\"", banco::sha256_hex(&bytes));
    let mut resposta = if etag_confere(headers, &etag) {
        StatusCode::NOT_MODIFIED.into_response()
    } else {
        (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "application/geo+json")],
            bytes,
        )
            .into_response()
    };
    resposta.headers_mut().insert(
        header::ETAG,
        HeaderValue::from_str(&etag).map_err(|_| Falha::Servico)?,
    );
    Ok(crate::marcar_resposta_privada(resposta))
}

async fn camadas_impl(
    estado: &EstadoWeb,
    pessoa: i64,
    empresa: &str,
    fazenda: &str,
    headers: &HeaderMap,
) -> Result<Response, Falha> {
    let Some((empresa_id, fazenda_id)) = ids_validos(empresa, fazenda) else {
        return Ok(nao_encontrado());
    };
    let mut tx = abrir_transacao(estado, pessoa).await?;
    if fazenda_autorizada(&mut tx, pessoa, empresa_id, fazenda_id)
        .await?
        .is_none()
    {
        return Ok(nao_encontrado());
    }
    let perfis = perfis_efetivos(&mut tx, pessoa, empresa_id, fazenda_id).await?;
    let camadas = camadas_do_catalogo(&mut tx, empresa_id, fazenda_id).await?;
    let linhas = linhas_de_camadas(&mut tx, empresa_id, fazenda_id).await?;
    let alertas_linhas = alertas_de_camadas(&mut tx, empresa_id, fazenda_id).await?;
    tx.commit().await?;
    let mut features = Vec::new();
    let mut linhas = linhas.into_iter().peekable();
    while let Some(primeira) = linhas.next() {
        let camada_id = primeira.camada_id;
        let feicao_id = primeira.feicao_id;
        let mut grupo = vec![primeira];
        while linhas
            .peek()
            .is_some_and(|linha| linha.camada_id == camada_id && linha.feicao_id == feicao_id)
        {
            if let Some(linha) = linhas.next() {
                grupo.push(linha);
            }
        }
        let perfil = perfis.para(grupo.first().and_then(|linha| linha.sub_area_id));
        if grupo.iter().any(|linha| linha_visivel(linha, &perfil)) {
            for linha in grupo {
                if linha_visivel(&linha, &perfil) {
                    features.push(feature_camada(linha)?);
                }
            }
        } else if let Some(linha) = grupo.first() {
            features.push(feature_sem_informacao(linha)?);
        }
    }
    let mut alertas = Vec::new();
    for alerta in alertas_linhas {
        if let Some(item) = alerta_resposta(alerta, pessoa)? {
            alertas.push(item);
        }
    }
    resposta_camadas(features, alertas, camadas, headers)
}

fn etag_confere(headers: &HeaderMap, etag: &str) -> bool {
    headers
        .get(header::IF_NONE_MATCH)
        .and_then(|valor| valor.to_str().ok())
        .is_some_and(|bruto| {
            bruto.split(',').any(|parte| {
                let parte = parte.trim();
                parte == "*" || parte == etag || parte.strip_prefix("W/") == Some(etag)
            })
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cor_hex_aceita_rrggbb_e_recusa_o_resto() {
        assert!(cor_hex_valida("#438851"));
        assert!(cor_hex_valida("#ABCDEF"));
        for ruim in [
            "",
            "438851",
            "#12345",
            "#1234567",
            "#GGGGGG",
            "red",
            "red; background: url(x)",
            "#438851 ",
        ] {
            assert!(!cor_hex_valida(ruim), "{ruim:?} não é #rrggbb");
        }
    }

    #[test]
    fn paleta_da_fixture_passa_na_validacao_de_cor() {
        assert!(carregar_paleta(PALETA_CAMADAS_V1).is_ok());
    }

    #[test]
    fn cor_fora_do_formato_em_tipo_ou_fallback_recusa_a_paleta() {
        // Primeira ocorrência é ponto.cor; a do fallback é o `#6b7280` da fixture.
        let cor_ruim_no_tipo =
            PALETA_CAMADAS_V1.replacen("\"#2563eb\"", "\"red; background: url(x)\"", 1);
        assert!(carregar_paleta(&cor_ruim_no_tipo).is_err());
        let cor_ruim_no_fallback = PALETA_CAMADAS_V1.replacen("\"#6b7280\"", "\"#6b72\"", 1);
        assert!(carregar_paleta(&cor_ruim_no_fallback).is_err());
        let json_quebrado = PALETA_CAMADAS_V1.replacen("\"versao\"", "\"versão\"", 1);
        assert!(carregar_paleta(&json_quebrado).is_err());
    }

    #[test]
    fn paleta_versionada_tem_tipos_e_quatro_campos_por_estilo() {
        let paleta = paleta_camadas().expect("fixture versionada");
        assert_eq!(paleta.versao, "v1");
        for tipo in ["ponto", "linha", "poligono"] {
            let estilo = paleta.tipos.get(tipo).expect("tipo da fixture");
            assert!(!estilo.cor.is_empty());
            assert!(!estilo.preenchimento.is_empty());
            assert!(!estilo.contorno.is_empty());
            assert!((0.0..=1.0).contains(&estilo.transparencia));
        }
    }

    #[test]
    fn estilo_camada_devolve_os_quatro_campos_do_tipo_e_o_fallback_completo() {
        let paleta = paleta_camadas().expect("fixture versionada");
        for (tipo, esperado) in &paleta.tipos {
            let estilo = estilo_camada(paleta, tipo);
            assert_eq!(estilo.cor, esperado.cor, "cor de {tipo}");
            assert_eq!(
                estilo.preenchimento, esperado.preenchimento,
                "preenchimento de {tipo}"
            );
            assert_eq!(estilo.contorno, esperado.contorno, "contorno de {tipo}");
            assert_eq!(
                estilo.transparencia, esperado.transparencia,
                "transparencia de {tipo}"
            );
        }
        let fallback = estilo_camada(paleta, "desconhecido");
        assert_eq!(fallback.cor, paleta.fallback.cor);
        assert_eq!(fallback.preenchimento, paleta.fallback.preenchimento);
        assert_eq!(fallback.contorno, paleta.fallback.contorno);
        assert_eq!(fallback.transparencia, paleta.fallback.transparencia);
    }

    #[test]
    fn tipo_camada_normaliza_geometrias_e_faz_fallback_desconhecido() {
        assert_eq!(tipo_camada(&["ST_Point".to_owned()]), "ponto");
        assert_eq!(tipo_camada(&["ST_LineString".to_owned()]), "linha");
        assert_eq!(tipo_camada(&["ST_Polygon".to_owned()]), "poligono");
        assert_eq!(
            tipo_camada(&["ST_GeometryCollection".to_owned()]),
            "desconhecido"
        );
        assert_eq!(
            tipo_camada(&["ST_Point".to_owned(), "ST_Polygon".to_owned()]),
            "desconhecido"
        );
    }

    #[test]
    fn montar_arvore_indexa_por_pai_e_preserva_ordem() {
        let linhas = vec![
            (2, None, "Raiz B".to_owned(), 1),
            (1, None, "Raiz A".to_owned(), 1),
            (4, Some(2), "Filha B".to_owned(), 2),
            (3, Some(1), "Filha A".to_owned(), 2),
        ];
        let arvore = montar_arvore(&linhas);
        assert_eq!(arvore.len(), 2);
        assert_eq!(arvore[0]["id"], 2);
        assert_eq!(arvore[1]["id"], 1);
        assert_eq!(arvore[0]["filhos"][0]["id"], 4);
        assert_eq!(arvore[1]["filhos"][0]["id"], 3);
        assert!(
            arvore[0]["filhos"][0]["filhos"]
                .as_array()
                .unwrap()
                .is_empty()
        );
    }
}
