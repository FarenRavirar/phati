//! Contrato reutilizável de auditoria (spec 020, R29/T2.13): lista fechada de ações e
//! allowlist fail-closed de detalhes, portada de `servidor/comum/auditoria.py:5-122,142-162`.
//! Ação fora da lista falha; chave fora da allowlist é descartada; ação sem entrada grava detalhe vazio.

use serde_json::{Map, Value};
use std::fmt;

/// Ações auditadas fechadas. Inclui as ações do Python e as duas de login usadas pelo Rust.
pub const ACOES: &[&str] = &[
    "empresa_criada",
    "fazenda_criada",
    "sub_area_criada",
    "pessoa_criada",
    "concessao_criada",
    "concessao_revogada",
    "titularidade_transferida",
    "redefinicao_pedida",
    "redefinicao_confirmada",
    "conta_bloqueada",
    "acesso_reutilizado",
    "cargo_alterado",
    "convite_criado",
    "convite_aceito",
    "convite_recusado",
    "convite_cancelado",
    "empresa_renomeada",
    "fazenda_renomeada",
    "sub_area_renomeada",
    "territorio_arquivado",
    "territorio_desarquivado",
    "nivel_definido",
    "pacote_gerado",
    "auditoria_consultada",
    "dados_exportados",
    "camada_publicada",
    "sistema_confirmado",
    "no_trocado",
    "atributo_ocultado",
    "tipo_estudo_criado",
    "tipo_estudo_alterado",
    "tipo_estudo_arquivado",
    "tipo_estudo_desarquivado",
    "camada_esperada_criada",
    "camada_esperada_alterada",
    "camada_esperada_arquivada",
    "camada_esperada_desarquivada",
    "estudo_criado",
    "estudo_alterado",
    "estudo_arquivado",
    "estudo_desarquivado",
    "revisao_aberta",
    "revisao_alterada",
    "revisao_item_retirado",
    "revisao_tornada_vigente",
    "revisao_recusada",
    "revisao_conferida",
    "documento_enviado",
    "documento_baixado",
    "documento_arquivado",
    "documento_desarquivado",
    "documento_validade_alterada",
    "documento_categoria_criada",
    "documento_categoria_alterada",
    "documento_categoria_arquivada",
    "documento_categoria_desarquivada",
    "documento_eliminado",
    "cota_armazenamento_alterada",
    "categoria_dado_criada",
    "categoria_dado_alterada",
    "categoria_dado_arquivada",
    "categoria_dado_desarquivada",
    "esquema_alterado",
    "regra_alterada",
    "validacao_executada",
    "excecao_registrada",
    "quadro_alterado",
    "certificacao_registrada",
    "cruzamento_executado",
    "atributo_proposto",
    "atributo_validado",
    "atributo_recusado",
    "lote_proposto",
    "lote_decidido",
    "mapeamento_salvo",
    "restricao_alterada",
    "rotulo_alterado",
    "data_referencia_alterada",
    "login_sucesso",
    "login_falha",
    "cartorio_cadastrado",
    "matricula_lancada",
    "matricula_ajustada",
    "matricula_vigente",
];

/// Chaves que cada ação pode gravar no detalhe. Ação sem entrada aqui grava `{}`.
pub const CAMPOS_PERMITIDOS: &[(&str, &[&str])] = &[
    ("camada_publicada", &["nome_camada", "versao"]),
    ("sistema_confirmado", &["camada", "versao", "sistema"]),
    ("no_trocado", &["camada", "versao", "quantidade"]),
    ("atributo_ocultado", &["nome_atributo", "versao", "camada"]),
    ("tipo_estudo_criado", &["tema_id", "nome"]),
    ("tipo_estudo_alterado", &["tema_id", "nome", "nome_antigo"]),
    (
        "tipo_estudo_arquivado",
        &["tema_id", "nome", "arquivamento"],
    ),
    ("tipo_estudo_desarquivado", &["tema_id", "nome"]),
    (
        "camada_esperada_criada",
        &["camada_esperada_id", "tema_id", "sigla", "nome"],
    ),
    (
        "camada_esperada_alterada",
        &["camada_esperada_id", "tema_id", "sigla", "nome"],
    ),
    (
        "camada_esperada_arquivada",
        &[
            "camada_esperada_id",
            "tema_id",
            "sigla",
            "nome",
            "arquivamento",
        ],
    ),
    (
        "camada_esperada_desarquivada",
        &["camada_esperada_id", "tema_id", "sigla", "nome"],
    ),
    (
        "estudo_criado",
        &["estudo_id", "fazenda_id", "tema_id", "nome"],
    ),
    (
        "estudo_alterado",
        &["estudo_id", "fazenda_id", "nome", "nome_antigo"],
    ),
    (
        "estudo_arquivado",
        &["estudo_id", "fazenda_id", "nome", "arquivamento"],
    ),
    ("estudo_desarquivado", &["estudo_id", "fazenda_id", "nome"]),
    (
        "revisao_aberta",
        &[
            "estudo_id",
            "fazenda_id",
            "numero",
            "nome",
            "base_numero",
            "precedente_numero",
        ],
    ),
    ("revisao_alterada", &["estudo_id", "numero", "edicao"]),
    (
        "revisao_item_retirado",
        &["estudo_id", "numero", "camada", "nome"],
    ),
    (
        "revisao_tornada_vigente",
        &["estudo_id", "numero", "numero_substituida"],
    ),
    ("revisao_recusada", &["estudo_id", "numero"]),
    (
        "revisao_conferida",
        &["estudo_id", "numero", "edicao_conferida"],
    ),
    (
        "documento_enviado",
        &[
            "documento_id",
            "fazenda_id",
            "estudo_id",
            "revisao_id",
            "categoria_documento_id",
            "categoria_dado_id",
            "origem",
            "tamanho_bytes",
            "formato",
        ],
    ),
    (
        "documento_baixado",
        &["documento_id", "origem", "tamanho_bytes"],
    ),
    (
        "documento_arquivado",
        &["documento_id", "categoria_documento_id"],
    ),
    (
        "documento_desarquivado",
        &["documento_id", "categoria_documento_id"],
    ),
    ("documento_validade_alterada", &["documento_id"]),
    ("documento_categoria_criada", &["categoria_documento_id"]),
    ("documento_categoria_alterada", &["categoria_documento_id"]),
    ("documento_categoria_arquivada", &["categoria_documento_id"]),
    (
        "documento_categoria_desarquivada",
        &["categoria_documento_id"],
    ),
    ("categoria_dado_criada", &["categoria_dado_id"]),
    ("categoria_dado_alterada", &["categoria_dado_id"]),
    ("categoria_dado_arquivada", &["categoria_dado_id"]),
    ("categoria_dado_desarquivada", &["categoria_dado_id"]),
    ("documento_eliminado", &["documento_id", "justificativa"]),
    (
        "cota_armazenamento_alterada",
        &["fazenda_id", "cota_anterior_bytes", "cota_nova_bytes"],
    ),
    (
        "concessao_criada",
        &["pessoa_id", "cargo_id", "fazenda_id", "sub_area_id"],
    ),
    ("concessao_revogada", &["pessoa_id", "motivo"]),
    (
        "titularidade_transferida",
        &["de", "para", "pessoa_id", "justificativa"],
    ),
    ("conta_bloqueada", &["segundos"]),
    ("cargo_alterado", &["nome", "base", "permissoes"]),
    ("convite_criado", &["pessoa_id", "cargo_id", "reenvio"]),
    ("convite_aceito", &["concessao_id", "pessoa_id"]),
    ("convite_recusado", &["pessoa_id"]),
    ("convite_cancelado", &["pessoa_id", "substituido"]),
    ("empresa_renomeada", &["nome_antigo", "nome_novo"]),
    (
        "fazenda_renomeada",
        &[
            "nome_antigo",
            "nome_novo",
            "municipio_antigo",
            "municipio_novo",
        ],
    ),
    ("sub_area_renomeada", &["nome_antigo", "nome_novo"]),
    (
        "territorio_arquivado",
        &["arquivamento", "convites_invalidados"],
    ),
    ("territorio_desarquivado", &["arquivamento"]),
    ("nivel_definido", &["nivel", "nome_antigo", "nome_novo"]),
    ("pacote_gerado", &["versao", "origem", "usuario_so"]),
    (
        "auditoria_consultada",
        &[
            "desde",
            "ate",
            "acao",
            "pessoa_id",
            "alvo_pessoa_id",
            "empresa_id",
        ],
    ),
    ("dados_exportados", &["quantidade", "formato", "tipo"]),
    ("esquema_alterado", &["esquema_id", "versao", "contagem"]),
    ("regra_alterada", &["regra_id", "tipo", "versao"]),
    (
        "validacao_executada",
        &["execucao_id", "versao", "contagem"],
    ),
    (
        "excecao_registrada",
        &["excecao_id", "tipo", "resultado_id"],
    ),
    ("quadro_alterado", &["estudo_id", "versao", "contagem"]),
    ("certificacao_registrada", &["certificacao_id", "sistema"]),
    (
        "cruzamento_executado",
        &["cruzamento_id", "sistema", "contagem"],
    ),
    ("atributo_proposto", &["feicao_id", "atributo_id", "versao"]),
    ("atributo_validado", &["feicao_id", "atributo_id", "versao"]),
    ("atributo_recusado", &["feicao_id", "atributo_id", "versao"]),
    ("lote_proposto", &["lote_id", "contagem"]),
    ("lote_decidido", &["lote_id", "contagem"]),
    (
        "mapeamento_salvo",
        &["camada_esperada_id", "versao", "contagem"],
    ),
    (
        "restricao_alterada",
        &["camada_esperada_id", "categoria_dado_id"],
    ),
    ("rotulo_alterado", &["camada_esperada_id", "atributo_id"]),
    ("data_referencia_alterada", &["revisao_id", "numero"]),
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ErroAuditoria {
    AcaoDesconhecida(String),
}

impl fmt::Display for ErroAuditoria {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::AcaoDesconhecida(acao) => write!(f, "ação de auditoria desconhecida: {acao}"),
        }
    }
}

impl std::error::Error for ErroAuditoria {}

pub fn campos_permitidos(acao: &str) -> Result<&'static [&'static str], ErroAuditoria> {
    if !ACOES.contains(&acao) {
        return Err(ErroAuditoria::AcaoDesconhecida(acao.to_owned()));
    }
    Ok(CAMPOS_PERMITIDOS
        .iter()
        .find(|(nome, _)| *nome == acao)
        .map(|(_, campos)| *campos)
        .unwrap_or(&[]))
}

/// Filtra o detalhe pela allowlist da ação; também é a checagem da lista fechada de ações.
pub fn detalhe_filtrado(
    acao: &str,
    detalhes: Map<String, Value>,
) -> Result<Map<String, Value>, ErroAuditoria> {
    let permitidos = campos_permitidos(acao)?;
    Ok(detalhes
        .into_iter()
        .filter(|(chave, _)| permitidos.contains(&chave.as_str()))
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn mapa(valor: Value) -> Map<String, Value> {
        valor.as_object().cloned().expect("objeto de teste")
    }

    #[test]
    fn erro_de_auditoria_mostra_a_acao_recusada() {
        let erro = ErroAuditoria::AcaoDesconhecida("acao_inventada".into());
        assert!(erro.to_string().contains("acao_inventada"));
        assert!(std::error::Error::source(&erro).is_none());
    }

    #[test]
    fn acao_desconhecida_falha() {
        assert_eq!(
            detalhe_filtrado("acao_inventada", mapa(json!({"valor": "x"}))),
            Err(ErroAuditoria::AcaoDesconhecida("acao_inventada".into()))
        );
    }

    #[test]
    fn acao_sem_entrada_grava_detalhe_vazio() {
        assert!(
            !CAMPOS_PERMITIDOS
                .iter()
                .any(|(nome, _)| *nome == "fazenda_criada")
        );
        let detalhe = detalhe_filtrado(
            "fazenda_criada",
            mapa(json!({"nome": "F1", "valor": "R$ 10"})),
        )
        .unwrap();
        assert!(detalhe.is_empty());
    }

    #[test]
    fn chave_fora_da_allowlist_e_descartada() {
        let detalhe = detalhe_filtrado(
            "atributo_validado",
            mapa(json!({
                "feicao_id": 7,
                "atributo_id": 3,
                "versao": 2,
                "valor": "R$ 10",
                "cpf": "52998224725"
            })),
        )
        .unwrap();
        assert_eq!(
            Value::Object(detalhe),
            json!({"feicao_id": 7, "atributo_id": 3, "versao": 2})
        );
    }

    #[test]
    fn conta_bloqueada_aceita_so_segundos() {
        let detalhe = detalhe_filtrado(
            "conta_bloqueada",
            mapa(json!({"segundos": 30, "cpf": "52998224725"})),
        )
        .unwrap();
        assert_eq!(Value::Object(detalhe), json!({"segundos": 30}));
        assert_eq!(campos_permitidos("conta_bloqueada").unwrap(), &["segundos"]);
    }

    #[test]
    fn acoes_e_campos_permitidos_sao_consistentes_e_sem_duplicados() {
        let acoes: std::collections::BTreeSet<_> = ACOES.iter().copied().collect();
        assert_eq!(acoes.len(), ACOES.len(), "ACOES tem duplicados");
        let mut acoes_com_campos = std::collections::BTreeSet::new();
        let chave_sensivel = ["c", "p", "f"].concat();
        for (acao, campos) in CAMPOS_PERMITIDOS {
            assert!(
                acoes.contains(acao),
                "CAMPO_PERMITIDOS aponta ação desconhecida: {acao}"
            );
            assert!(
                acoes_com_campos.insert(*acao),
                "CAMPO_PERMITIDOS repete ação: {acao}"
            );
            let campos_unicos: std::collections::BTreeSet<_> = campos.iter().copied().collect();
            assert_eq!(
                campos_unicos.len(),
                campos.len(),
                "campos duplicados na ação {acao}"
            );
            let mut entrada = Map::new();
            for campo in *campos {
                entrada.insert((*campo).to_owned(), Value::String("valor".into()));
            }
            entrada.insert(
                chave_sensivel.clone(),
                Value::String("valor-sensivel".into()),
            );
            let filtrado = detalhe_filtrado(acao, entrada).unwrap();
            let esperadas: std::collections::BTreeSet<_> =
                campos.iter().map(|campo| (*campo).to_owned()).collect();
            let obtidas: std::collections::BTreeSet<_> = filtrado.keys().cloned().collect();
            assert_eq!(
                obtidas, esperadas,
                "detalhe filtrado divergiu na ação {acao}"
            );
            assert!(
                !filtrado.contains_key(&chave_sensivel),
                "chave sensível passou na ação {acao}"
            );
            for campo in *campos {
                assert_eq!(
                    filtrado.get(*campo),
                    Some(&Value::String("valor".into())),
                    "valor permitido mudou na ação {acao}"
                );
            }
        }
    }
}
