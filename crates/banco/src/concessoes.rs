//! Concessão de cargo e revogação (spec 021 Fase 4, T4.2 e T4.3; Django `permissao.delegacao.conceder` e
//! `revogar_concessao`). Uma transação por operação: a função `app.conceder_acesso` (migração 0023) confere a autoridade
//! com o contexto assinado e grava a concessão (ou devolve a vigente, idempotente); `app.revogar_concessao_acesso` grava
//! `revogada_em` e `revogada_por_id`, sem apagar. A auditoria entra na mesma transação, com o contrato da allowlist. Motivo
//! de revogação é texto livre, sanitizado aqui antes de ir para a auditoria.

use crate::empresa::transacao_do_solicitante;
use crate::{AlvoAuditoria, ErroBanco, registrar_auditoria_com_alvo};
use serde_json::{Map, Value, json};
use sqlx::{PgPool, Postgres, Transaction};

/// Limite do motivo de revogação, em caracteres (decisão do agente: cabe numa linha de auditoria e numa tela).
pub const MOTIVO_MAXIMO: usize = 240;

/// Concessão proposta. `inicio` e `fim` vêm em RFC 3339 já validados pela camada web; `None` é período aberto.
#[derive(Debug, Clone, Copy)]
pub struct NovaConcessao<'a> {
    pub pessoa: i64,
    pub cargo_id: i64,
    pub empresa_id: i64,
    pub fazenda_id: Option<i64>,
    pub sub_area_id: Option<i64>,
    pub inicio: Option<&'a str>,
    pub fim: Option<&'a str>,
    pub categorias: &'a [i64],
}

/// Resultado da concessão: o id usado e se foi criada agora (`false` quando a vigente já existia).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResultadoConcessao {
    pub concessao: i64,
    pub criada: bool,
}

/// Recusas de concessão e de revogação. Inexistente e fora do escopo são a mesma resposta (`NaoEncontrada`).
#[derive(Debug, thiserror::Error)]
pub enum ErroConcessao {
    /// Quem age não tem a ação, o nível ou a categoria do cargo proposto: nada foi gravado.
    #[error("sem autoridade para conceder")]
    SemAutoridade,
    #[error("categoria não aceita neste cargo")]
    CategoriaIncompativel,
    #[error("categoria arquivada ou de outra empresa")]
    CategoriaArquivada,
    #[error("período inválido")]
    PeriodoInvalido,
    #[error("pessoa não encontrada")]
    PessoaNaoEncontrada,
    #[error("concessão não encontrada")]
    NaoEncontrada,
    /// O Administrador titular só sai por transferência de titularidade.
    #[error("o Administrador titular só sai por transferência de titularidade")]
    TitularProtegido,
    #[error("concessão já revogada")]
    JaRevogada,
    #[error(transparent)]
    Banco(#[from] ErroBanco),
}

const CODIGO_CHECAGEM: &str = "23514";
const CODIGO_SEM_PRIVILEGIO: &str = "42501";
const CODIGO_NAO_ENCONTRADO: &str = "P0002";

/// Concede o cargo no escopo, com categorias e período. Idempotente: a mesma concessão vigente volta sem gravar nada.
pub async fn conceder(
    pool: &PgPool,
    quem: i64,
    nova: NovaConcessao<'_>,
    segredo: &[u8],
) -> Result<ResultadoConcessao, ErroConcessao> {
    let mut tx = transacao_do_solicitante(pool, quem, segredo).await?;
    let (concessao, criada): (i64, bool) = sqlx::query_as(
        "SELECT concessao_id, criada FROM app.conceder_acesso(
            $1, $2, $3, $4, $5, $6::timestamptz, $7::timestamptz, $8)",
    )
    .bind(nova.pessoa)
    .bind(nova.cargo_id)
    .bind(nova.empresa_id)
    .bind(nova.fazenda_id)
    .bind(nova.sub_area_id)
    .bind(nova.inicio)
    .bind(nova.fim)
    .bind(nova.categorias)
    .fetch_one(&mut *tx)
    .await
    .map_err(traduzir)?;
    if criada {
        let detalhe = objeto(json!({
            "pessoa_id": nova.pessoa,
            "cargo_id": nova.cargo_id,
            "fazenda_id": nova.fazenda_id,
            "sub_area_id": nova.sub_area_id,
        }));
        evento(
            &mut tx,
            quem,
            "concessao_criada",
            detalhe,
            concessao,
            nova.empresa_id,
        )
        .await?;
    }
    tx.commit().await.map_err(ErroBanco::from)?;
    Ok(ResultadoConcessao { concessao, criada })
}

/// Revoga a concessão de quem age e audita `concessao_revogada` na mesma transação. `motivo` é opcional: vazio ou só
/// com caracteres de controle não entra na auditoria, e não impede a revogação.
pub async fn revogar(
    pool: &PgPool,
    quem: i64,
    concessao: i64,
    motivo: Option<&str>,
    segredo: &[u8],
) -> Result<(), ErroConcessao> {
    let mut tx = transacao_do_solicitante(pool, quem, segredo).await?;
    let (pessoa, empresa): (i64, i64) =
        sqlx::query_as("SELECT pessoa_id, empresa_id FROM app.revogar_concessao_acesso($1)")
            .bind(concessao)
            .fetch_one(&mut *tx)
            .await
            .map_err(traduzir)?;
    let mut detalhe = objeto(json!({"pessoa_id": pessoa}));
    if let Some(texto) = motivo.and_then(sanitizar_motivo) {
        detalhe.insert("motivo".to_owned(), Value::String(texto));
    }
    evento(
        &mut tx,
        quem,
        "concessao_revogada",
        detalhe,
        concessao,
        empresa,
    )
    .await?;
    tx.commit().await.map_err(ErroBanco::from)?;
    Ok(())
}

/// O que a revogação da concessão vai tirar, para a tela de confirmação (`app.descreve_revogacao`). Sem dado de pessoa.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Confirmacao {
    pub pessoa_id: i64,
    pub cargo_nome: String,
    pub cargo_base: String,
    pub fazenda_id: Option<i64>,
    pub sub_area_id: Option<i64>,
    pub titular_protegido: bool,
    pub ja_revogada: bool,
}

/// Lê a confirmação de revogação. Quem não pode revogar, ou concessão inexistente, recebe `NaoEncontrada` (a mesma resposta).
pub async fn descrever_revogacao(
    pool: &PgPool,
    quem: i64,
    concessao: i64,
    segredo: &[u8],
) -> Result<Confirmacao, ErroConcessao> {
    let mut tx = transacao_do_solicitante(pool, quem, segredo).await?;
    let (pessoa_id, cargo_nome, cargo_base, fazenda_id, sub_area_id, titular_protegido, ja_revogada): (
        i64,
        String,
        String,
        Option<i64>,
        Option<i64>,
        bool,
        bool,
    ) = sqlx::query_as(
        "SELECT pessoa_id, cargo_nome, cargo_base, fazenda_id, sub_area_id, titular_protegido, revogada
           FROM app.descreve_revogacao($1)",
    )
    .bind(concessao)
    .fetch_one(&mut *tx)
    .await
    .map_err(traduzir)?;
    tx.commit().await.map_err(ErroBanco::from)?;
    Ok(Confirmacao {
        pessoa_id,
        cargo_nome,
        cargo_base,
        fazenda_id,
        sub_area_id,
        titular_protegido,
        ja_revogada,
    })
}

/// Motivo pronto para a auditoria: sem caracteres de controle, sem `<` nem `>` (nada de tag HTML), aparado e limitado a
/// `MOTIVO_MAXIMO` caracteres. Devolve `None` quando não sobra texto.
pub fn sanitizar_motivo(bruto: &str) -> Option<String> {
    let limpo: String = bruto
        .chars()
        .filter(|c| !c.is_control() && *c != '<' && *c != '>')
        .collect();
    let aparado = limpo.trim();
    if aparado.is_empty() {
        return None;
    }
    Some(aparado.chars().take(MOTIVO_MAXIMO).collect())
}

// Recusas da função pelo código e pela mensagem. Qualquer outra falha é erro de banco (a web responde 500 sem detalhe).
fn traduzir(erro: sqlx::Error) -> ErroConcessao {
    let (codigo, mensagem) = match erro.as_database_error() {
        Some(banco) => (
            banco.code().map(|c| c.into_owned()),
            banco.message().to_owned(),
        ),
        None => (None, String::new()),
    };
    match (codigo.as_deref(), mensagem.as_str()) {
        (Some(CODIGO_SEM_PRIVILEGIO), "sem_autoridade") => ErroConcessao::SemAutoridade,
        (Some(CODIGO_CHECAGEM), "categoria_incompativel") => ErroConcessao::CategoriaIncompativel,
        (Some(CODIGO_CHECAGEM), "categoria_arquivada") => ErroConcessao::CategoriaArquivada,
        (Some(CODIGO_CHECAGEM), "periodo_invalido") => ErroConcessao::PeriodoInvalido,
        (Some(CODIGO_NAO_ENCONTRADO), "pessoa_nao_encontrada") => {
            ErroConcessao::PessoaNaoEncontrada
        }
        (Some(CODIGO_NAO_ENCONTRADO), "concessao_nao_encontrada") => ErroConcessao::NaoEncontrada,
        (Some(CODIGO_CHECAGEM), "titular_protegido") => ErroConcessao::TitularProtegido,
        (Some(CODIGO_CHECAGEM), "concessao_ja_revogada") => ErroConcessao::JaRevogada,
        _ => ErroConcessao::Banco(ErroBanco::from(erro)),
    }
}

// Uma linha de auditoria com alvo (Concessao) e a empresa, na transação de quem age.
async fn evento(
    tx: &mut Transaction<'_, Postgres>,
    quem: i64,
    acao: &str,
    detalhe: Map<String, Value>,
    concessao: i64,
    empresa: i64,
) -> Result<(), ErroBanco> {
    registrar_auditoria_com_alvo(
        tx,
        Some(quem),
        acao,
        detalhe,
        AlvoAuditoria {
            tipo: "Concessao",
            id: concessao,
            empresa_id: Some(empresa),
            fazenda_id: None,
            sub_area_id: None,
        },
    )
    .await
}

fn objeto(valor: Value) -> Map<String, Value> {
    match valor {
        Value::Object(mapa) => mapa,
        _ => Map::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn motivo_com_html_perde_as_marcas_e_fica_texto() {
        assert_eq!(
            sanitizar_motivo("  <b>Saiu</b> da equipe\u{0}  ").as_deref(),
            Some("bSaiu/b da equipe")
        );
    }

    #[test]
    fn motivo_vazio_ou_so_controle_vira_none() {
        assert_eq!(sanitizar_motivo(""), None);
        assert_eq!(sanitizar_motivo("   \u{7}\n  "), None);
        assert_eq!(sanitizar_motivo("<>"), None);
    }

    #[test]
    fn motivo_longo_e_cortado_no_limite() {
        let longo = "a".repeat(MOTIVO_MAXIMO + 50);
        let limpo = sanitizar_motivo(&longo).expect("sobrou texto");
        assert_eq!(limpo.chars().count(), MOTIVO_MAXIMO);
    }

    #[test]
    fn motivo_normal_passa_intacto() {
        assert_eq!(
            sanitizar_motivo("Troca de função").as_deref(),
            Some("Troca de função")
        );
    }
}
