//! Criação de empresa com o Administrador titular (spec 021 Fase 2, F1, T2.1; Django `territorio.cadastro.criar_empresa`).
//!
//! Uma transação: a função `app.criar_empresa_com_titular` (SECURITY DEFINER, migração 0012) grava empresa, níveis,
//! cargos-base, categorias, titular e concessão; em seguida `app.carregar_acervo_de_fabrica` (migração 0017) grava o
//! acervo de fábrica (tipos, camadas, regras e esquemas); a auditoria entra na mesma transação, com alvo (`alvo_tipo`, `alvo_id`,
//! `empresa_id`, como o Django); o commit fecha tudo. Sem autoridade de plataforma, a função recusa e nada fica gravado.
//! CPF chega só como busca e cifra, nunca em claro.

use crate::{
    AlvoAuditoria, ErroBanco, escopo_da_pessoa, registrar_auditoria_com_alvo,
    transacao_com_contexto,
};
use sqlx::{PgPool, Postgres, Transaction};

/// Dados já validados pela camada web. O CPF chega como `cpf_busca` (HMAC) e `cpf_cifrado` (AEAD); o segredo do link de
/// criar senha, só como SHA-256 (`hash_segredo`, 64 hex). O titular não recebe senha.
pub struct NovaEmpresa<'a> {
    pub nome: &'a str,
    pub nome_titular: &'a str,
    pub email_titular: &'a str,
    pub cpf_busca: &'a str,
    pub cpf_cifrado: &'a [u8],
    pub hash_segredo: &'a str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EmpresaCriada {
    pub empresa_id: i64,
    pub titular_id: i64,
}

#[derive(Debug, thiserror::Error)]
pub enum ErroCriarEmpresa {
    /// Quem pede não é Administrador da plataforma (ou o contexto assinado não confere): nada foi gravado.
    #[error("sem autoridade de plataforma")]
    SemAutoridade,
    /// CPF já cadastrado (a unicidade de `cpf_busca` é do banco, então vale também na corrida).
    #[error("CPF já cadastrado")]
    CpfDuplicado,
    /// Nome de empresa ativa já existente (Django `nome_duplicado`, `cadastro.nome_unico`).
    #[error("nome de empresa já existe")]
    NomeDuplicado,
    #[error(transparent)]
    Banco(#[from] ErroBanco),
}

// SQLSTATE e restrição de CPF: um lugar só, usado também pelo convite (`convite.rs`).
pub(crate) const CODIGO_SEM_PRIVILEGIO: &str = "42501";
pub(crate) const CODIGO_UNICIDADE: &str = "23505";
pub(crate) const RESTRICAO_CPF: &str = "pessoa_cpf_busca_idx";
// Mensagem que a função levanta para nome repetido (código de unicidade, sem restrição nomeada).
const MENSAGEM_NOME_DUPLICADO: &str = "nome_duplicado";
// Índice único de nome ativo (0025): a corrida com renomear/outra criação chega sem a mensagem da função.
const RESTRICAO_NOME_ATIVO: &str = "empresa_nome_ativo_unico";

/// Transação com o contexto assinado da pessoa (escopo calculado pelo banco). Único caminho de abertura desta área.
pub(crate) async fn transacao_do_solicitante<'a>(
    pool: &'a PgPool,
    solicitante: i64,
    segredo: &[u8],
) -> Result<Transaction<'a, Postgres>, ErroBanco> {
    let escopo = escopo_da_pessoa(pool, solicitante, segredo).await?;
    transacao_com_contexto(
        pool,
        solicitante,
        &escopo.plataforma,
        &escopo.empresas,
        &escopo.empresas_de_fazendas,
        &escopo.fazendas,
        segredo,
    )
    .await
}

/// Pergunta ao banco se a pessoa pode criar empresa: a mesma regra que a função de criação repete antes de gravar.
pub async fn pode_criar_empresa(
    pool: &PgPool,
    solicitante: i64,
    segredo: &[u8],
) -> Result<bool, ErroBanco> {
    let mut tx = transacao_do_solicitante(pool, solicitante, segredo).await?;
    let pode: bool = sqlx::query_scalar("SELECT app.pode_criar_empresa()")
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(pode)
}

/// Cria a empresa com o titular. `solicitante` é a pessoa da sessão; a autoridade é checada no banco, não aqui.
pub async fn criar_empresa_com_titular(
    pool: &PgPool,
    solicitante: i64,
    nova: &NovaEmpresa<'_>,
    segredo: &[u8],
) -> Result<EmpresaCriada, ErroCriarEmpresa> {
    let mut tx = transacao_do_solicitante(pool, solicitante, segredo).await?;
    let (empresa_id, titular_id, cargo_id, concessao_id) =
        sqlx::query_as::<_, (i64, i64, i64, i64)>(
            "SELECT id_empresa, id_titular, id_cargo_administrador, id_concessao
           FROM app.criar_empresa_com_titular($1, $2, $3, $4, $5, $6)",
        )
        .bind(nova.nome)
        .bind(nova.nome_titular)
        .bind(nova.email_titular)
        .bind(nova.cpf_busca)
        .bind(nova.cpf_cifrado)
        .bind(nova.hash_segredo)
        .fetch_one(&mut *tx)
        .await
        .map_err(traduzir)?;
    // Acervo de fábrica (Django `cadastro.py:87-91`): tipos, camadas, regras e esquemas, na mesma transação da empresa.
    sqlx::query("SELECT app.carregar_acervo_de_fabrica($1)")
        .bind(empresa_id)
        .execute(&mut *tx)
        .await
        .map_err(traduzir)?;
    auditar_criacao(
        &mut tx,
        solicitante,
        empresa_id,
        titular_id,
        cargo_id,
        concessao_id,
    )
    .await?;
    tx.commit().await.map_err(ErroBanco::from)?;
    Ok(EmpresaCriada {
        empresa_id,
        titular_id,
    })
}

/// Auditoria da criação na mesma transação, com alvo como em `cadastro.py`: empresa (85), pessoa titular (95) e concessão
/// (100), todos com o `empresa_id` da empresa criada.
async fn auditar_criacao(
    tx: &mut Transaction<'_, Postgres>,
    solicitante: i64,
    empresa_id: i64,
    titular_id: i64,
    cargo_id: i64,
    concessao_id: i64,
) -> Result<(), ErroBanco> {
    registrar_auditoria_com_alvo(
        tx,
        Some(solicitante),
        "empresa_criada",
        serde_json::Map::new(),
        AlvoAuditoria {
            tipo: "Empresa",
            id: empresa_id,
            empresa_id: Some(empresa_id),
            fazenda_id: None,
            sub_area_id: None,
        },
    )
    .await?;
    registrar_auditoria_com_alvo(
        tx,
        Some(solicitante),
        "pessoa_criada",
        serde_json::Map::new(),
        AlvoAuditoria {
            tipo: "Pessoa",
            id: titular_id,
            empresa_id: Some(empresa_id),
            fazenda_id: None,
            sub_area_id: None,
        },
    )
    .await?;
    let mut concessao = serde_json::Map::new();
    concessao.insert("pessoa_id".to_owned(), titular_id.into());
    concessao.insert("cargo_id".to_owned(), cargo_id.into());
    concessao.insert("fazenda_id".to_owned(), serde_json::Value::Null);
    concessao.insert("sub_area_id".to_owned(), serde_json::Value::Null);
    registrar_auditoria_com_alvo(
        tx,
        Some(solicitante),
        "concessao_criada",
        concessao,
        AlvoAuditoria {
            tipo: "Concessao",
            id: concessao_id,
            empresa_id: Some(empresa_id),
            fazenda_id: None,
            sub_area_id: None,
        },
    )
    .await?;
    Ok(())
}

fn traduzir(erro: sqlx::Error) -> ErroCriarEmpresa {
    match erro.as_database_error() {
        Some(banco) if banco.code().as_deref() == Some(CODIGO_SEM_PRIVILEGIO) => {
            ErroCriarEmpresa::SemAutoridade
        }
        Some(banco)
            if banco.code().as_deref() == Some(CODIGO_UNICIDADE)
                && banco.constraint() == Some(RESTRICAO_CPF) =>
        {
            ErroCriarEmpresa::CpfDuplicado
        }
        Some(banco)
            if banco.code().as_deref() == Some(CODIGO_UNICIDADE)
                && (banco.message() == MENSAGEM_NOME_DUPLICADO
                    || banco.constraint() == Some(RESTRICAO_NOME_ATIVO)) =>
        {
            ErroCriarEmpresa::NomeDuplicado
        }
        _ => ErroCriarEmpresa::Banco(ErroBanco::from(erro)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Erro que não é de SQL (sem código de banco) cai no erro genérico do banco, sem virar "sem autoridade".
    #[test]
    fn erro_sem_codigo_de_banco_vira_erro_do_banco() {
        assert!(matches!(
            traduzir(sqlx::Error::RowNotFound),
            ErroCriarEmpresa::Banco(_)
        ));
    }
}
