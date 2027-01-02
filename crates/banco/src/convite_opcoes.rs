//! Opções de convite de quem chama (spec 021 Fase 4): cargos, categorias e lugares (empresa inteira, fazenda, sub-área)
//! em que a pessoa pode convidar. A decisão é do banco, com `app.combinacoes_de_convite` (migração 0021, a mesma regra
//! de `app.pode_convidar`) e a pessoa do contexto da transação. Sem concessão vigente na empresa a resposta é `SemAcesso`
//! (404 na web, igual ao de fora do escopo); com concessão, mas sem nenhum convite possível, `SemAlcance` (403). Sem CPF
//! nem dado de pessoa.

use crate::ErroBanco;
use crate::empresa::transacao_do_solicitante;
use sqlx::PgPool;

/// Cargo que a pessoa pode conceder em pelo menos um lugar.
#[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
pub struct CargoOpcao {
    pub id: i64,
    pub nome: String,
    pub base: String,
}

/// Categoria de dado que a pessoa pode pedir em pelo menos um convite.
#[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
pub struct CategoriaOpcao {
    pub id: i64,
    pub nome: String,
}

/// Lugar onde a pessoa pode convidar algum cargo. `fazenda_id` e `sub_area_id` nulos quando o lugar é a empresa inteira
/// ou a fazenda inteira. `onde` tem o mesmo texto da lista de convites enviados (`Empresa inteira`, `Fazenda A`,
/// `Fazenda A › Sub-área Norte`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LugarOpcao {
    pub fazenda_id: Option<i64>,
    pub sub_area_id: Option<i64>,
    pub onde: String,
}

/// Uma combinação permitida (cargo, lugar) e o grupo de categorias que uma concessão de quem convida aceita nela.
/// `fim_limite` é o prazo máximo do convite (`None` = convite aberto permitido). Várias linhas para o mesmo par/cargo
/// representam concessões diferentes; o convite passa se couber em qualquer uma delas.
#[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
pub struct CombinacaoOpcao {
    pub cargo_id: i64,
    pub fazenda_id: Option<i64>,
    pub sub_area_id: Option<i64>,
    /// Instante máximo em RFC 3339 UTC, quando a concessão de quem convida tem prazo; `None` quando aceita convite aberto.
    pub fim_limite: Option<String>,
    /// Ids das categorias ativas que essa concessão aceita para o cargo/lugar; vazio quando o cargo não aceita categoria.
    pub categorias: Vec<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Opcoes {
    pub cargos: Vec<CargoOpcao>,
    pub categorias: Vec<CategoriaOpcao>,
    pub lugares: Vec<LugarOpcao>,
    pub combinacoes: Vec<CombinacaoOpcao>,
}

/// Resultado de `opcoes_de_convite`: as opções, ou a recusa que a web traduz (404 sem concessão, 403 sem convite possível).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Resposta {
    Opcoes(Opcoes),
    SemAcesso,
    SemAlcance,
}

/// Opções de convite de `quem` na `empresa`. Uma transação; os candidatos saem das leituras SECURITY DEFINER e as
/// combinações permitidas de `app.combinacoes_de_convite`, numa consulta só, independente do número de cargos, lugares e
/// categorias. A regra de prazo e de categorias por combinação espelha `app.pode_convidar_de`.
pub async fn opcoes_de_convite(
    pool: &PgPool,
    quem: i64,
    empresa: i64,
    segredo: &[u8],
) -> Result<Resposta, ErroBanco> {
    let mut tx = transacao_do_solicitante(pool, quem, segredo).await?;
    // Administrador de plataforma passa mesmo sem concessão na empresa (`app.de_plataforma_de_quem`, 0021; o papel app
    // não tem EXECUTE em `app.plataforma_de_quem`). A existência da empresa é lida na função SECURITY DEFINER do alcance
    // (a RLS de `app.empresa` esconderia a linha para quem não tem `ver`).
    let com_concessao: bool = sqlx::query_scalar(
        "SELECT (app.de_plataforma_de_quem() AND EXISTS (SELECT 1 FROM app.alcance_pessoas_com_empresa($2))) \
         OR EXISTS (SELECT 1 FROM app.concessao c WHERE c.pessoa_id = $1 \
         AND c.empresa_id = $2 AND c.revogada_em IS NULL AND (c.fim IS NULL OR c.fim > now()))",
    )
    .bind(quem)
    .bind(empresa)
    .fetch_one(&mut *tx)
    .await?;
    if !com_concessao {
        tx.commit().await?;
        return Ok(Resposta::SemAcesso);
    }
    // Leituras pela função SECURITY DEFINER, coerentes com `app.pode_convidar`: a RLS dessas tabelas pede `ver` na
    // empresa inteira, e o convidante sem `ver` lia zero linha e recebia 403. A categoria arquivada é filtrada na função
    // (`arquivada_em IS NULL`), como a ativa_para_nova_opcao do Django.
    let (cargos, categorias, fazendas, subs) = candidatos(&mut tx, empresa).await?;
    // Uma consulta só para todas as combinações permitidas: o prazo e o grupo de categorias de cada concessão de quem
    // convida. Antes era uma chamada de `app.pode_convidar` por (cargo, lugar) e por (categoria, lugar, cargo).
    let combinacoes = combinacoes(&mut tx, empresa).await?;
    tx.commit().await?;

    let Some(opcoes) = montar(cargos, categorias, &fazendas, &subs, combinacoes) else {
        return Ok(Resposta::SemAlcance);
    };
    Ok(Resposta::Opcoes(opcoes))
}

type Candidatos = (
    Vec<CargoOpcao>,
    Vec<CategoriaOpcao>,
    Vec<(i64, String)>,
    Vec<(i64, i64, String)>,
);

async fn candidatos(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    empresa: i64,
) -> Result<Candidatos, ErroBanco> {
    let cargos = sqlx::query_as("SELECT id, nome, base FROM app.cargos_para_convite($1)")
        .bind(empresa)
        .fetch_all(&mut **tx)
        .await?;
    let categorias = sqlx::query_as("SELECT id, nome FROM app.categorias_para_convite($1)")
        .bind(empresa)
        .fetch_all(&mut **tx)
        .await?;
    let fazendas = sqlx::query_as("SELECT id, nome FROM app.fazendas_para_convite($1)")
        .bind(empresa)
        .fetch_all(&mut **tx)
        .await?;
    let subs = sqlx::query_as("SELECT id, fazenda_id, nome FROM app.sub_areas_para_convite($1)")
        .bind(empresa)
        .fetch_all(&mut **tx)
        .await?;
    Ok((cargos, categorias, fazendas, subs))
}

async fn combinacoes(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    empresa: i64,
) -> Result<Vec<CombinacaoOpcao>, ErroBanco> {
    Ok(sqlx::query_as(
        "SELECT DISTINCT cargo_id, fazenda_id, sub_area_id, \
                to_char(fim_limite AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') AS fim_limite, \
                categorias \
           FROM app.combinacoes_de_convite($1) \
          ORDER BY cargo_id, fazenda_id NULLS FIRST, sub_area_id NULLS FIRST, fim_limite NULLS FIRST, categorias",
    )
    .bind(empresa)
    .fetch_all(&mut **tx)
    .await?)
}

fn montar(
    cargos: Vec<CargoOpcao>,
    categorias: Vec<CategoriaOpcao>,
    fazendas: &[(i64, String)],
    subs: &[(i64, i64, String)],
    combinacoes: Vec<CombinacaoOpcao>,
) -> Option<Opcoes> {
    let cargos_ok = cargos
        .into_iter()
        .filter(|cargo| combinacoes.iter().any(|c| c.cargo_id == cargo.id))
        .collect();
    let lugares_ok = lugares_candidatos(fazendas, subs)
        .into_iter()
        .filter(|lugar| {
            combinacoes
                .iter()
                .any(|c| c.fazenda_id == lugar.fazenda_id && c.sub_area_id == lugar.sub_area_id)
        })
        .collect::<Vec<_>>();
    if lugares_ok.is_empty() {
        return None;
    }
    let categorias_ok = categorias
        .into_iter()
        .filter(|categoria| {
            combinacoes
                .iter()
                .any(|c| c.categorias.contains(&categoria.id))
        })
        .collect();
    Some(Opcoes {
        cargos: cargos_ok,
        categorias: categorias_ok,
        lugares: lugares_ok,
        combinacoes,
    })
}

// Lugares candidatos: empresa inteira, cada fazenda não arquivada e cada sub-área de fazenda visível. Sub-área de fazenda
// arquivada (ou fora da lista) não entra.
fn lugares_candidatos(fazendas: &[(i64, String)], subs: &[(i64, i64, String)]) -> Vec<LugarOpcao> {
    let mut lugares = vec![LugarOpcao {
        fazenda_id: None,
        sub_area_id: None,
        onde: "Empresa inteira".to_owned(),
    }];
    for (fazenda, nome) in fazendas {
        lugares.push(LugarOpcao {
            fazenda_id: Some(*fazenda),
            sub_area_id: None,
            onde: nome.clone(),
        });
    }
    for (sub, fazenda, nome) in subs {
        if let Some((_, nome_fazenda)) = fazendas.iter().find(|(id, _)| id == fazenda) {
            lugares.push(LugarOpcao {
                fazenda_id: Some(*fazenda),
                sub_area_id: Some(*sub),
                onde: format!("{nome_fazenda} › {nome}"),
            });
        }
    }
    lugares
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lugares_candidatos_tem_empresa_fazenda_e_sub_area_com_nome() {
        let fazendas = vec![(1, "Fazenda A".to_owned())];
        let subs = vec![(9, 1, "Norte".to_owned()), (8, 2, "Órfã".to_owned())];
        let lugares = lugares_candidatos(&fazendas, &subs);
        let ondes: Vec<&str> = lugares.iter().map(|l| l.onde.as_str()).collect();
        assert_eq!(
            ondes,
            vec!["Empresa inteira", "Fazenda A", "Fazenda A › Norte"]
        );
        assert_eq!(lugares[2].sub_area_id, Some(9));
    }
}
