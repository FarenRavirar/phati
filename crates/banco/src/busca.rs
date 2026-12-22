//! Busca territorial de imóvel, feição e atributo (spec 020 T5.5.4, R18, R23, R24, R27; D121).
//!
//! Toda consulta roda na transação com contexto (RLS valendo), e o restrito/oculto segue a regra de
//! `dominio::catalogo::atributo_visivel`. Texto, chave e paginação chegam como parâmetros tipados; o SQL é literal.
//! A normalização é `app.normalizar_texto` (mesma dos índices da 0002), que cobre os 48 caracteres acentuados
//! do `unaccent` que o projeto usa; a extensão `unaccent` não é instalada.
//! Vigência da feição: `app.feicao_vigente` (migração 0008), que segue a RLS da feição e não a da versão.
//! Ordem: exato antes de prefixo, depois texto normalizado e identificador.

use sqlx::{Postgres, Transaction};

pub const TAMANHO_PADRAO: i64 = 25;
pub const TAMANHO_MAXIMO: i64 = 100;
pub const TEXTO_MAXIMO: usize = 100;
const CHAVE_MAXIMA: usize = 100;

/// Motivo de recusa de um parâmetro de busca. Cada variante vira 400 genérico na camada HTTP.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErroBusca {
    AlvoInvalido,
    TextoInvalido,
    ChaveInvalida,
    TamanhoInvalido,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Alvo {
    Imovel,
    Feicao,
    Atributo,
}

impl Alvo {
    pub fn de_texto(texto: &str) -> Result<Alvo, ErroBusca> {
        match texto {
            "imovel" => Ok(Alvo::Imovel),
            "feicao" => Ok(Alvo::Feicao),
            "atributo" => Ok(Alvo::Atributo),
            _ => Err(ErroBusca::AlvoInvalido),
        }
    }
}

/// Texto da busca: sem NUL e até 100 caracteres; violação é 400 (R23), não corte silencioso.
pub fn validar_texto(bruto: Option<&str>) -> Result<String, ErroBusca> {
    let bruto = bruto.unwrap_or("");
    if bruto.contains('\0') || bruto.chars().count() > TEXTO_MAXIMO {
        return Err(ErroBusca::TextoInvalido);
    }
    Ok(bruto.trim().to_owned())
}

/// Chave do atributo (filtro opcional): ausente ou vazia vira `None`; NUL ou mais de 100 caracteres é 400.
pub fn validar_chave(bruto: Option<&str>) -> Result<Option<String>, ErroBusca> {
    let bruto = bruto.unwrap_or("").trim();
    if bruto.is_empty() {
        return Ok(None);
    }
    if bruto.contains('\0') || bruto.chars().count() > CHAVE_MAXIMA {
        return Err(ErroBusca::ChaveInvalida);
    }
    Ok(Some(bruto.to_owned()))
}

/// Página inválida cai em 1: não numérica, zero ou negativa. Página grande responde página vazia com o total.
pub fn pagina_da_busca(bruto: Option<&str>) -> i64 {
    bruto
        .map(str::trim)
        .and_then(|texto| texto.parse::<i64>().ok())
        .filter(|numero| *numero >= 1)
        .unwrap_or(1)
}

/// Tamanho da página: ausente ou vazio é 25; não numérico, zero ou acima de 100 é 400 (limite excedido).
pub fn tamanho_da_busca(bruto: Option<&str>) -> Result<i64, ErroBusca> {
    match bruto.map(str::trim) {
        None | Some("") => Ok(TAMANHO_PADRAO),
        Some(texto) => match texto.parse::<i64>() {
            Ok(numero) if (1..=TAMANHO_MAXIMO).contains(&numero) => Ok(numero),
            _ => Err(ErroBusca::TamanhoInvalido),
        },
    }
}

/// Parâmetros já validados. A página é 1 ou maior; o deslocamento satura em vez de estourar.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pedido {
    pub texto: String,
    pub chave: Option<String>,
    pub pagina: i64,
    pub tamanho: i64,
}

impl Pedido {
    fn deslocamento(&self) -> i64 {
        (self.pagina - 1).saturating_mul(self.tamanho)
    }
}

/// Uma linha da busca. Campos que o alvo não tem ficam `None`; o valor só vem de atributo já autorizado.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Item {
    pub identificador: i64,
    pub nome: String,
    pub empresa_id: i64,
    pub fazenda_id: Option<i64>,
    pub sub_area_id: Option<i64>,
    pub feicao_id: Option<i64>,
    pub valor: Option<String>,
    /// Rastreabilidade do valor de atributo (R8, R25): só o alvo atributo tem; `None` nos demais.
    pub rastreio: Option<Rastreio>,
}

/// Dados de rastreabilidade do valor de atributo, crus do banco; o rótulo de origem é do `dominio` (regra única).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rastreio {
    /// `None` quando a coluna `origem` é nula; o rótulo "Sem informação" é do `web`, não da busca.
    pub origem: Option<String>,
    pub unidade: Option<String>,
    pub fonte: Option<String>,
    pub data_referencia: Option<String>,
    pub metodo: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pagina {
    pub total: i64,
    pub itens: Vec<Item>,
}

// SQL da página de cada alvo, em constante: o teste de EXPLAIN (`busca_paginacao`) roda este mesmo texto.
// Prefixo: `texto` normalizado com `\`, `%` e `_` escapados (LIKE com escape padrão `\`); texto vazio lista tudo.
pub const SQL_FAZENDA_PAGINA: &str = "SELECT id, nome FROM app.fazenda
    WHERE empresa_id = $1 AND arquivada_em IS NULL
      AND ($2 = '' OR app.normalizar_texto(nome) LIKE
           replace(replace(replace(app.normalizar_texto($2), '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%')
    ORDER BY CASE WHEN app.normalizar_texto(nome) = app.normalizar_texto($2) THEN 0 ELSE 1 END,
             app.normalizar_texto(nome), id
    LIMIT $3 OFFSET $4";

/// Parâmetros: $1 empresa, $2 fazenda, $3 texto, $4 limite, $5 deslocamento.
pub const SQL_FEICAO_PAGINA: &str = "SELECT f.id, f.chave, f.sub_area_id FROM app.feicao f
    WHERE f.empresa_id = $1 AND f.fazenda_id = $2 AND f.chave IS NOT NULL
      AND app.feicao_vigente(f.id)
      AND ($3 = '' OR app.normalizar_texto(f.chave) LIKE
           replace(replace(replace(app.normalizar_texto($3), '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%')
    ORDER BY CASE WHEN app.normalizar_texto(f.chave) = app.normalizar_texto($3) THEN 0 ELSE 1 END,
             app.normalizar_texto(f.chave), f.id
    LIMIT $4 OFFSET $5";

/// Parâmetros: $1 empresa, $2 fazenda, $3 texto, $4 chave opcional, $5 pessoa, $6 limite, $7 deslocamento.
/// Restrito/oculto segue `atributo_visivel` (027 R10, D158): sem restrito/oculto vale; administrador de plataforma,
/// ou concessão administrador/curador que alcança a sub-área, lê sempre; técnico e usuário só com categoria efetiva.
/// Vínculos avaliados uma vez por consulta, no instante da consulta (`statement_timestamp`, não o início da
/// transação), para que concessão temporária que expira depois do BEGIN deixe de valer (regressão em busca_acesso).
/// Alcance igual ao de `app.autorizado` e de `catalogo.rs`: concessão de empresa (fazenda nula) vale para todas as
/// fazendas; concessão local cobre a própria sub-área e as descendentes.
pub const SQL_ATRIBUTO_PAGINA: &str = "WITH vinculos AS MATERIALIZED (
    SELECT * FROM app.vinculos_com_base($5, statement_timestamp())
), filtrado AS MATERIALIZED (
    SELECT val.id, val.chave, val.valor, val.sub_area_id, f.id AS feicao_id,
           val.origem, val.unidade, val.fonte, val.data_referencia::text AS data_referencia, val.metodo
    FROM app.valor_atributo val
    JOIN app.feicao f ON f.id = val.feicao_id AND f.empresa_id = val.empresa_id
     AND f.fazenda_id = val.fazenda_id
    WHERE val.empresa_id = $1 AND val.fazenda_id = $2 AND val.valor IS NOT NULL
      AND app.feicao_vigente(f.id)
      AND ($4::text IS NULL OR val.chave = $4)
      AND ($3 = '' OR app.normalizar_texto(val.valor) LIKE
           replace(replace(replace(app.normalizar_texto($3), '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%')
      AND (NOT (val.restrito OR val.oculto)
           OR app.administrador_de_plataforma($5)
           OR EXISTS (
               SELECT 1 FROM vinculos vc
               WHERE vc.empresa_id = val.empresa_id
                 AND (vc.fazenda_id IS NULL OR vc.fazenda_id = val.fazenda_id)
                 AND (vc.sub_area_id IS NULL OR vc.sub_area_id = val.sub_area_id OR EXISTS (
                       WITH RECURSIVE descendentes(id, caminho) AS (
                           SELECT s.id, ARRAY[s.id]::bigint[] FROM app.sub_area s
                           WHERE s.empresa_id = val.empresa_id AND s.fazenda_id = val.fazenda_id
                             AND s.pai_id = vc.sub_area_id
                           UNION ALL
                           SELECT s.id, d.caminho || s.id FROM app.sub_area s
                           JOIN descendentes d ON s.pai_id = d.id
                           WHERE s.empresa_id = val.empresa_id AND s.fazenda_id = val.fazenda_id
                             AND NOT s.id = ANY(d.caminho)
                       )
                       SELECT 1 FROM descendentes WHERE id = val.sub_area_id))
                 AND (vc.base IN ('administrador', 'curador')
                      OR (val.categoria IS NOT NULL AND val.categoria = ANY(vc.categorias)))))
), total AS (
    SELECT count(*) AS n FROM filtrado
)
SELECT total.n, pagina.id, pagina.chave, pagina.valor, pagina.sub_area_id, pagina.feicao_id,
       pagina.origem, pagina.unidade, pagina.fonte, pagina.data_referencia, pagina.metodo
    FROM total
    LEFT JOIN LATERAL (
        SELECT * FROM filtrado
        ORDER BY CASE WHEN app.normalizar_texto(valor) = app.normalizar_texto($3) THEN 0 ELSE 1 END,
                 app.normalizar_texto(valor), chave, id
        LIMIT $6 OFFSET $7
    ) pagina ON true
    ORDER BY CASE WHEN app.normalizar_texto(pagina.valor) = app.normalizar_texto($3) THEN 0 ELSE 1 END,
             app.normalizar_texto(pagina.valor), pagina.chave, pagina.id";

// Contagem com o mesmo filtro das páginas acima (sem ORDER BY, LIMIT e OFFSET).
const SQL_FAZENDA_TOTAL: &str = "SELECT count(*) FROM app.fazenda
    WHERE empresa_id = $1 AND arquivada_em IS NULL
      AND ($2 = '' OR app.normalizar_texto(nome) LIKE
           replace(replace(replace(app.normalizar_texto($2), '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%')";

const SQL_FEICAO_TOTAL: &str = "SELECT count(*) FROM app.feicao f
    WHERE f.empresa_id = $1 AND f.fazenda_id = $2 AND f.chave IS NOT NULL
      AND app.feicao_vigente(f.id)
      AND ($3 = '' OR app.normalizar_texto(f.chave) LIKE
           replace(replace(replace(app.normalizar_texto($3), '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%')";

/// Imóvel = fazenda da empresa, não arquivada, visível pela RLS de `fazenda_escopo`.
pub async fn buscar_imoveis(
    tx: &mut Transaction<'_, Postgres>,
    empresa_id: i64,
    pedido: &Pedido,
) -> Result<Pagina, sqlx::Error> {
    let total: i64 = sqlx::query_scalar(SQL_FAZENDA_TOTAL)
        .bind(empresa_id)
        .bind(&pedido.texto)
        .fetch_one(&mut **tx)
        .await?;
    let linhas: Vec<(i64, String)> = sqlx::query_as(SQL_FAZENDA_PAGINA)
        .bind(empresa_id)
        .bind(&pedido.texto)
        .bind(pedido.tamanho)
        .bind(pedido.deslocamento())
        .fetch_all(&mut **tx)
        .await?;
    let itens = linhas
        .into_iter()
        .map(|(id, nome)| Item {
            identificador: id,
            nome,
            empresa_id,
            fazenda_id: Some(id),
            sub_area_id: None,
            feicao_id: None,
            valor: None,
            rastreio: None,
        })
        .collect();
    Ok(Pagina { total, itens })
}

/// Feição vigente da fazenda. A chave é o nome da feição (índice `feicao_chave_normalizada_idx`, 0002).
pub async fn buscar_feicoes(
    tx: &mut Transaction<'_, Postgres>,
    empresa_id: i64,
    fazenda_id: i64,
    pedido: &Pedido,
) -> Result<Pagina, sqlx::Error> {
    let total: i64 = sqlx::query_scalar(SQL_FEICAO_TOTAL)
        .bind(empresa_id)
        .bind(fazenda_id)
        .bind(&pedido.texto)
        .fetch_one(&mut **tx)
        .await?;
    let linhas: Vec<(i64, String, Option<i64>)> = sqlx::query_as(SQL_FEICAO_PAGINA)
        .bind(empresa_id)
        .bind(fazenda_id)
        .bind(&pedido.texto)
        .bind(pedido.tamanho)
        .bind(pedido.deslocamento())
        .fetch_all(&mut **tx)
        .await?;
    let itens = linhas
        .into_iter()
        .map(|(id, chave, sub_area_id)| Item {
            identificador: id,
            nome: chave,
            empresa_id,
            fazenda_id: Some(fazenda_id),
            sub_area_id,
            feicao_id: Some(id),
            valor: None,
            rastreio: None,
        })
        .collect();
    Ok(Pagina { total, itens })
}

/// Linha de `SQL_ATRIBUTO_PAGINA`: total (sempre presente) e colunas da página (nulas quando a página está vazia).
type LinhaAtributo = (
    i64,
    Option<i64>,
    Option<String>,
    Option<String>,
    Option<i64>,
    Option<i64>,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
);

/// Monta o item de atributo. A rastreabilidade existe sempre que a linha existe: `origem` nula não apaga
/// unidade, fonte, data e método (o rótulo "Sem informação" de `origem` é do `web`).
fn item_de_atributo(empresa_id: i64, fazenda_id: i64, linha: LinhaAtributo) -> Option<Item> {
    let (_, id, chave, valor, sub_area_id, feicao_id, origem, unidade, fonte, data, metodo) = linha;
    Some(Item {
        identificador: id?,
        nome: chave?,
        empresa_id,
        fazenda_id: Some(fazenda_id),
        sub_area_id,
        feicao_id,
        valor: Some(valor?),
        rastreio: Some(Rastreio {
            origem,
            unidade,
            fonte,
            data_referencia: data,
            metodo,
        }),
    })
}

/// Atributo com valor preenchido, na feição vigente e autorizada da fazenda (ver `SQL_ATRIBUTO_PAGINA`).
/// Total e página saem da mesma instrução SQL, com o mesmo instante de autorização.
pub async fn buscar_atributos(
    tx: &mut Transaction<'_, Postgres>,
    empresa_id: i64,
    fazenda_id: i64,
    pessoa: i64,
    pedido: &Pedido,
) -> Result<Pagina, sqlx::Error> {
    let linhas: Vec<LinhaAtributo> = sqlx::query_as(SQL_ATRIBUTO_PAGINA)
        .bind(empresa_id)
        .bind(fazenda_id)
        .bind(&pedido.texto)
        .bind(pedido.chave.as_deref())
        .bind(pessoa)
        .bind(pedido.tamanho)
        .bind(pedido.deslocamento())
        .fetch_all(&mut **tx)
        .await?;
    let total = linhas.first().map_or(0, |linha| linha.0);
    let itens = linhas
        .into_iter()
        .filter_map(|linha| item_de_atributo(empresa_id, fazenda_id, linha))
        .collect();
    Ok(Pagina { total, itens })
}

/// A fazenda aparece para a pessoa: a linha da fazenda ou uma sub-área dela passa pela RLS. Sem isso, 404.
pub async fn fazenda_visivel(
    tx: &mut Transaction<'_, Postgres>,
    empresa_id: i64,
    fazenda_id: i64,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM app.fazenda WHERE id = $2 AND empresa_id = $1)
             OR EXISTS (SELECT 1 FROM app.sub_area WHERE empresa_id = $1 AND fazenda_id = $2)",
    )
    .bind(empresa_id)
    .bind(fazenda_id)
    .fetch_one(&mut **tx)
    .await
}

/// A empresa aparece para a pessoa: a linha da empresa, uma fazenda ou uma sub-área dela passa pela RLS.
pub async fn empresa_visivel(
    tx: &mut Transaction<'_, Postgres>,
    empresa_id: i64,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM app.empresa WHERE id = $1)
             OR EXISTS (SELECT 1 FROM app.fazenda WHERE empresa_id = $1)
             OR EXISTS (SELECT 1 FROM app.sub_area WHERE empresa_id = $1)",
    )
    .bind(empresa_id)
    .fetch_one(&mut **tx)
    .await
}

/// Raster autorizado (RLS, inclusive sub-área D121) cuja extensão cobre o ponto. Ordem por id: o menor vence.
/// `crs_epsg` já validado (4326 ou 4674); o ponto vai para 4326 antes da comparação com a extensão.
pub async fn raster_que_cobre(
    tx: &mut Transaction<'_, Postgres>,
    empresa_id: i64,
    fazenda_id: i64,
    lon: f64,
    lat: f64,
    crs_epsg: u32,
) -> Result<Option<i64>, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT id FROM app.raster_fonte
         WHERE empresa_id = $1 AND fazenda_id = $2
           AND ST_Covers(extensao, ST_Transform(ST_SetSRID(ST_MakePoint($3, $4), $5), 4326))
         ORDER BY id
         LIMIT 1",
    )
    .bind(empresa_id)
    .bind(fazenda_id)
    .bind(lon)
    .bind(lat)
    .bind(i32::try_from(crs_epsg).unwrap_or(0))
    .fetch_optional(&mut **tx)
    .await
}

/// Ponto dentro da extensão das feições vigentes autorizadas da fazenda (R24: "dentro da extensão sem feição"
/// é `ausente`, fora dela é `fora_da_extensao`). A extensão é o envelope (ST_Extent) das feições que a pessoa
/// vê pela RLS de `feicao` e `feicao_vigente` (D121), então não revela área de feição que ela não lê.
pub async fn dentro_da_extensao_de_feicoes(
    tx: &mut Transaction<'_, Postgres>,
    empresa_id: i64,
    fazenda_id: i64,
    lon: f64,
    lat: f64,
    crs_epsg: u32,
) -> Result<bool, sqlx::Error> {
    // Caixa (bbox) por ST_XMin/XMax/YMin/YMax: vale também para extensão degenerada (uma feição só). Sem feição
    // visível, `ST_Extent` é nulo e a comparação dá nulo, que o COALESCE torna falso.
    sqlx::query_scalar(
        "WITH ponto AS (
            SELECT ST_Transform(ST_SetSRID(ST_MakePoint($3, $4), $5), 4326) AS g
        ), extensao AS (
            SELECT ST_Extent(f.geometria) AS caixa FROM app.feicao f
            WHERE f.empresa_id = $1 AND f.fazenda_id = $2 AND app.feicao_vigente(f.id)
        )
        SELECT COALESCE(
            ST_X(ponto.g) BETWEEN ST_XMin(extensao.caixa) AND ST_XMax(extensao.caixa)
            AND ST_Y(ponto.g) BETWEEN ST_YMin(extensao.caixa) AND ST_YMax(extensao.caixa),
            false)
        FROM ponto, extensao",
    )
    .bind(empresa_id)
    .bind(fazenda_id)
    .bind(lon)
    .bind(lat)
    .bind(i32::try_from(crs_epsg).unwrap_or(0))
    .fetch_one(&mut **tx)
    .await
}

#[cfg(test)]
mod testes {
    use super::*;

    fn linha(origem: Option<&str>, fonte: Option<&str>) -> LinhaAtributo {
        (
            1,
            Some(7),
            Some("ph".to_owned()),
            Some("6,2".to_owned()),
            Some(101),
            Some(91),
            origem.map(str::to_owned),
            Some("pH".to_owned()),
            fonte.map(str::to_owned),
            Some("2026-01-15".to_owned()),
            Some("Análise de solo".to_owned()),
        )
    }

    // Regressão: `origem` nula com `fonte` preenchida devolvia rastreio None e perdia unidade, fonte, data e método.
    #[test]
    fn origem_nula_com_fonte_preenchida_preserva_os_metadados() {
        let item = item_de_atributo(10, 20, linha(None, Some("Laudo 2026"))).unwrap();
        let rastreio = item.rastreio.expect("rastreio existe mesmo sem origem");
        assert_eq!(rastreio.origem, None);
        assert_eq!(rastreio.fonte.as_deref(), Some("Laudo 2026"));
        assert_eq!(rastreio.unidade.as_deref(), Some("pH"));
        assert_eq!(rastreio.data_referencia.as_deref(), Some("2026-01-15"));
        assert_eq!(rastreio.metodo.as_deref(), Some("Análise de solo"));
    }

    #[test]
    fn origem_presente_vai_ao_rastreio() {
        let item = item_de_atributo(10, 20, linha(Some("medicao"), Some("Laudo"))).unwrap();
        assert_eq!(item.rastreio.unwrap().origem.as_deref(), Some("medicao"));
    }

    // Linha de página vazia (total existe, colunas nulas) não vira item.
    #[test]
    fn linha_sem_pagina_nao_vira_item() {
        let vazia: LinhaAtributo = (
            3, None, None, None, None, None, None, None, None, None, None,
        );
        assert!(item_de_atributo(10, 20, vazia).is_none());
    }

    // A ordem externa repete a interna: o LEFT JOIN LATERAL põe uma linha por item da página, e sem o ORDER BY externo
    // a ordem da página não é garantida. Compara os dois trechos sem espaço e sem o prefixo `pagina.`.
    #[test]
    fn ordem_externa_repete_a_interna_depois_do_lateral() {
        let interna = SQL_ATRIBUTO_PAGINA
            .split("ORDER BY")
            .nth(1)
            .and_then(|t| t.split("LIMIT").next())
            .expect("ORDER BY interno");
        let externa = SQL_ATRIBUTO_PAGINA
            .split("pagina ON true")
            .nth(1)
            .expect("trecho externo após o LATERAL");
        assert!(externa.contains("ORDER BY"), "falta ORDER BY externo");
        let normalizar = |t: &str| {
            t.replace("pagina.", "")
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
        };
        let externa_ordem = normalizar(externa.split("ORDER BY").nth(1).expect("ORDER BY externo"));
        assert_eq!(externa_ordem, normalizar(interna));
    }
}
