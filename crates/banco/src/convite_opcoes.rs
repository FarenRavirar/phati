//! Opções de convite de quem chama (spec 021 Fase 4): cargos, categorias e lugares (empresa inteira, fazenda, sub-área)
//! em que a pessoa pode convidar. A decisão é do banco, com `app.pode_convidar` (migração 0013, a mesma regra do convite
//! por CPF e do aceite) e a pessoa do contexto da transação. Sem concessão vigente na empresa a resposta é `SemAcesso`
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Opcoes {
    pub cargos: Vec<CargoOpcao>,
    pub categorias: Vec<CategoriaOpcao>,
    pub lugares: Vec<LugarOpcao>,
}

/// Resultado de `opcoes_de_convite`: as opções, ou a recusa que a web traduz (404 sem concessão, 403 sem convite possível).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Resposta {
    Opcoes(Opcoes),
    SemAcesso,
    SemAlcance,
}

/// Opções de convite de `quem` na `empresa`. Uma transação; `app.pode_convidar` decide cada par (cargo, lugar) e cada
/// categoria. Custo: cargos × lugares consultas, aceitável para a empresa atual (dezenas de lugares).
// shortcut: uma consulta por par (cargo, lugar), subir para função SQL quando a empresa passar de algumas centenas de lugares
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
    let cargos: Vec<CargoOpcao> =
        sqlx::query_as("SELECT id, nome, base FROM app.cargos_para_convite($1)")
            .bind(empresa)
            .fetch_all(&mut *tx)
            .await?;
    let categorias: Vec<CategoriaOpcao> =
        sqlx::query_as("SELECT id, nome FROM app.categorias_para_convite($1)")
            .bind(empresa)
            .fetch_all(&mut *tx)
            .await?;
    let fazendas: Vec<(i64, String)> =
        sqlx::query_as("SELECT id, nome FROM app.fazendas_para_convite($1)")
            .bind(empresa)
            .fetch_all(&mut *tx)
            .await?;
    let subs: Vec<(i64, i64, String)> =
        sqlx::query_as("SELECT id, fazenda_id, nome FROM app.sub_areas_para_convite($1)")
            .bind(empresa)
            .fetch_all(&mut *tx)
            .await?;

    let lugares = lugares_candidatos(&fazendas, &subs);
    let (cargos_ok, lugares_ok) = cargos_e_lugares(&mut tx, &cargos, empresa, &lugares).await?;
    let categorias_ok =
        categorias_pedidas(&mut tx, &categorias, &cargos, empresa, &lugares).await?;
    tx.commit().await?;
    if lugares_ok.is_empty() {
        return Ok(Resposta::SemAlcance);
    }
    Ok(Resposta::Opcoes(Opcoes {
        cargos: cargos_ok,
        categorias: categorias_ok,
        lugares: lugares_ok,
    }))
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

// Cargos concedíveis (em algum lugar) e os lugares com algum cargo concedível, sem categoria pedida.
async fn cargos_e_lugares(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    cargos: &[CargoOpcao],
    empresa: i64,
    lugares: &[LugarOpcao],
) -> Result<(Vec<CargoOpcao>, Vec<LugarOpcao>), ErroBanco> {
    let mut cargos_ok: Vec<CargoOpcao> = Vec::new();
    let mut lugares_ok: Vec<LugarOpcao> = Vec::new();
    for lugar in lugares {
        let mut algum_cargo = false;
        for cargo in cargos {
            if pode(tx, cargo.id, empresa, lugar, &[]).await? {
                algum_cargo = true;
                if !cargos_ok.iter().any(|c| c.id == cargo.id) {
                    cargos_ok.push(cargo.clone());
                }
            }
        }
        if algum_cargo {
            lugares_ok.push(lugar.clone());
        }
    }
    Ok((cargos_ok, lugares_ok))
}

// Categoria pedível se algum (cargo, lugar) aceita o convite com ela. Sem cargo ou lugar, nenhuma.
async fn categorias_pedidas(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    categorias: &[CategoriaOpcao],
    cargos: &[CargoOpcao],
    empresa: i64,
    lugares: &[LugarOpcao],
) -> Result<Vec<CategoriaOpcao>, ErroBanco> {
    let mut categorias_ok: Vec<CategoriaOpcao> = Vec::new();
    for categoria in categorias {
        let mut pedivel = false;
        'busca: for lugar in lugares {
            for cargo in cargos {
                if pode(tx, cargo.id, empresa, lugar, &[categoria.id]).await? {
                    pedivel = true;
                    break 'busca;
                }
            }
        }
        if pedivel {
            categorias_ok.push(categoria.clone());
        }
    }
    Ok(categorias_ok)
}

// `app.pode_convidar` (contexto da transação) para um cargo, lugar e categorias. Sem prazo: o convite aberto.
async fn pode(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    cargo: i64,
    empresa: i64,
    lugar: &LugarOpcao,
    categorias: &[i64],
) -> Result<bool, ErroBanco> {
    Ok(sqlx::query_scalar(
        "SELECT app.pode_convidar($1, $2, $3, $4, NULL::timestamptz, $5::bigint[])",
    )
    .bind(cargo)
    .bind(empresa)
    .bind(lugar.fazenda_id)
    .bind(lugar.sub_area_id)
    .bind(categorias)
    .fetch_one(&mut **tx)
    .await?)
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
