//! Regras de domínio puras, sem IO (spec 019, plan.md §"Molde da fatia (R1)").
pub mod auditoria;
pub mod bloqueio;
pub mod catalogo;
pub mod territorio;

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

/// Texto pronto para persistir e auditar: aparado, sem caracteres de controle e sem `<` nem `>` (nada de tag HTML),
/// mesma regra de `servidor/catalogo/conteudo_documento.py::nome_sanitizado` e de `banco::concessoes::sanitizar_motivo`.
pub fn sanitizar_texto(bruto: &str) -> String {
    bruto
        .chars()
        .filter(|c| !c.is_control() && *c != '<' && *c != '>')
        .collect::<String>()
        .trim()
        .to_owned()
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

/// Ação pedida ao `pode()`. Os nomes das ações de escrita de território são os do banco (`app.autorizado`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Acao {
    Ver,
    Editar,
    CriarFazenda,
    CriarSubArea,
    Renomear,
    LancarMatricula,
    /// Torna a revisão (matrícula) vigente: Administrador ou perfil de aprovação cartográfica (AGENTS.md §Código).
    TornarRevisaoVigente,
    Arquivar,
    Desarquivar,
}

/// Classe da ação: leitura segue em escopo arquivado; escrita é negada em escopo arquivado (spec 022 R3).
/// `ValidaEmArquivado` é a exceção do catálogo: desarquivar é o desfazer do ato (Django `ACOES_VALIDAS_ARQUIVADO`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Classe {
    Leitura,
    Escrita,
    ValidaEmArquivado,
}

impl Acao {
    /// Todas as ações, para o teste que confere a classificação de cada uma (só existe em teste).
    #[cfg(test)]
    const TODAS: [Acao; 9] = [
        Acao::Ver,
        Acao::Editar,
        Acao::CriarFazenda,
        Acao::CriarSubArea,
        Acao::Renomear,
        Acao::LancarMatricula,
        Acao::TornarRevisaoVigente,
        Acao::Arquivar,
        Acao::Desarquivar,
    ];

    /// Sem curinga: uma ação nova sem classe não compila.
    pub fn classe(self) -> Classe {
        match self {
            Acao::Ver => Classe::Leitura,
            Acao::Editar
            | Acao::CriarFazenda
            | Acao::CriarSubArea
            | Acao::Renomear
            | Acao::LancarMatricula
            | Acao::TornarRevisaoVigente
            | Acao::Arquivar => Classe::Escrita,
            Acao::Desarquivar => Classe::ValidaEmArquivado,
        }
    }
}

/// Alvo da checagem. `arquivado` vale para o próprio alvo ou para qualquer ancestral arquivado: o banco resolve a
/// cascata (empresa, fazenda e sub-área) e entrega o resultado; a regra pura só compara.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Alvo {
    Empresa {
        empresa_id: i64,
        arquivado: bool,
    },
    Fazenda {
        empresa_id: i64,
        fazenda_id: i64,
        arquivado: bool,
    },
    SubArea {
        empresa_id: i64,
        fazenda_id: i64,
        sub_area_id: i64,
        arquivado: bool,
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
    pub pode_criar_fazenda: bool,
    pub pode_criar_sub_area: bool,
    pub pode_renomear: bool,
    pub pode_lancar_matricula: bool,
    pub pode_tornar_revisao_vigente: bool,
    pub pode_arquivar: bool,
    pub pode_desarquivar: bool,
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
    // Escrita em escopo arquivado é negada aqui, na única checagem (spec 022 R3); leitura segue.
    if acao.classe() == Classe::Escrita && arquivado_do_alvo(alvo) {
        return false;
    }
    if !match acao {
        Acao::Ver => a.pode_ver,
        Acao::Editar => a.pode_editar,
        Acao::CriarFazenda => a.pode_criar_fazenda,
        Acao::CriarSubArea => a.pode_criar_sub_area,
        Acao::Renomear => a.pode_renomear,
        Acao::LancarMatricula => a.pode_lancar_matricula,
        Acao::TornarRevisaoVigente => a.pode_tornar_revisao_vigente,
        Acao::Arquivar => a.pode_arquivar,
        Acao::Desarquivar => a.pode_desarquivar,
    } {
        return false;
    }
    if categoria.is_some() && categoria == Some("") {
        return false;
    }
    match alvo {
        // Como em app.autorizado: vínculo restrito a fazenda ou sub-área não cobre a empresa inteira.
        Alvo::Empresa { .. } => a.fazenda_id.is_none() && a.sub_area_id.is_none(),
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
        Alvo::Empresa { empresa_id, .. }
        | Alvo::Fazenda { empresa_id, .. }
        | Alvo::SubArea { empresa_id, .. } => empresa_id,
    }
}
fn arquivado_do_alvo(alvo: Alvo) -> bool {
    match alvo {
        Alvo::Empresa { arquivado, .. }
        | Alvo::Fazenda { arquivado, .. }
        | Alvo::SubArea { arquivado, .. } => arquivado,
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
    fn sanitizar_texto_tira_controle_e_marcas_de_html() {
        assert_eq!(
            sanitizar_texto("  <b>Saiu</b> da equipe\u{0}  "),
            "bSaiu/b da equipe"
        );
        assert_eq!(
            sanitizar_texto("<script>alert(1)</script>"),
            "scriptalert(1)/script"
        );
        assert_eq!(sanitizar_texto(" <> \u{7} "), "");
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
            pode_criar_fazenda: true,
            pode_criar_sub_area: true,
            pode_renomear: true,
            pode_lancar_matricula: true,
            pode_tornar_revisao_vigente: true,
            pode_arquivar: true,
            pode_desarquivar: true,
            revogada: false,
            inicio: true,
            fim: false,
        }
    }
    fn fazenda(fazenda_id: i64) -> Alvo {
        Alvo::Fazenda {
            empresa_id: 1,
            fazenda_id,
            arquivado: false,
        }
    }
    fn sub_area(sub_area_id: i64) -> Alvo {
        Alvo::SubArea {
            empresa_id: 1,
            fazenda_id: 2,
            sub_area_id,
            arquivado: false,
        }
    }
    #[test]
    fn sub_area_restrita_nao_ve_a_fazenda_inteira() {
        let restrita = Autorizacao {
            sub_area_id: Some(3),
            ..vinculo()
        };
        assert!(!pode(7, Acao::Ver, fazenda(2), &[restrita]));
        assert!(pode(7, Acao::Ver, sub_area(3), &[restrita]));
    }
    #[test]
    fn fazenda_sem_sub_area_ve_a_fazenda_e_nao_outra() {
        assert!(pode(7, Acao::Ver, fazenda(2), &[vinculo()]));
        assert!(!pode(7, Acao::Ver, fazenda(9), &[vinculo()]));
    }
    #[test]
    fn empresa_so_aceita_vinculo_sem_fazenda_nem_sub_area() {
        let empresa = Autorizacao {
            fazenda_id: None,
            sub_area_id: None,
            ..vinculo()
        };
        let alvo = Alvo::Empresa {
            empresa_id: 1,
            arquivado: false,
        };
        assert!(pode(7, Acao::Ver, alvo, &[empresa]));
        assert!(!pode(7, Acao::Ver, alvo, &[vinculo()]));
        let restrita = Autorizacao {
            sub_area_id: Some(3),
            ..vinculo()
        };
        assert!(!pode(7, Acao::Ver, alvo, &[restrita]));
        let malformado = Autorizacao {
            fazenda_id: None,
            sub_area_id: Some(3),
            ..vinculo()
        };
        assert!(!pode(7, Acao::Ver, alvo, &[malformado]));
    }
    #[test]
    fn vinculo_malformado_com_sub_area_sem_fazenda_e_negado() {
        let malformado = Autorizacao {
            fazenda_id: None,
            sub_area_id: Some(3),
            ..vinculo()
        };
        for alvo in [
            Alvo::Empresa {
                empresa_id: 1,
                arquivado: false,
            },
            fazenda(2),
            sub_area(3),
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
        assert!(pode_com_regra(regra, 7, Acao::Ver, fazenda(2)));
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
        let alvo = fazenda(2);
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
            pode_criar_fazenda: false,
            pode_criar_sub_area: false,
            pode_renomear: false,
            pode_lancar_matricula: false,
            pode_tornar_revisao_vigente: false,
            pode_arquivar: false,
            pode_desarquivar: false,
            revogada: false,
            inicio: true,
            fim: false,
        };
        assert!(pode(7, Acao::Ver, sub_area(3), &[a]));
        assert!(!pode(7, Acao::Editar, fazenda(2), &[a]));
        assert!(!pode(
            7,
            Acao::Ver,
            Alvo::Fazenda {
                empresa_id: 9,
                fazenda_id: 2,
                arquivado: false,
            },
            &[a]
        ));
    }

    // Spec 022 R3: a classe é o que decide se o arquivado nega. A tabela tem de cobrir todas as ações.
    #[test]
    fn toda_acao_tem_classificacao_de_leitura_ou_escrita() {
        let tabela = [
            (Acao::Ver, Classe::Leitura),
            (Acao::Editar, Classe::Escrita),
            (Acao::CriarFazenda, Classe::Escrita),
            (Acao::CriarSubArea, Classe::Escrita),
            (Acao::Renomear, Classe::Escrita),
            (Acao::LancarMatricula, Classe::Escrita),
            (Acao::TornarRevisaoVigente, Classe::Escrita),
            (Acao::Arquivar, Classe::Escrita),
            (Acao::Desarquivar, Classe::ValidaEmArquivado),
        ];
        assert_eq!(
            tabela.len(),
            Acao::TODAS.len(),
            "ação sem classificação na tabela"
        );
        for (acao, classe) in tabela {
            assert!(Acao::TODAS.contains(&acao), "{acao:?} fora de TODAS");
            assert_eq!(acao.classe(), classe, "{acao:?}");
        }
    }

    #[test]
    fn escrita_em_escopo_arquivado_e_negada_mesmo_com_permissao_total() {
        let escritas = [
            Acao::Editar,
            Acao::CriarFazenda,
            Acao::CriarSubArea,
            Acao::Renomear,
        ];
        let arquivados = [
            Alvo::Empresa {
                empresa_id: 1,
                arquivado: true,
            },
            Alvo::Fazenda {
                empresa_id: 1,
                fazenda_id: 2,
                arquivado: true,
            },
            Alvo::SubArea {
                empresa_id: 1,
                fazenda_id: 2,
                sub_area_id: 3,
                arquivado: true,
            },
        ];
        for acao in escritas {
            for alvo in arquivados {
                assert!(
                    !pode(7, acao, alvo, &[vinculo()]),
                    "{acao:?} em {alvo:?} deveria negar"
                );
            }
        }
    }

    #[test]
    fn leitura_em_escopo_arquivado_segue_permitida() {
        let arquivada = Alvo::Fazenda {
            empresa_id: 1,
            fazenda_id: 2,
            arquivado: true,
        };
        assert!(pode(7, Acao::Ver, arquivada, &[vinculo()]));
    }

    #[test]
    fn escrita_sem_arquivamento_segue_permitida() {
        for acao in [
            Acao::Editar,
            Acao::CriarFazenda,
            Acao::CriarSubArea,
            Acao::Renomear,
        ] {
            assert!(pode(7, acao, fazenda(2), &[vinculo()]), "{acao:?}");
        }
    }

    #[test]
    fn acao_sem_flag_do_vinculo_e_negada() {
        let sem_renomear = Autorizacao {
            pode_renomear: false,
            pode_lancar_matricula: false,
            pode_tornar_revisao_vigente: false,
            ..vinculo()
        };
        let sem_criar_fazenda = Autorizacao {
            pode_criar_fazenda: false,
            ..vinculo()
        };
        let sem_criar_sub_area = Autorizacao {
            pode_criar_sub_area: false,
            ..vinculo()
        };
        let empresa = Alvo::Empresa {
            empresa_id: 1,
            arquivado: false,
        };
        assert!(!pode(7, Acao::Renomear, fazenda(2), &[sem_renomear]));
        assert!(!pode(7, Acao::CriarFazenda, empresa, &[sem_criar_fazenda]));
        assert!(!pode(
            7,
            Acao::CriarSubArea,
            sub_area(3),
            &[sem_criar_sub_area]
        ));
        assert!(pode(7, Acao::Renomear, fazenda(2), &[vinculo()]));
        let sem_lancar = Autorizacao {
            pode_lancar_matricula: false,
            pode_tornar_revisao_vigente: false,
            ..vinculo()
        };
        assert!(!pode(7, Acao::LancarMatricula, fazenda(2), &[sem_lancar]));
        assert!(pode(7, Acao::LancarMatricula, fazenda(2), &[vinculo()]));
        assert!(!pode(7, Acao::LancarMatricula, fazenda(2), &[]));
        // Técnico lança, mas não torna vigente (D231/R15): sem a flag de vigência, a ação é negada.
        let tecnico = Autorizacao {
            pode_tornar_revisao_vigente: false,
            ..vinculo()
        };
        assert!(pode(7, Acao::LancarMatricula, fazenda(2), &[tecnico]));
        assert!(!pode(7, Acao::TornarRevisaoVigente, fazenda(2), &[tecnico]));
        let aprovador = Autorizacao {
            pode_tornar_revisao_vigente: true,
            ..vinculo()
        };
        assert!(pode(
            7,
            Acao::TornarRevisaoVigente,
            fazenda(2),
            &[aprovador]
        ));
        assert!(!pode(7, Acao::TornarRevisaoVigente, fazenda(2), &[]));
    }

    // Spec 022 R3: arquivar nega em escopo arquivado; desarquivar é a exceção do catálogo e segue valendo.
    #[test]
    fn arquivar_nega_em_escopo_arquivado_e_desarquivar_vale() {
        let arquivada = Alvo::Fazenda {
            empresa_id: 1,
            fazenda_id: 2,
            arquivado: true,
        };
        assert!(!pode(7, Acao::Arquivar, arquivada, &[vinculo()]));
        assert!(pode(7, Acao::Desarquivar, arquivada, &[vinculo()]));
        assert!(!pode(7, Acao::Arquivar, fazenda(2), &[]));
        let sem_arquivar = Autorizacao {
            pode_arquivar: false,
            pode_desarquivar: false,
            ..vinculo()
        };
        assert!(!pode(7, Acao::Arquivar, fazenda(2), &[sem_arquivar]));
        assert!(!pode(7, Acao::Desarquivar, arquivada, &[sem_arquivar]));
    }

    #[test]
    fn pode_com_regra_tambem_nega_escrita_arquivada() {
        let regra = RegraAutorizacao {
            autorizacao: vinculo(),
            categorias: &["pesquisa"],
            categoria: Some("pesquisa"),
            nivel: 2,
            nivel_requerido: 2,
        };
        let arquivada = Alvo::Fazenda {
            empresa_id: 1,
            fazenda_id: 2,
            arquivado: true,
        };
        assert!(!pode_com_regra(regra, 7, Acao::Renomear, arquivada));
        assert!(pode_com_regra(regra, 7, Acao::Ver, arquivada));
    }
}
