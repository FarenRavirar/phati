//! Regras de domínio puras, sem IO (spec 019, plan.md §"Molde da fatia (R1)").
pub mod auditoria;
pub mod bloqueio;
pub mod catalogo;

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

/// Nome sem espaços nas pontas, com 1 a `maximo` caracteres e sem NUL (Django `cadastro.nome_valido`). `None` quando não serve.
pub fn nome_valido(valor: &str, maximo: usize) -> Option<String> {
    let limpo = valor.trim();
    if limpo.is_empty() || limpo.chars().count() > maximo || limpo.contains('\0') {
        return None;
    }
    Some(limpo.to_owned())
}

/// Normaliza e valida CPF como `servidor/identidade/cpf.py:29-41`: aparam as bordas, tiram `.` e `-` em qualquer
/// posição e exigem 11 dígitos ASCII, não todos iguais, com os dois dígitos verificadores certos.
pub fn cpf_normalizado(valor: &str) -> Option<String> {
    let cpf: String = valor
        .trim()
        .chars()
        .filter(|c| *c != '.' && *c != '-')
        .collect();
    if cpf.len() != 11 || !cpf.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    if cpf.bytes().all(|b| b == cpf.as_bytes()[0]) {
        return None;
    }
    let digitos: Vec<u32> = cpf.bytes().map(|b| u32::from(b - b'0')).collect();
    let primeiro: u32 = digitos[..9]
        .iter()
        .enumerate()
        .map(|(i, d)| d * (10 - i as u32))
        .sum();
    let esperado1 = (primeiro * 10 % 11) % 10;
    if esperado1 != digitos[9] {
        return None;
    }
    let segundo: u32 = digitos[..10]
        .iter()
        .enumerate()
        .map(|(i, d)| d * (11 - i as u32))
        .sum();
    let esperado2 = (segundo * 10 % 11) % 10;
    (esperado2 == digitos[10]).then_some(cpf)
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

// Os vínculos recebidos aqui já vêm com os descendentes de sub-área resolvidos: esta função compara só o nó
// (a expansão fica em app.autorizado, no banco, pela CTE recursiva). Sem a expansão, a regra pura nega o filho.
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
        // Vínculo com sub-área sem fazenda é malformado e não autoriza nada.
        || (a.fazenda_id.is_none() && a.sub_area_id.is_some())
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
        // Como em app.autorizado: vínculo restrito a fazenda ou sub-área não cobre a empresa inteira.
        Alvo::Empresa(_) => a.fazenda_id.is_none() && a.sub_area_id.is_none(),
        // Como em app.autorizado: vínculo restrito a sub-área não cobre a fazenda inteira.
        Alvo::Fazenda { fazenda_id, .. } => {
            a.sub_area_id.is_none() && (a.fazenda_id.is_none() || a.fazenda_id == Some(fazenda_id))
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
    fn nome_valido_aparada_e_nos_limites() {
        assert_eq!(
            nome_valido("  Fazenda Sintetica  ", 200).as_deref(),
            Some("Fazenda Sintetica")
        );
        assert_eq!(
            nome_valido(&"a".repeat(200), 200).map(|n| n.len()),
            Some(200)
        );
        assert_eq!(
            nome_valido(&"é".repeat(200), 200).map(|n| n.chars().count()),
            Some(200)
        );
    }

    #[test]
    fn nome_invalido_vazio_longo_ou_com_nul_e_recusado() {
        assert_eq!(nome_valido("", 200), None);
        assert_eq!(nome_valido("   ", 200), None);
        assert_eq!(nome_valido(&"a".repeat(201), 200), None);
        assert_eq!(nome_valido("ab\0cd", 200), None);
    }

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
    fn cpf_valido_normaliza_com_pontuacao() {
        assert_eq!(
            cpf_normalizado("529.982.247-25"),
            Some("52998224725".into())
        );
    }

    #[test]
    fn cpf_invalido_recusa_digitos_e_verificadores() {
        assert_eq!(cpf_normalizado("111.111.111-11"), None);
        assert_eq!(cpf_normalizado("52998224724"), None);
        assert_eq!(cpf_normalizado("5299822472"), None);
    }

    #[test]
    fn cpf_aceita_pontuacao_em_qualquer_posicao_e_bordas_como_o_python() {
        // Python: `re.sub(r'[.\-]', '', texto.strip())` (cpf.py:33). Mesma regra aqui.
        for valor in [
            "529982247-25",
            "529.982247-25",
            "529.982.24725",
            "  529.982.247-25  ",
            "52998224725",
        ] {
            assert_eq!(
                cpf_normalizado(valor),
                Some("52998224725".into()),
                "{valor:?}"
            );
        }
    }

    #[test]
    fn cpf_recusa_espaco_interno_letra_barra_e_digito_nao_ascii() {
        for valor in [
            "529 982 247 25",
            "5299822472a5",
            "529/982.247-25",
            "５２９９８２２４７２５",
            "",
            "529.982.247-2",
        ] {
            assert_eq!(cpf_normalizado(valor), None, "forma aceita: {valor:?}");
        }
    }

    fn vinculo() -> Autorizacao {
        Autorizacao {
            pessoa_id: 7,
            empresa_id: 1,
            fazenda_id: Some(2),
            sub_area_id: None,
            pode_ver: true,
            pode_editar: true,
            revogada: false,
            inicio: true,
            fim: false,
        }
    }
    #[test]
    fn sub_area_restrita_nao_ve_a_fazenda_inteira() {
        let restrita = Autorizacao {
            sub_area_id: Some(3),
            ..vinculo()
        };
        assert!(!pode(
            7,
            Acao::Ver,
            Alvo::Fazenda {
                empresa_id: 1,
                fazenda_id: 2
            },
            &[restrita]
        ));
        assert!(pode(
            7,
            Acao::Ver,
            Alvo::SubArea {
                empresa_id: 1,
                fazenda_id: 2,
                sub_area_id: 3
            },
            &[restrita]
        ));
    }
    #[test]
    fn fazenda_sem_sub_area_ve_a_fazenda_e_nao_outra() {
        assert!(pode(
            7,
            Acao::Ver,
            Alvo::Fazenda {
                empresa_id: 1,
                fazenda_id: 2
            },
            &[vinculo()]
        ));
        assert!(!pode(
            7,
            Acao::Ver,
            Alvo::Fazenda {
                empresa_id: 1,
                fazenda_id: 9
            },
            &[vinculo()]
        ));
    }
    #[test]
    fn empresa_so_aceita_vinculo_sem_fazenda_nem_sub_area() {
        let empresa = Autorizacao {
            fazenda_id: None,
            sub_area_id: None,
            ..vinculo()
        };
        assert!(pode(7, Acao::Ver, Alvo::Empresa(1), &[empresa]));
        assert!(!pode(7, Acao::Ver, Alvo::Empresa(1), &[vinculo()]));
        let restrita = Autorizacao {
            sub_area_id: Some(3),
            ..vinculo()
        };
        assert!(!pode(7, Acao::Ver, Alvo::Empresa(1), &[restrita]));
        let malformado = Autorizacao {
            fazenda_id: None,
            sub_area_id: Some(3),
            ..vinculo()
        };
        assert!(!pode(7, Acao::Ver, Alvo::Empresa(1), &[malformado]));
    }
    #[test]
    fn vinculo_malformado_com_sub_area_sem_fazenda_e_negado() {
        let malformado = Autorizacao {
            fazenda_id: None,
            sub_area_id: Some(3),
            ..vinculo()
        };
        for alvo in [
            Alvo::Empresa(1),
            Alvo::Fazenda {
                empresa_id: 1,
                fazenda_id: 2,
            },
            Alvo::SubArea {
                empresa_id: 1,
                fazenda_id: 2,
                sub_area_id: 3,
            },
        ] {
            assert!(
                !pode(7, Acao::Ver, alvo, &[malformado]),
                "vínculo malformado deveria negar {alvo:?}"
            );
        }
    }
    #[test]
    fn pode_com_regra_permite_com_categoria_nivel_e_vigencia_validas() {
        let regra = RegraAutorizacao {
            autorizacao: vinculo(),
            categorias: &["pesquisa"],
            categoria: Some("pesquisa"),
            nivel: 2,
            nivel_requerido: 2,
        };
        assert!(pode_com_regra(
            regra,
            7,
            Acao::Ver,
            Alvo::Fazenda {
                empresa_id: 1,
                fazenda_id: 2
            }
        ));
    }
    #[test]
    fn pode_com_regra_nega_cada_condicao_isoladamente() {
        let ok = RegraAutorizacao {
            autorizacao: vinculo(),
            categorias: &["pesquisa"],
            categoria: Some("pesquisa"),
            nivel: 2,
            nivel_requerido: 2,
        };
        let alvo = Alvo::Fazenda {
            empresa_id: 1,
            fazenda_id: 2,
        };
        let outra_categoria = RegraAutorizacao {
            categoria: Some("outra"),
            ..ok
        };
        let nivel_baixo = RegraAutorizacao { nivel: 1, ..ok };
        let revogada = RegraAutorizacao {
            autorizacao: Autorizacao {
                revogada: true,
                ..vinculo()
            },
            ..ok
        };
        let ainda_nao_comecou = RegraAutorizacao {
            autorizacao: Autorizacao {
                inicio: false,
                ..vinculo()
            },
            ..ok
        };
        let expirada = RegraAutorizacao {
            autorizacao: Autorizacao {
                fim: true,
                ..vinculo()
            },
            ..ok
        };
        for (nome, regra) in [
            ("categoria", outra_categoria),
            ("nivel", nivel_baixo),
            ("revogada", revogada),
            ("inicio", ainda_nao_comecou),
            ("fim", expirada),
        ] {
            assert!(
                !pode_com_regra(regra, 7, Acao::Ver, alvo),
                "{nome} deveria negar"
            );
        }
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
