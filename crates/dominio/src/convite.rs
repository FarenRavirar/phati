//! Regras puras de convite e hierarquia (spec 021, R6 e R7). Sem IO: o serviço decide com estes valores.
//! Tempo em segundos Unix, sem relógio do sistema, para o teste fixar o instante.

/// Intervalo mínimo entre dois envios do mesmo convite (R7: "limites de 60 s").
pub const SEGUNDOS_ENTRE_ENVIOS: i64 = 60;
/// Máximo de e-mails por convite (R7: "4 e-mails por convite").
pub const ENVIOS_MAXIMOS: i16 = 4;

/// Cargo-base da empresa, com a ordem de `servidor/permissao/models.py:NIVEL_DA_BASE`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Base {
    Usuario,
    Tecnico,
    Curador,
    Administrador,
}

impl Base {
    /// Nome gravado no banco e no Python. Qualquer outro texto não é cargo-base.
    pub fn de_nome(nome: &str) -> Option<Base> {
        match nome {
            "usuario" => Some(Base::Usuario),
            "tecnico" => Some(Base::Tecnico),
            "curador" => Some(Base::Curador),
            "administrador" => Some(Base::Administrador),
            _ => None,
        }
    }

    /// Bases com categoria de dado (R5: categorias só em Técnico e Usuário).
    pub fn aceita_categoria(self) -> bool {
        matches!(self, Base::Tecnico | Base::Usuario)
    }
}

/// Quem convida só convida cargo de nível abaixo do seu; o Administrador também convida Administrador (R6).
/// Espelha `_nivel_permite` em `servidor/permissao/delegacao.py:50-53`.
pub fn nivel_permite(convidante: Base, alvo: Base) -> bool {
    convidante == Base::Administrador || convidante > alvo
}

/// Motivo de convite recusado no aceite.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErroAceite {
    Cancelado,
    JaRecusado,
    JaAceito,
    /// Passou `expira_em` (prazo de resposta do convite).
    Vencido,
    /// Passou `fim` do período do convite (`servidor/permissao/convite.py:196`).
    PeriodoEncerrado,
    CargoArquivado,
    EscopoArquivado,
    CategoriaArquivada,
    /// Quem convidou não pode mais conceder isto (`servidor/permissao/convite.py:218-219`).
    ConvidadorSemAutoridade,
}

/// Estado do convite no instante pedido. `aceito`, `recusado` e `cancelado` vêm de `aceito_em`, `recusado_em` e
/// `cancelado_em` não nulos em `app.convite` (0003). `cargo_arquivado`, `escopo_arquivado` e `categoria_arquivada`
/// não são colunas do convite: vêm do estado atual do cargo, do escopo e da categoria, consultados pelo serviço.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Convite {
    pub expira_em: i64,
    /// Fim do período da concessão proposta; `None` é período aberto, não zero.
    pub fim: Option<i64>,
    pub aceito: bool,
    pub recusado: bool,
    pub cancelado: bool,
    pub cargo_arquivado: bool,
    pub escopo_arquivado: bool,
    pub categoria_arquivada: bool,
    /// Quem convidou já não pode conceder o cargo, escopo e categorias propostos. O serviço calcula isto com
    /// a mesma regra de `pode_conceder` do Django, no momento do aceite.
    pub convidador_sem_autoridade: bool,
}

/// Aceite: valem os valores gravados no convite; recusa se cargo, escopo ou categoria foi arquivado depois, ou se
/// quem convidou não pode mais conceder (decisão de 2026-12-25, exceção à D209; Django `convite.py:217-219`).
/// Decisão do mantenedor de 2026-12-17 (R7) para o aceite com valores gravados. A ordem dos motivos é fixa e testada.
pub fn aceitar(convite: Convite, agora: i64) -> Result<(), ErroAceite> {
    if convite.aceito {
        return Err(ErroAceite::JaAceito);
    }
    if convite.recusado {
        return Err(ErroAceite::JaRecusado);
    }
    if convite.cancelado {
        return Err(ErroAceite::Cancelado);
    }
    if agora >= convite.expira_em {
        return Err(ErroAceite::Vencido);
    }
    if convite.fim.is_some_and(|fim| fim <= agora) {
        return Err(ErroAceite::PeriodoEncerrado);
    }
    if convite.cargo_arquivado {
        return Err(ErroAceite::CargoArquivado);
    }
    if convite.escopo_arquivado {
        return Err(ErroAceite::EscopoArquivado);
    }
    if convite.categoria_arquivada {
        return Err(ErroAceite::CategoriaArquivada);
    }
    if convite.convidador_sem_autoridade {
        return Err(ErroAceite::ConvidadorSemAutoridade);
    }
    Ok(())
}

/// Motivo de reenvio recusado.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErroReenvio {
    /// Convite já aceito, recusado ou cancelado: não se reenvia.
    Respondido,
    /// Período do convite já terminou (`servidor/permissao/convite.py:275-276`).
    PeriodoEncerrado,
    LimiteDeEnvios,
    IntervaloNaoCumprido,
}

/// Reenvio: convite ainda sem resposta e com período não encerrado (vencido por `expira_em` pode ser reenviado),
/// até `ENVIOS_MAXIMOS` e com `SEGUNDOS_ENTRE_ENVIOS` desde o último envio.
pub fn pode_reenviar(
    convite: Convite,
    envios: i16,
    enviado_em: i64,
    agora: i64,
) -> Result<(), ErroReenvio> {
    if convite.aceito || convite.recusado || convite.cancelado {
        return Err(ErroReenvio::Respondido);
    }
    if convite.fim.is_some_and(|fim| fim <= agora) {
        return Err(ErroReenvio::PeriodoEncerrado);
    }
    if envios >= ENVIOS_MAXIMOS {
        return Err(ErroReenvio::LimiteDeEnvios);
    }
    if agora - enviado_em < SEGUNDOS_ENTRE_ENVIOS {
        return Err(ErroReenvio::IntervaloNaoCumprido);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const AGORA: i64 = 1_000_000;

    fn convite_pendente() -> Convite {
        Convite {
            expira_em: AGORA + 1,
            fim: None,
            aceito: false,
            recusado: false,
            cancelado: false,
            cargo_arquivado: false,
            escopo_arquivado: false,
            categoria_arquivada: false,
            convidador_sem_autoridade: false,
        }
    }

    #[test]
    fn aceite_recusa_quando_convidador_perdeu_autoridade() {
        let c = convite_pendente();
        let sem_autoridade = Convite {
            convidador_sem_autoridade: true,
            ..c
        };
        assert_eq!(
            aceitar(sem_autoridade, AGORA),
            Err(ErroAceite::ConvidadorSemAutoridade)
        );
    }

    #[test]
    fn aceite_ordem_autoridade_depois_dos_arquivamentos_e_do_prazo() {
        let c = Convite {
            convidador_sem_autoridade: true,
            ..convite_pendente()
        };
        let cargo = Convite {
            cargo_arquivado: true,
            ..c
        };
        let categoria = Convite {
            categoria_arquivada: true,
            ..c
        };
        let vencido = Convite {
            expira_em: AGORA,
            ..c
        };
        let cancelado = Convite {
            cancelado: true,
            ..c
        };
        assert_eq!(aceitar(cargo, AGORA), Err(ErroAceite::CargoArquivado));
        assert_eq!(
            aceitar(categoria, AGORA),
            Err(ErroAceite::CategoriaArquivada)
        );
        assert_eq!(aceitar(vencido, AGORA), Err(ErroAceite::Vencido));
        assert_eq!(aceitar(cancelado, AGORA), Err(ErroAceite::Cancelado));
    }

    #[test]
    fn de_nome_reconhece_as_quatro_bases_e_recusa_outras() {
        assert_eq!(Base::de_nome("usuario"), Some(Base::Usuario));
        assert_eq!(Base::de_nome("tecnico"), Some(Base::Tecnico));
        assert_eq!(Base::de_nome("curador"), Some(Base::Curador));
        assert_eq!(Base::de_nome("administrador"), Some(Base::Administrador));
        assert_eq!(Base::de_nome("Administrador"), None);
        assert_eq!(Base::de_nome(""), None);
    }

    #[test]
    fn nivel_permite_cobre_as_quatro_bases_contra_as_quatro() {
        // Linha = quem convida; coluna = cargo convidado, na ordem Usuario, Tecnico, Curador, Administrador.
        let esperado = [
            (Base::Usuario, [false, false, false, false]),
            (Base::Tecnico, [true, false, false, false]),
            (Base::Curador, [true, true, false, false]),
            (Base::Administrador, [true, true, true, true]),
        ];
        let alvos = [
            Base::Usuario,
            Base::Tecnico,
            Base::Curador,
            Base::Administrador,
        ];
        for (convidante, linha) in esperado {
            for (alvo, quer) in alvos.iter().zip(linha) {
                assert_eq!(
                    nivel_permite(convidante, *alvo),
                    quer,
                    "{convidante:?} convida {alvo:?}"
                );
            }
        }
    }

    #[test]
    fn curador_nao_convida_administrador_nem_curador() {
        assert!(!nivel_permite(Base::Curador, Base::Administrador));
        assert!(!nivel_permite(Base::Curador, Base::Curador));
        assert!(!nivel_permite(Base::Usuario, Base::Usuario));
    }

    #[test]
    fn categoria_so_em_tecnico_e_usuario() {
        assert!(Base::Tecnico.aceita_categoria());
        assert!(Base::Usuario.aceita_categoria());
        assert!(!Base::Curador.aceita_categoria());
        assert!(!Base::Administrador.aceita_categoria());
    }

    #[test]
    fn aceite_do_convite_pendente_passa() {
        assert_eq!(aceitar(convite_pendente(), AGORA), Ok(()));
    }

    #[test]
    fn aceite_recusa_cancelado_recusado_aceito_e_vencido() {
        let c = convite_pendente();
        let cancelado = Convite {
            cancelado: true,
            ..c
        };
        let recusado = Convite {
            recusado: true,
            ..c
        };
        let aceito = Convite { aceito: true, ..c };
        let vencido = Convite {
            expira_em: AGORA,
            ..c
        };
        assert_eq!(aceitar(cancelado, AGORA), Err(ErroAceite::Cancelado));
        assert_eq!(aceitar(recusado, AGORA), Err(ErroAceite::JaRecusado));
        assert_eq!(aceitar(aceito, AGORA), Err(ErroAceite::JaAceito));
        assert_eq!(aceitar(vencido, AGORA), Err(ErroAceite::Vencido));
    }

    #[test]
    fn aceite_respeita_fim_do_periodo_com_limite_e_sem_fim() {
        let c = convite_pendente();
        assert_eq!(
            aceitar(
                Convite {
                    fim: Some(AGORA + 1),
                    ..c
                },
                AGORA
            ),
            Ok(())
        );
        assert_eq!(
            aceitar(
                Convite {
                    fim: Some(AGORA),
                    ..c
                },
                AGORA
            ),
            Err(ErroAceite::PeriodoEncerrado)
        );
        assert_eq!(
            aceitar(
                Convite {
                    fim: Some(AGORA - 1),
                    ..c
                },
                AGORA
            ),
            Err(ErroAceite::PeriodoEncerrado)
        );
        assert_eq!(aceitar(Convite { fim: None, ..c }, AGORA), Ok(()));
    }

    #[test]
    fn aceite_recusa_so_arquivamento_posterior_de_cargo_escopo_ou_categoria() {
        let c = convite_pendente();
        let cargo = Convite {
            cargo_arquivado: true,
            ..c
        };
        let escopo = Convite {
            escopo_arquivado: true,
            ..c
        };
        let categoria = Convite {
            categoria_arquivada: true,
            ..c
        };
        assert_eq!(aceitar(cargo, AGORA), Err(ErroAceite::CargoArquivado));
        assert_eq!(aceitar(escopo, AGORA), Err(ErroAceite::EscopoArquivado));
        assert_eq!(
            aceitar(categoria, AGORA),
            Err(ErroAceite::CategoriaArquivada)
        );
    }

    #[test]
    fn aceite_ordem_dos_motivos_com_combinacoes() {
        let c = convite_pendente();
        // Respondido vence vencimento, período e arquivamento.
        let aceito_cancelado = Convite {
            aceito: true,
            cancelado: true,
            ..c
        };
        assert_eq!(aceitar(aceito_cancelado, AGORA), Err(ErroAceite::JaAceito));
        let recusado_cancelado = Convite {
            recusado: true,
            cancelado: true,
            ..c
        };
        assert_eq!(
            aceitar(recusado_cancelado, AGORA),
            Err(ErroAceite::JaRecusado)
        );
        let cancelado_vencido = Convite {
            cancelado: true,
            expira_em: AGORA,
            ..c
        };
        assert_eq!(
            aceitar(cancelado_vencido, AGORA),
            Err(ErroAceite::Cancelado)
        );
        // Prazo de resposta vence período, e período vence arquivamento.
        let vencido_periodo = Convite {
            expira_em: AGORA,
            fim: Some(AGORA),
            ..c
        };
        assert_eq!(aceitar(vencido_periodo, AGORA), Err(ErroAceite::Vencido));
        let periodo_cargo = Convite {
            fim: Some(AGORA),
            cargo_arquivado: true,
            ..c
        };
        assert_eq!(
            aceitar(periodo_cargo, AGORA),
            Err(ErroAceite::PeriodoEncerrado)
        );
        // Entre os arquivamentos, vale cargo, depois escopo, depois categoria.
        let tres = Convite {
            cargo_arquivado: true,
            escopo_arquivado: true,
            categoria_arquivada: true,
            ..c
        };
        assert_eq!(aceitar(tres, AGORA), Err(ErroAceite::CargoArquivado));
        let escopo_categoria = Convite {
            escopo_arquivado: true,
            categoria_arquivada: true,
            ..c
        };
        assert_eq!(
            aceitar(escopo_categoria, AGORA),
            Err(ErroAceite::EscopoArquivado)
        );
    }

    #[test]
    fn reenvio_permitido_em_convite_pendente_e_vencido_sem_resposta() {
        let c = convite_pendente();
        assert_eq!(pode_reenviar(c, 1, AGORA - 60, AGORA), Ok(()));
        // Vencido por `expira_em` ainda pode ser reenviado (o reenvio renova a validade).
        let vencido = Convite {
            expira_em: AGORA - 1,
            ..c
        };
        assert_eq!(pode_reenviar(vencido, 1, AGORA - 60, AGORA), Ok(()));
    }

    #[test]
    fn reenvio_recusa_convite_respondido() {
        let c = convite_pendente();
        let aceito = Convite { aceito: true, ..c };
        let recusado = Convite {
            recusado: true,
            ..c
        };
        let cancelado = Convite {
            cancelado: true,
            ..c
        };
        assert_eq!(
            pode_reenviar(aceito, 1, AGORA - 60, AGORA),
            Err(ErroReenvio::Respondido)
        );
        assert_eq!(
            pode_reenviar(recusado, 1, AGORA - 60, AGORA),
            Err(ErroReenvio::Respondido)
        );
        assert_eq!(
            pode_reenviar(cancelado, 1, AGORA - 60, AGORA),
            Err(ErroReenvio::Respondido)
        );
    }

    #[test]
    fn reenvio_recusa_periodo_encerrado() {
        let c = convite_pendente();
        let fim_passado = Convite {
            fim: Some(AGORA - 1),
            ..c
        };
        assert_eq!(
            pode_reenviar(fim_passado, 1, AGORA - 60, AGORA),
            Err(ErroReenvio::PeriodoEncerrado)
        );
        let fim_agora = Convite {
            fim: Some(AGORA),
            ..c
        };
        assert_eq!(
            pode_reenviar(fim_agora, 1, AGORA - 60, AGORA),
            Err(ErroReenvio::PeriodoEncerrado)
        );
    }

    #[test]
    fn reenvio_limite_e_intervalo() {
        let c = convite_pendente();
        assert_eq!(
            pode_reenviar(c, ENVIOS_MAXIMOS, AGORA - 3600, AGORA),
            Err(ErroReenvio::LimiteDeEnvios)
        );
        assert_eq!(
            pode_reenviar(c, 1, AGORA - 59, AGORA),
            Err(ErroReenvio::IntervaloNaoCumprido)
        );
        assert_eq!(
            pode_reenviar(c, ENVIOS_MAXIMOS - 1, AGORA - 60, AGORA),
            Ok(())
        );
    }

    #[test]
    fn reenvio_ordem_dos_motivos_com_combinacoes() {
        let c = convite_pendente();
        // Respondido vence período, que vence limite e intervalo.
        let aceito_fim = Convite {
            aceito: true,
            fim: Some(AGORA - 1),
            ..c
        };
        assert_eq!(
            pode_reenviar(aceito_fim, ENVIOS_MAXIMOS, AGORA, AGORA),
            Err(ErroReenvio::Respondido)
        );
        let fim_limite = Convite {
            fim: Some(AGORA - 1),
            ..c
        };
        assert_eq!(
            pode_reenviar(fim_limite, ENVIOS_MAXIMOS, AGORA - 1, AGORA),
            Err(ErroReenvio::PeriodoEncerrado)
        );
        // Limite vence intervalo.
        assert_eq!(
            pode_reenviar(c, ENVIOS_MAXIMOS, AGORA, AGORA),
            Err(ErroReenvio::LimiteDeEnvios)
        );
    }
}
