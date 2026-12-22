//! Coordenada de entrada da consulta e da busca (spec 020 T5.5.2, R24).
//!
//! Texto vindo de fora é `unknown` até passar aqui: CRS explícito (só EPSG:4326 ou EPSG:4674), graus decimais
//! com no máximo 12 caracteres e 7 casas, finitude e faixa (lon -180..180, lat -90..90). Nada aqui toca SQL.

/// CRS aceito na entrada. Qualquer outro código é recusado, nunca assumido.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Crs {
    Wgs84,
    Sirgas2000,
}

impl Crs {
    /// Lê o CRS do texto de entrada (`EPSG:4326` ou `EPSG:4674`).
    pub fn de_texto(texto: &str) -> Result<Crs, ErroCoordenada> {
        match texto {
            "EPSG:4326" => Ok(Crs::Wgs84),
            "EPSG:4674" => Ok(Crs::Sirgas2000),
            _ => Err(ErroCoordenada::CrsNaoPermitido),
        }
    }

    pub fn epsg(self) -> u32 {
        match self {
            Crs::Wgs84 => 4326,
            Crs::Sirgas2000 => 4674,
        }
    }
}

/// Motivo de recusa. Cada variante vira 400 genérico na camada HTTP (T5.5.4).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ErroCoordenada {
    CrsNaoPermitido,
    Ausente,
    TamanhoExcedido,
    CasasExcedidas,
    FormatoInvalido,
    ForaDaFaixa,
}

/// Coordenada validada: graus decimais no CRS informado.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Coordenada {
    pub lon: f64,
    pub lat: f64,
    pub crs: Crs,
}

const TAMANHO_MAXIMO: usize = 12;
const CASAS_MAXIMAS: usize = 7;

/// Valida um grau em texto: `-?\d+(\.\d{1,7})?`, até 12 caracteres, finito e dentro da faixa.
pub fn validar_grau(texto: &str, minimo: f64, maximo: f64) -> Result<f64, ErroCoordenada> {
    if texto.is_empty() {
        return Err(ErroCoordenada::Ausente);
    }
    if texto.chars().count() > TAMANHO_MAXIMO {
        return Err(ErroCoordenada::TamanhoExcedido);
    }
    let corpo = texto.strip_prefix('-').unwrap_or(texto);
    let mut partes = corpo.split('.');
    let inteira = partes.next().unwrap_or("");
    let decimal = partes.next();
    if partes.next().is_some() || inteira.is_empty() || !inteira.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(ErroCoordenada::FormatoInvalido);
    }
    if let Some(casas) = decimal {
        if casas.len() > CASAS_MAXIMAS {
            return Err(ErroCoordenada::CasasExcedidas);
        }
        if casas.is_empty() || !casas.bytes().all(|b| b.is_ascii_digit()) {
            return Err(ErroCoordenada::FormatoInvalido);
        }
    }
    let valor: f64 = texto.parse().map_err(|_| ErroCoordenada::FormatoInvalido)?;
    if !valor.is_finite() || valor < minimo || valor > maximo {
        return Err(ErroCoordenada::ForaDaFaixa);
    }
    Ok(valor)
}

/// Valida a coordenada inteira: CRS primeiro, depois lon e lat.
pub fn validar_coordenada(crs: &str, lon: &str, lat: &str) -> Result<Coordenada, ErroCoordenada> {
    let crs = Crs::de_texto(crs)?;
    let lon = validar_grau(lon, -180.0, 180.0)?;
    let lat = validar_grau(lat, -90.0, 90.0)?;
    Ok(Coordenada { lon, lat, crs })
}
