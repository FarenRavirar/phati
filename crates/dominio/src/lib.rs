//! Regras de domínio puras, sem IO (spec 019, plan.md §"Molde da fatia (R1)").

/// Área informada, em hectares, já validada. Só existe com valor finito e não negativo.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Area(f64);

impl Area {
    /// Valor em hectares.
    pub fn hectares(self) -> f64 {
        self.0
    }
}

/// Motivo de uma área recusada.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErroArea {
    /// Nenhum valor informado. Ausente não é zero (AGENTS.md §Código).
    Ausente,
    /// Valor menor que zero.
    Negativa,
    /// NaN ou infinito.
    NaoFinita,
}

/// Valida a área informada: ausente vira `Ausente`, nunca zero; zero é área válida.
pub fn area_informada(valor: Option<f64>) -> Result<Area, ErroArea> {
    let valor = valor.ok_or(ErroArea::Ausente)?;
    if !valor.is_finite() {
        return Err(ErroArea::NaoFinita);
    }
    if valor < 0.0 {
        return Err(ErroArea::Negativa);
    }
    Ok(Area(valor))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Acao {
    Ver,
    Editar,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Alvo {
    Empresa(i64),
    Fazenda {
        empresa_id: i64,
        fazenda_id: i64,
    },
    SubArea {
        empresa_id: i64,
        fazenda_id: i64,
        sub_area_id: i64,
    },
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Autorizacao {
    pub pessoa_id: i64,
    pub empresa_id: i64,
    pub fazenda_id: Option<i64>,
    pub sub_area_id: Option<i64>,
    pub pode_ver: bool,
    pub pode_editar: bool,
    pub revogada: bool,
    pub inicio: bool,
    pub fim: bool,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RegraAutorizacao<'a> {
    pub autorizacao: Autorizacao,
    pub categorias: &'a [&'a str],
    pub categoria: Option<&'a str>,
    pub nivel: i32,
    pub nivel_requerido: i32,
}

pub fn pode(pessoa: i64, acao: Acao, alvo: Alvo, autorizacoes: &[Autorizacao]) -> bool {
    autorizacoes
        .iter()
        .any(|a| pode_autorizacao(pessoa, acao, alvo, a, None, 0, 0))
}
pub fn pode_com_regra(regra: RegraAutorizacao<'_>, pessoa: i64, acao: Acao, alvo: Alvo) -> bool {
    pode_autorizacao(
        pessoa,
        acao,
        alvo,
        &regra.autorizacao,
        regra.categoria,
        regra.nivel,
        regra.nivel_requerido,
    ) && regra
        .categoria
        .is_none_or(|c| regra.categorias.contains(&c))
}
fn pode_autorizacao(
    pessoa: i64,
    acao: Acao,
    alvo: Alvo,
    a: &Autorizacao,
    categoria: Option<&str>,
    nivel: i32,
    requerido: i32,
) -> bool {
    if a.pessoa_id != pessoa
        || a.revogada
        || !a.inicio
        || a.fim
        || a.empresa_id != empresa_do_alvo(alvo)
        || nivel < requerido
    {
        return false;
    }
    if !match acao {
        Acao::Ver => a.pode_ver,
        Acao::Editar => a.pode_editar,
    } {
        return false;
    }
    if categoria.is_some() && categoria == Some("") {
        return false;
    }
    match alvo {
        Alvo::Empresa(_) => true,
        Alvo::Fazenda { fazenda_id, .. } => {
            a.fazenda_id.is_none() || a.fazenda_id == Some(fazenda_id)
        }
        Alvo::SubArea {
            fazenda_id,
            sub_area_id,
            ..
        } => {
            a.fazenda_id.is_none()
                || (a.fazenda_id == Some(fazenda_id)
                    && (a.sub_area_id.is_none() || a.sub_area_id == Some(sub_area_id)))
        }
    }
}
fn empresa_do_alvo(alvo: Alvo) -> i64 {
    match alvo {
        Alvo::Empresa(id) => id,
        Alvo::Fazenda { empresa_id, .. } | Alvo::SubArea { empresa_id, .. } => empresa_id,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ausente_nao_vira_zero() {
        assert_eq!(area_informada(None), Err(ErroArea::Ausente));
    }
    #[test]
    fn zero_e_area_valida() {
        assert_eq!(area_informada(Some(0.0)).map(Area::hectares), Ok(0.0));
    }
    #[test]
    fn positivo_e_aceito() {
        assert_eq!(area_informada(Some(12.5)).map(Area::hectares), Ok(12.5));
    }
    #[test]
    fn negativo_e_recusado() {
        assert_eq!(area_informada(Some(-0.1)), Err(ErroArea::Negativa));
    }
    #[test]
    fn nan_e_recusado() {
        assert_eq!(area_informada(Some(f64::NAN)), Err(ErroArea::NaoFinita));
    }
    #[test]
    fn infinito_e_recusado_nos_dois_sinais() {
        assert_eq!(
            area_informada(Some(f64::INFINITY)),
            Err(ErroArea::NaoFinita)
        );
        assert_eq!(
            area_informada(Some(f64::NEG_INFINITY)),
            Err(ErroArea::NaoFinita)
        );
    }
    #[test]
    fn permissao_exige_acao_escopo_e_vigencia() {
        let a = Autorizacao {
            pessoa_id: 7,
            empresa_id: 1,
            fazenda_id: Some(2),
            sub_area_id: Some(3),
            pode_ver: true,
            pode_editar: false,
            revogada: false,
            inicio: true,
            fim: false,
        };
        assert!(pode(
            7,
            Acao::Ver,
            Alvo::SubArea {
                empresa_id: 1,
                fazenda_id: 2,
                sub_area_id: 3
            },
            &[a]
        ));
        assert!(!pode(
            7,
            Acao::Editar,
            Alvo::Fazenda {
                empresa_id: 1,
                fazenda_id: 2
            },
            &[a]
        ));
        assert!(!pode(
            7,
            Acao::Ver,
            Alvo::Fazenda {
                empresa_id: 9,
                fazenda_id: 2
            },
            &[a]
        ));
    }
}
