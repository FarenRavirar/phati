//! Regras puras de território (spec 022 R1 a R4): nome, município, nível e hierarquia da sub-área. Piso:
//! `servidor/territorio/cadastro.py` (`nome_valido`, `municipio_valido`, `criar_sub_area`). Sem IO: o banco lê o pai
//! e grava. O termo de busca não tem regra aqui: a busca valida no banco (`banco::busca::validar_texto`, 400 acima de 100).
use crate::nome_valido;

/// Limite do nome de empresa, fazenda e sub-área (`cadastro.nome_valido`, padrão 200).
pub const LIMITE_NOME: usize = 200;
/// Limite do município da fazenda (`cadastro.municipio_valido`, padrão 200).
pub const LIMITE_MUNICIPIO: usize = 200;
/// Profundidade máxima da divisão da fazenda (`cadastro.NIVEL_MAXIMO`).
pub const NIVEL_MAXIMO: u8 = 3;

/// Motivo de um dado de território recusado.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErroTerritorio {
    /// Nome vazio, só espaços, com NUL ou acima de 200 caracteres.
    NomeInvalido,
    /// Nome com marcação HTML (tag): recusado; `<` e `>` soltos (ex.: "Área < 5 ha") são preservados.
    NomeComMarcacao,
    /// Município com NUL ou acima de 200 caracteres. Vazio é válido.
    MunicipioInvalido,
    /// O pai da sub-área é de outra fazenda.
    PaiDeOutraFazenda,
    /// A sub-área passaria do nível 3.
    NivelMaximo,
    /// Nível fora de 1 a 3.
    NivelInvalido,
    /// Desarquivar alvo que não está arquivado (Django `nao_arquivado`).
    NaoArquivado,
    /// Desarquivar alvo cujo ancestral segue arquivado (Django `ancestral_arquivado`).
    AncestralArquivado,
}

/// Estado do desarquivamento: o próprio alvo tem de estar arquivado e nenhum ancestral pode estar arquivado
/// (Django `cadastro.desarquivar`, `:305-309`). Ordem e mensagens iguais às do Django.
pub fn validar_desarquivamento(
    propria_arquivada: bool,
    ancestral_arquivado: bool,
) -> Result<(), ErroTerritorio> {
    if !propria_arquivada {
        return Err(ErroTerritorio::NaoArquivado);
    }
    if ancestral_arquivado {
        return Err(ErroTerritorio::AncestralArquivado);
    }
    Ok(())
}

/// Indica se o texto contém uma tag HTML reconhecível (`<tag>`, `</tag>`, `<!-- -->`, `<? ?>` ou `<>`).
/// Menor e maior soltos, como em "Área < 5 ha", não são marcação e passam como digitados.
fn contem_tag(texto: &str) -> bool {
    let bytes = texto.as_bytes();
    for inicio in 0..bytes.len() {
        if bytes[inicio] != b'<' {
            continue;
        }
        let mut j = inicio + 1;
        if j < bytes.len() && bytes[j] == b'/' {
            j += 1;
        }
        let marcacao = j < bytes.len()
            && (bytes[j].is_ascii_alphabetic()
                || bytes[j] == b'!'
                || bytes[j] == b'?'
                || bytes[j] == b'>');
        if marcacao && bytes[j..].contains(&b'>') {
            return true;
        }
    }
    false
}

/// Nome de empresa, fazenda, sub-área e cartório: aparado, com 1 a 200 caracteres, sem NUL e sem tag HTML.
/// `<` e `>` soltos são legítimos e ficam como digitados (o Django também guarda como digitado; a saída escapa).
/// Recusado aqui, não só na tela (spec 022 R1 e R11; `AGENTS.md` §Código).
pub fn nome_de_territorio(valor: &str) -> Result<String, ErroTerritorio> {
    let limpo = nome_valido(valor, LIMITE_NOME).ok_or(ErroTerritorio::NomeInvalido)?;
    if contem_tag(&limpo) {
        return Err(ErroTerritorio::NomeComMarcacao);
    }
    Ok(limpo)
}

/// Município aparado. Vazio é válido (a tela mostra "Sem dados"); NUL e mais de 200 caracteres são recusados.
pub fn municipio_de_territorio(valor: &str) -> Result<String, ErroTerritorio> {
    let limpo = valor.trim();
    if limpo.chars().count() > LIMITE_MUNICIPIO || limpo.contains('\0') {
        return Err(ErroTerritorio::MunicipioInvalido);
    }
    Ok(limpo.to_owned())
}

/// Nível da divisão: 1 a 3. Qualquer outro valor, inclusive fora de `i32` para `u8`, é recusado.
pub fn nivel_valido(nivel: i32) -> Result<u8, ErroTerritorio> {
    u8::try_from(nivel)
        .ok()
        .filter(|n| (1..=NIVEL_MAXIMO).contains(n))
        .ok_or(ErroTerritorio::NivelInvalido)
}

impl std::fmt::Display for ErroTerritorio {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NomeInvalido => write!(f, "nome de território inválido"),
            Self::NomeComMarcacao => write!(f, "nome com marcação HTML (tag): remova as tags"),
            Self::MunicipioInvalido => write!(f, "município inválido"),
            Self::PaiDeOutraFazenda => write!(f, "o pai da sub-área é de outra fazenda"),
            Self::NivelMaximo => write!(f, "a sub-área passaria do nível {NIVEL_MAXIMO}"),
            Self::NivelInvalido => write!(f, "nível fora de 1 a {NIVEL_MAXIMO}"),
            Self::NaoArquivado => write!(f, "O item não está arquivado."),
            Self::AncestralArquivado => write!(f, "Desarquive o item de cima antes."),
        }
    }
}

impl std::error::Error for ErroTerritorio {}

/// Pai de uma sub-área, lido do banco: a fazenda dele e o nível gravado.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PaiSubArea {
    pub fazenda_id: i64,
    pub nivel: u8,
}

/// Nível da sub-área nova: 1 na raiz da fazenda; filha do pai, nível do pai mais 1. Pai de outra fazenda e
/// profundidade acima de 3 são recusados (a checagem de fazenda vem antes, como no Django).
pub fn nivel_da_sub_area(fazenda_id: i64, pai: Option<PaiSubArea>) -> Result<u8, ErroTerritorio> {
    let Some(pai) = pai else {
        return Ok(1);
    };
    if pai.fazenda_id != fazenda_id {
        return Err(ErroTerritorio::PaiDeOutraFazenda);
    }
    let nivel_do_pai = nivel_valido(i32::from(pai.nivel))?;
    let nivel = nivel_do_pai + 1;
    if nivel > NIVEL_MAXIMO {
        return Err(ErroTerritorio::NivelMaximo);
    }
    Ok(nivel)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nome_aparado_e_aceito_ate_o_limite() {
        assert_eq!(
            nome_de_territorio("  Fazenda Sintética  ").as_deref(),
            Ok("Fazenda Sintética")
        );
        assert_eq!(
            nome_de_territorio(&"a".repeat(200)).map(|n| n.len()),
            Ok(200)
        );
    }

    #[test]
    fn nome_com_menor_ou_maior_legitimo_e_preservado_como_digitado() {
        assert_eq!(
            nome_de_territorio("Área < 5 ha").as_deref(),
            Ok("Área < 5 ha")
        );
        assert_eq!(nome_de_territorio("Lote > 2").as_deref(), Ok("Lote > 2"));
        assert_eq!(
            nome_de_territorio("  x < y > z  ").as_deref(),
            Ok("x < y > z")
        );
    }

    #[test]
    fn nome_com_tag_html_e_recusado_com_erro_claro() {
        for nome in [
            "  <script>alert(1)</script>  ",
            "Fazenda <b>Boa</b>",
            "Fim </span>",
            "<!-- comentario -->",
            "<>",
        ] {
            assert_eq!(
                nome_de_territorio(nome),
                Err(ErroTerritorio::NomeComMarcacao),
                "{nome:?}"
            );
        }
    }

    #[test]
    fn nome_vazio_so_espacos_nul_ou_longo_e_recusado() {
        assert_eq!(nome_de_territorio(""), Err(ErroTerritorio::NomeInvalido));
        assert_eq!(nome_de_territorio("   "), Err(ErroTerritorio::NomeInvalido));
        assert_eq!(
            nome_de_territorio("ab\0cd"),
            Err(ErroTerritorio::NomeInvalido)
        );
        assert_eq!(
            nome_de_territorio(&"a".repeat(201)),
            Err(ErroTerritorio::NomeInvalido)
        );
    }

    #[test]
    fn municipio_vazio_e_valido_e_aparado() {
        assert_eq!(municipio_de_territorio(""), Ok(String::new()));
        assert_eq!(municipio_de_territorio("   "), Ok(String::new()));
        assert_eq!(
            municipio_de_territorio("  Ponta Grossa "),
            Ok("Ponta Grossa".to_owned())
        );
        assert_eq!(
            municipio_de_territorio(&"m".repeat(200)).map(|m| m.len()),
            Ok(200)
        );
    }

    #[test]
    fn municipio_com_nul_ou_longo_e_recusado() {
        assert_eq!(
            municipio_de_territorio("ab\0"),
            Err(ErroTerritorio::MunicipioInvalido)
        );
        assert_eq!(
            municipio_de_territorio(&"m".repeat(201)),
            Err(ErroTerritorio::MunicipioInvalido)
        );
    }

    #[test]
    fn nivel_aceita_so_de_1_a_3() {
        for nivel in [1, 2, 3] {
            assert_eq!(nivel_valido(nivel), Ok(nivel as u8));
        }
        for nivel in [0, -1, 4, i32::MAX] {
            assert_eq!(
                nivel_valido(nivel),
                Err(ErroTerritorio::NivelInvalido),
                "{nivel}"
            );
        }
    }

    #[test]
    fn sub_area_raiz_e_nivel_1() {
        assert_eq!(nivel_da_sub_area(2, None), Ok(1));
    }

    #[test]
    fn filha_ganha_nivel_do_pai_mais_1_ate_o_3() {
        let pai1 = PaiSubArea {
            fazenda_id: 2,
            nivel: 1,
        };
        let pai2 = PaiSubArea {
            fazenda_id: 2,
            nivel: 2,
        };
        assert_eq!(nivel_da_sub_area(2, Some(pai1)), Ok(2));
        assert_eq!(nivel_da_sub_area(2, Some(pai2)), Ok(3));
    }

    #[test]
    fn profundidade_acima_de_3_e_recusada() {
        let pai3 = PaiSubArea {
            fazenda_id: 2,
            nivel: 3,
        };
        assert_eq!(
            nivel_da_sub_area(2, Some(pai3)),
            Err(ErroTerritorio::NivelMaximo)
        );
    }

    #[test]
    fn pai_de_outra_fazenda_e_recusado_antes_do_nivel() {
        let outra = PaiSubArea {
            fazenda_id: 9,
            nivel: 3,
        };
        assert_eq!(
            nivel_da_sub_area(2, Some(outra)),
            Err(ErroTerritorio::PaiDeOutraFazenda)
        );
    }

    #[test]
    fn desarquivar_exige_alvo_arquivado_e_sem_ancestral_arquivado() {
        assert_eq!(validar_desarquivamento(true, false), Ok(()));
        assert_eq!(
            validar_desarquivamento(false, false),
            Err(ErroTerritorio::NaoArquivado)
        );
        assert_eq!(
            validar_desarquivamento(true, true),
            Err(ErroTerritorio::AncestralArquivado)
        );
        assert_eq!(
            validar_desarquivamento(false, true),
            Err(ErroTerritorio::NaoArquivado),
            "o não arquivado vem antes do ancestral, como no Django"
        );
    }

    #[test]
    fn pai_com_nivel_invalido_e_recusado() {
        let pai0 = PaiSubArea {
            fazenda_id: 2,
            nivel: 0,
        };
        assert_eq!(
            nivel_da_sub_area(2, Some(pai0)),
            Err(ErroTerritorio::NivelInvalido)
        );
    }
}
