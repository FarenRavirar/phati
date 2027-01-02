//! Página da sub-área (Django `sub_area`, telas.md "Sub-área"). Só consulta: a fazenda passa por `fazenda_tem_acesso` e
//! a sub-área pela RLS `sub_area_escopo` (`app.autorizado(..., 'ver')`). Fora disso, 404 igual ao inexistente (D063).
//! "Cadastrar dentro desta" sai da permissão efetiva na própria sub-área, em nível abaixo do máximo e sem arquivamento
//! (Django `territorio_paginas.py:70` e `_oferecida`).

use axum::{
    Json,
    extract::{OriginalUri, Path, State},
    http::Uri,
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use sqlx::{Postgres, Transaction};
use tower_sessions::Session;

use crate::{
    EstadoWeb,
    catalogo::{
        Falha, LinhaArvore, abrir_transacao, fazenda_tem_acesso, ids_validos, montar_arvore,
        nao_encontrado, resposta_falha, sessao_pessoa,
    },
    fazenda::casca_do_mapa,
};

/// Nome configurado do nível, ou "Nível N" se não há (Django `niveis.nome_do_nivel`): nunca "Sem informação" aqui.
pub(crate) async fn nome_do_nivel(
    tx: &mut Transaction<'_, Postgres>,
    empresa_id: i64,
    nivel: i32,
) -> Result<String, Falha> {
    let nome: Option<String> = sqlx::query_scalar(
        "SELECT nome FROM app.nivel_divisao WHERE empresa_id = $1 AND nivel = $2",
    )
    .bind(empresa_id)
    .bind(nivel)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(nome.unwrap_or_else(|| format!("Nível {nivel}")))
}

/// Menu da sub-área (Django `permissoes_efetivas`): permissão efetiva nela, escopo arquivado nega escrita e
/// `desarquivar` só aparece quando ela está arquivada e sem ancestral arquivado.
async fn menu_da_subarea(
    tx: &mut Transaction<'_, Postgres>,
    ids: (i64, i64, i64),
    nivel: i32,
    arquivada: bool,
    ancestral_arquivado: bool,
) -> Result<(bool, bool, bool, bool), sqlx::Error> {
    let (empresa_id, fazenda_id, id) = ids;
    sqlx::query_as(
        "SELECT app.autorizado($1::bigint, $2::bigint, $3::bigint, 'criar_sub_area')
                AND $4 < $5
                AND NOT app.escopo_arquivado_de($1::bigint, $2::bigint, $3::bigint),
                app.autorizado($1::bigint, $2::bigint, $3::bigint, 'renomear')
                AND NOT app.escopo_arquivado_de($1::bigint, $2::bigint, $3::bigint),
                app.autorizado($1::bigint, $2::bigint, $3::bigint, 'arquivar')
                AND NOT app.escopo_arquivado_de($1::bigint, $2::bigint, $3::bigint),
                app.autorizado($1::bigint, $2::bigint, $3::bigint, 'desarquivar')
                AND $6 AND NOT $7",
    )
    .bind(empresa_id)
    .bind(fazenda_id)
    .bind(id)
    .bind(nivel)
    .bind(i32::from(dominio::territorio::NIVEL_MAXIMO))
    .bind(arquivada)
    .bind(ancestral_arquivado)
    .fetch_one(&mut **tx)
    .await
}

/// Linha da sub-área com a flag de arquivada e a de ancestral arquivado (empresa, fazenda ou ramo acima).
async fn linha_da_subarea(
    tx: &mut Transaction<'_, Postgres>,
    empresa_id: i64,
    fazenda_id: i64,
    sub_area_id: i64,
) -> Result<Option<(i64, String, Option<i64>, i32, bool, bool)>, sqlx::Error> {
    sqlx::query_as(
        "WITH RECURSIVE acima AS (
             SELECT s2.id, s2.pai_id, s2.arquivada_em
               FROM app.sub_area s2
              WHERE s2.id = $1 AND s2.empresa_id = $2 AND s2.fazenda_id = $3
             UNION ALL
             SELECT p.id, p.pai_id, p.arquivada_em
               FROM app.sub_area p JOIN acima a ON p.id = a.pai_id
              WHERE p.empresa_id = $2 AND p.fazenda_id = $3
         )
         SELECT s.id, s.nome, s.pai_id, s.nivel, s.arquivada_em IS NOT NULL,
                EXISTS (SELECT 1 FROM app.empresa e WHERE e.id = $2 AND e.arquivada_em IS NOT NULL)
                OR EXISTS (SELECT 1 FROM app.fazenda f WHERE f.id = $3 AND f.arquivada_em IS NOT NULL)
                OR EXISTS (SELECT 1 FROM acima a WHERE a.id <> s.id AND a.arquivada_em IS NOT NULL)
           FROM app.sub_area s
          WHERE s.id = $1 AND s.empresa_id = $2 AND s.fazenda_id = $3",
    )
    .bind(sub_area_id)
    .bind(empresa_id)
    .bind(fazenda_id)
    .fetch_optional(&mut **tx)
    .await
}

/// `Ok(None)` quando a fazenda, a sub-área ou o acesso não existem para a pessoa (a resposta é a mesma: 404).
async fn carregar(
    estado: &EstadoWeb,
    pessoa: i64,
    empresa: &str,
    fazenda: &str,
    sub_area: &str,
) -> Result<Option<Value>, Falha> {
    let (Some((empresa_id, fazenda_id)), Some(sub_area_id)) = (
        ids_validos(empresa, fazenda),
        crate::id_url_valido(sub_area),
    ) else {
        return Ok(None);
    };
    let mut tx = abrir_transacao(estado, pessoa).await?;
    if !fazenda_tem_acesso(&mut tx, pessoa, empresa_id, fazenda_id).await? {
        return Ok(None);
    }
    let linha = linha_da_subarea(&mut tx, empresa_id, fazenda_id, sub_area_id).await?;
    // Nível gravado (`sub_area.nivel`, como o Django): não depende do que a pessoa vê de ancestrais.
    let Some((id, nome, pai_id, nivel, arquivada, ancestral_arquivado)) = linha else {
        return Ok(None);
    };
    // Nome configurado do nível (app.nivel_divisao); sem nome cadastrado sai "Nível N", como no Django (`nome_do_nivel`).
    let nome_nivel = nome_do_nivel(&mut tx, empresa_id, nivel).await?;
    let (pode_criar_dentro, renomear, arquivar, desarquivar) = menu_da_subarea(
        &mut tx,
        (empresa_id, fazenda_id, id),
        nivel,
        arquivada,
        ancestral_arquivado,
    )
    .await?;
    let linhas = dentro_da_subarea(&mut tx, empresa_id, fazenda_id, id).await?;
    tx.commit().await?;
    Ok(Some(json!({
        "id": id,
        "nome": nome,
        "nivel": nivel,
        "nome_nivel": nome_nivel,
        "pai_id": pai_id,
        "arquivada": arquivada,
        "fazenda_id": fazenda_id,
        "menu": {
            "cadastrar_dentro": pode_criar_dentro,
            "renomear": renomear,
            "arquivar": arquivar,
            "desarquivar": desarquivar,
        },
        "arvore": montar_arvore(&linhas),
    })))
}

/// Tudo que está dentro desta sub-área, inclusive arquivado (Django `sub_areas_da_fazenda(arquivadas=None)`), em linhas
/// de árvore com o nível gravado de cada sub-área (`sub_area.nivel`, absoluto da fazenda).
async fn dentro_da_subarea(
    tx: &mut Transaction<'_, Postgres>,
    empresa_id: i64,
    fazenda_id: i64,
    sub_area_id: i64,
) -> Result<Vec<LinhaArvore>, Falha> {
    let linhas: Vec<LinhaArvore> = sqlx::query_as(
        "WITH RECURSIVE dentro AS (
             SELECT id, pai_id, nome, nivel FROM app.sub_area
             WHERE empresa_id = $1 AND fazenda_id = $2 AND pai_id = $3
             UNION ALL
             SELECT s.id, s.pai_id, s.nome, s.nivel FROM app.sub_area s
             JOIN dentro d ON s.pai_id = d.id
             WHERE s.empresa_id = $1 AND s.fazenda_id = $2
         )
         SELECT id, CASE WHEN pai_id = $3 THEN NULL ELSE pai_id END, nome, nivel FROM dentro
         ORDER BY nivel, app.normalizar_texto(nome), id",
    )
    .bind(empresa_id)
    .bind(fazenda_id)
    .bind(sub_area_id)
    .fetch_all(&mut **tx)
    .await?;
    Ok(linhas)
}

/// Casca com status 404 para sub-área fora do alcance ou inexistente: a página mostra o 404 do Django ("Página não
/// encontrada", `404.html`), com o mesmo texto para as duas causas (mesma casca, D063). Privada como o 404 da página fixa, e marcada para não ser trocada por ela.
async fn casca_nao_encontrada(estado: &EstadoWeb) -> Response {
    let mut resposta = casca_do_mapa(estado).await;
    // Sem casca no build, `casca_do_mapa` responde 503: a negativa segue como 404 de texto, igual ao da API.
    if resposta.status() != axum::http::StatusCode::OK {
        return nao_encontrado();
    }
    *resposta.status_mut() = axum::http::StatusCode::NOT_FOUND;
    resposta.extensions_mut().insert(crate::CascaComErro);
    crate::marcar_resposta_privada(resposta)
}

/// Casca do mapa para `/empresa/…/fazenda/…/sub-area/…`; o SvelteKit lê os ids da URL e chama `dados`.
pub async fn pagina(
    State(estado): State<EstadoWeb>,
    session: Session,
    OriginalUri(uri): OriginalUri,
    Path((empresa, fazenda, sub_area)): Path<(String, String, String)>,
) -> Response {
    let pessoa = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    match carregar(&estado, pessoa, &empresa, &fazenda, &sub_area).await {
        Ok(Some(_)) => casca_do_mapa(&estado).await,
        Ok(None) => casca_nao_encontrada(&estado).await,
        Err(falha) => resposta_falha(falha),
    }
}

/// JSON da sub-área e da árvore dentro dela (`/…/sub-area/{id}/dados`). Mesmo 404 da casca para quem não alcança.
pub async fn dados(
    State(estado): State<EstadoWeb>,
    session: Session,
    uri: Uri,
    Path((empresa, fazenda, sub_area)): Path<(String, String, String)>,
) -> Response {
    let pessoa = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    match carregar(&estado, pessoa, &empresa, &fazenda, &sub_area).await {
        Ok(Some(corpo)) => crate::marcar_resposta_privada(Json(corpo).into_response()),
        Ok(None) => nao_encontrado(),
        Err(falha) => resposta_falha(falha),
    }
}

/// Ficha da área escolhida na Divisão (Django `fazenda_ficha_corpo`, `?area=` da fazenda). Nível pai e nome do pai, só se
/// a pessoa alcança o pai (RLS de `sub_area`); sem o pai visível, o nome sai `null` e a tela mostra "Sem informação".
/// Área, cultura e fonte da divisão vigente não existem no esquema Rust (só `fazenda.area_ha`), por isso saem `null`
/// e a tela mostra "Sem dados". Área e fazenda que a pessoa não alcança: `None`, o mesmo 404 do inexistente.
async fn carregar_ficha(
    estado: &EstadoWeb,
    pessoa: i64,
    empresa: &str,
    fazenda: &str,
    area: &str,
) -> Result<Option<Value>, Falha> {
    let (Some((empresa_id, fazenda_id)), Some(area_id)) =
        (ids_validos(empresa, fazenda), crate::id_url_valido(area))
    else {
        return Ok(None);
    };
    let mut tx = abrir_transacao(estado, pessoa).await?;
    if !fazenda_tem_acesso(&mut tx, pessoa, empresa_id, fazenda_id).await? {
        return Ok(None);
    }
    let linha: Option<(String, Option<i64>, i32, bool, String)> = sqlx::query_as(
        "SELECT s.nome, s.pai_id, s.nivel, s.arquivada_em IS NOT NULL, f.nome
         FROM app.sub_area s
         JOIN app.fazenda f ON f.empresa_id = s.empresa_id AND f.id = s.fazenda_id
         WHERE s.id = $1 AND s.empresa_id = $2 AND s.fazenda_id = $3",
    )
    .bind(area_id)
    .bind(empresa_id)
    .bind(fazenda_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((nome, pai_id, nivel, arquivada, nome_da_fazenda)) = linha else {
        return Ok(None);
    };
    let (rotulo_pai, pai) = match pai_id {
        None => (Some("Fazenda".to_string()), Some(nome_da_fazenda)),
        Some(pai_id) => {
            let nome_do_pai: Option<String> = sqlx::query_scalar(
                "SELECT nome FROM app.sub_area WHERE id = $1 AND empresa_id = $2 AND fazenda_id = $3",
            )
            .bind(pai_id)
            .bind(empresa_id)
            .bind(fazenda_id)
            .fetch_optional(&mut *tx)
            .await?;
            (
                Some(nome_do_nivel(&mut tx, empresa_id, nivel - 1).await?),
                nome_do_pai,
            )
        }
    };
    tx.commit().await?;
    Ok(Some(json!({
        "id": area_id,
        "nome": nome,
        "arquivada": arquivada,
        "rotulo_pai": rotulo_pai,
        "pai": pai,
        "area": null,
        "cultura": null,
        "fonte": null,
    })))
}

/// JSON da ficha da área (`/…/area/{id}`). Mesmo 404 para quem não alcança a área ou a fazenda.
pub async fn ficha(
    State(estado): State<EstadoWeb>,
    session: Session,
    uri: Uri,
    Path((empresa, fazenda, area)): Path<(String, String, String)>,
) -> Response {
    let pessoa = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    match carregar_ficha(&estado, pessoa, &empresa, &fazenda, &area).await {
        Ok(Some(corpo)) => crate::marcar_resposta_privada(Json(corpo).into_response()),
        Ok(None) => nao_encontrado(),
        Err(falha) => resposta_falha(falha),
    }
}
