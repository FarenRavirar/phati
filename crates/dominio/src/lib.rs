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
}
