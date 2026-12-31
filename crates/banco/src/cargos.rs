//! Listagem de cargos e de categorias de dado da empresa (spec 021 Fase 4, T4.1 parcial). O alcance é decidido no banco
//! com `app.autorizado_empresa_inteira` (só concessão da empresa inteira; 0021): sem concessão vigente na empresa a resposta é `SemAcesso`
//! (404 na web, igual ao de fora do escopo); com concessão mas sem a ação, `SemAlcance` (403). A RLS de `cargo` e
//! `categoria_dado` (escopo `ver`) continua valendo por baixo. Sem CPF nem dado de pessoa.

use crate::empresa::transacao_do_solicitante;
use crate::{AlvoAuditoria, ErroBanco, registrar_auditoria_com_alvo};
use sqlx::PgPool;

/// Cargo da empresa. `versao` é a base da concorrência otimista de `alterar_cargo` (lida na listagem para o formulário).
#[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
pub struct CargoLinha {
    pub id: i64,
    pub nome: String,
    pub nivel: i32,
    pub de_base: bool,
    pub versao: i32,
    /// Chaves das permissões vigentes (sem `revogada_em`), em ordem de código (`COLLATE "C"`, como o `sorted` do Django).
    pub permissoes: Vec<String>,
}

/// Categoria de dado da empresa.
#[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
pub struct CategoriaLinha {
    pub id: i64,
    pub nome: String,
    /// Arquivada (`arquivada_em` preenchido): segue na lista, marcada, como a leitura por id do Django.
    pub arquivada: bool,
}

/// Resultado da listagem: a lista, ou a recusa que a web traduz (404 sem concessão na empresa, 403 sem a ação).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Resposta<T> {
    Lista(Vec<T>),
    SemAcesso,
    SemAlcance,
}

/// Permissão do catálogo da tela de cargo (`app.catalogo_permissoes`): chave, rótulo em português e se pode ser delegada.
#[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
pub struct PermissaoCatalogo {
    pub chave: String,
    pub descricao: String,
    pub delegavel: bool,
}

/// Detalhe de um cargo: achado, ou a recusa que a web traduz (inexistente e fora do escopo respondem igual, 404).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Detalhe<T> {
    Achado(T),
    NaoEncontrado,
    SemAcesso,
    SemAlcance,
}

/// Catálogo de permissões que cabem num cargo, para quem gerencia cargo na empresa. Sem a ação: `SemAcesso` ou `SemAlcance`.
pub async fn catalogo_permissoes(
    pool: &PgPool,
    quem: i64,
    empresa: i64,
    segredo: &[u8],
) -> Result<Resposta<PermissaoCatalogo>, ErroBanco> {
    let mut tx = transacao_do_solicitante(pool, quem, segredo).await?;
    if let Some(recusa) = recusa(&mut tx, quem, empresa, "gerenciar_cargo").await? {
        tx.commit().await?;
        return Ok(recusa);
    }
    let lista =
        sqlx::query_as("SELECT chave, descricao, delegavel FROM app.catalogo_permissoes($1)")
            .bind(empresa)
            .fetch_all(&mut *tx)
            .await?;
    tx.commit().await?;
    Ok(Resposta::Lista(lista))
}

/// Um cargo da empresa, com permissões vigentes e versão (base de `alterar_cargo`). Cargo de outra empresa ou inexistente
/// é `NaoEncontrado`, sem revelar se existe.
pub async fn detalhar_cargo(
    pool: &PgPool,
    quem: i64,
    empresa: i64,
    cargo: i64,
    segredo: &[u8],
) -> Result<Detalhe<CargoLinha>, ErroBanco> {
    Ok(match listar_cargos(pool, quem, empresa, segredo).await? {
        Resposta::Lista(cargos) => cargos
            .into_iter()
            .find(|linha| linha.id == cargo)
            .map_or(Detalhe::NaoEncontrado, Detalhe::Achado),
        Resposta::SemAcesso => Detalhe::SemAcesso,
        Resposta::SemAlcance => Detalhe::SemAlcance,
    })
}

/// Cargos de `empresa` para `quem`, na ordem do id.
pub async fn listar_cargos(
    pool: &PgPool,
    quem: i64,
    empresa: i64,
    segredo: &[u8],
) -> Result<Resposta<CargoLinha>, ErroBanco> {
    let mut tx = transacao_do_solicitante(pool, quem, segredo).await?;
    if let Some(recusa) = recusa(&mut tx, quem, empresa, "gerenciar_cargo").await? {
        tx.commit().await?;
        return Ok(recusa);
    }
    // Função com o dono: o papel app não lê `cargo_permissao` (0001). Autoridade dentro da função, como em `alterar_cargo`.
    let lista = sqlx::query_as("SELECT * FROM app.cargos_com_permissoes($1)")
        .bind(empresa)
        .fetch_all(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Resposta::Lista(lista))
}

/// Categorias de dado de `empresa` para `quem`, na ordem do id.
pub async fn listar_categorias(
    pool: &PgPool,
    quem: i64,
    empresa: i64,
    segredo: &[u8],
) -> Result<Resposta<CategoriaLinha>, ErroBanco> {
    let mut tx = transacao_do_solicitante(pool, quem, segredo).await?;
    if let Some(recusa) = recusa(&mut tx, quem, empresa, "gerenciar_categoria_dado").await? {
        tx.commit().await?;
        return Ok(recusa);
    }
    let lista = sqlx::query_as(
        "SELECT id, nome, arquivada_em IS NOT NULL AS arquivada FROM app.categoria_dado WHERE empresa_id = $1 ORDER BY id",
    )
    .bind(empresa)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Resposta::Lista(lista))
}

/// Autoridade de escrita, antes de ler o corpo (decisão da revisão, 2026-12-26): `Some(SemAcesso)` sem concessão na
/// empresa, `Some(SemAlcance)` com concessão sem a ação, `None` quando a ação vale. A web responde 404/403 antes do 400.
pub async fn autoridade_de_escrita(
    pool: &PgPool,
    quem: i64,
    empresa: i64,
    acao: &str,
    segredo: &[u8],
) -> Result<Option<Recusa>, ErroBanco> {
    let mut tx = transacao_do_solicitante(pool, quem, segredo).await?;
    let recusado: Option<Resposta<()>> = recusa(&mut tx, quem, empresa, acao).await?;
    tx.commit().await?;
    Ok(match recusado {
        Some(Resposta::SemAcesso) => Some(Recusa::SemAcesso),
        Some(Resposta::SemAlcance) => Some(Recusa::SemAlcance),
        Some(Resposta::Lista(_)) | None => None,
    })
}

// Recusa de acesso à listagem, ou `None` quando a ação vale na empresa inteira. Sem concessão vigente na empresa é
// `SemAcesso`; com concessão, mas sem a ação, é `SemAlcance`. Mesma regra de `pessoas::listar`.
async fn recusa<T>(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    quem: i64,
    empresa: i64,
    acao: &str,
) -> Result<Option<Resposta<T>>, ErroBanco> {
    let pode: bool = sqlx::query_scalar("SELECT app.autorizado_empresa_inteira($1, $2)")
        .bind(empresa)
        .bind(acao)
        .fetch_one(&mut **tx)
        .await?;
    if pode {
        return Ok(None);
    }
    let concessao: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM app.concessao c WHERE c.pessoa_id = $1 AND c.empresa_id = $2 \
         AND c.revogada_em IS NULL AND (c.fim IS NULL OR c.fim > now()))",
    )
    .bind(quem)
    .bind(empresa)
    .fetch_one(&mut **tx)
    .await?;
    Ok(Some(if concessao {
        Resposta::SemAlcance
    } else {
        Resposta::SemAcesso
    }))
}

/// Motivo de recusa de escrita. A web traduz: 404 sem corpo (`SemAcesso`, `CargoNaoEncontrado`, `CategoriaNaoEncontrada`),
/// 403 sem corpo (`SemAlcance`), 400 e 409 com o código. Nome, base e permissão são checados no banco (0021 e 0022).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Recusa {
    SemAcesso,
    SemAlcance,
    CargoNaoEncontrado,
    CategoriaNaoEncontrada,
    NomeInvalido,
    NomeRepetido,
    PermissaoInvalida,
    BaseInvalida,
    CargoFixo,
    VersaoAntiga,
    CategoriaDesatualizada,
    CategoriaJaArquivada,
    CategoriaJaAtiva,
    CategoriaUltimaAtiva,
}

/// Erro de escrita: recusa de regra, ou falha do banco (que a web responde com 500, sem detalhe).
#[derive(Debug)]
pub enum ErroEscrita {
    Recusado(Recusa),
    Banco(ErroBanco),
}

impl From<ErroBanco> for ErroEscrita {
    fn from(erro: ErroBanco) -> Self {
        ErroEscrita::Banco(erro)
    }
}

impl From<sqlx::Error> for ErroEscrita {
    fn from(erro: sqlx::Error) -> Self {
        ErroEscrita::Banco(ErroBanco::from(erro))
    }
}

// Mensagem levantada pelas funções 0021 e 0022 vira `Recusa`; qualquer outra falha continua erro de banco.
fn traduzir(erro: sqlx::Error) -> ErroEscrita {
    let mensagem = erro
        .as_database_error()
        .map(|banco| banco.message().to_owned());
    let recusa = match mensagem.as_deref() {
        Some("sem_acesso") => Recusa::SemAcesso,
        Some("sem_alcance") => Recusa::SemAlcance,
        Some("cargo_nao_encontrado") => Recusa::CargoNaoEncontrado,
        Some("categoria_nao_encontrada") => Recusa::CategoriaNaoEncontrada,
        Some("nome_invalido") => Recusa::NomeInvalido,
        Some("nome_repetido") => Recusa::NomeRepetido,
        Some("permissao_invalida") => Recusa::PermissaoInvalida,
        Some("base_invalida") => Recusa::BaseInvalida,
        Some("cargo_fixo") => Recusa::CargoFixo,
        Some("cargo_alterado_por_outra_pessoa") => Recusa::VersaoAntiga,
        Some("categoria_desatualizada") => Recusa::CategoriaDesatualizada,
        Some("categoria_ja_arquivada") => Recusa::CategoriaJaArquivada,
        Some("categoria_ja_ativa") => Recusa::CategoriaJaAtiva,
        Some("categoria_ultima_ativa") => Recusa::CategoriaUltimaAtiva,
        _ => return ErroEscrita::Banco(ErroBanco::from(erro)),
    };
    ErroEscrita::Recusado(recusa)
}

// Detalhe do evento: só as chaves da allowlist de `cargo_alterado` (nome, base, permissoes).
fn detalhes_cargo(
    nome: &str,
    base: Option<&str>,
    permissoes: &[String],
) -> serde_json::Map<String, serde_json::Value> {
    let mut mapa = serde_json::Map::new();
    mapa.insert("nome".to_owned(), nome.into());
    if let Some(base) = base {
        mapa.insert("base".to_owned(), base.into());
    }
    mapa.insert("permissoes".to_owned(), permissoes.into());
    mapa
}

// Chaves vigentes do cargo, como `app.cargos_com_permissoes` as devolve (ordem `COLLATE "C"`). O papel app não lê `cargo_permissao`.
async fn permissoes_do_cargo(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    empresa: i64,
    cargo: i64,
) -> Result<Vec<String>, ErroBanco> {
    Ok(
        sqlx::query_scalar("SELECT permissoes FROM app.cargos_com_permissoes($1) WHERE id = $2")
            .bind(empresa)
            .bind(cargo)
            .fetch_one(&mut **tx)
            .await?,
    )
}

/// Cria cargo da empresa com `permissoes` (chaves do catálogo) e grava a auditoria na mesma transação. Devolve o id.
pub async fn criar_cargo(
    pool: &PgPool,
    quem: i64,
    empresa: i64,
    nome: &str,
    base: &str,
    permissoes: &[String],
    segredo: &[u8],
) -> Result<i64, ErroEscrita> {
    let mut tx = transacao_do_solicitante(pool, quem, segredo).await?;
    let cargo: i64 = sqlx::query_scalar("SELECT app.criar_cargo($1, $2, $3, $4)")
        .bind(empresa)
        .bind(nome)
        .bind(base)
        .bind(permissoes)
        .fetch_one(&mut *tx)
        .await
        .map_err(traduzir)?;
    // Auditoria grava o que o banco persistiu (a função acrescenta `ver_revisao_em_analise`), não o que foi pedido.
    let gravadas = permissoes_do_cargo(&mut tx, empresa, cargo).await?;
    registrar_auditoria_com_alvo(
        &mut tx,
        Some(quem),
        "cargo_alterado",
        detalhes_cargo(nome.trim(), Some(base), &gravadas),
        AlvoAuditoria {
            tipo: "Cargo",
            id: cargo,
            empresa_id: Some(empresa),
            fazenda_id: None,
            sub_area_id: None,
        },
    )
    .await?;
    tx.commit().await?;
    Ok(cargo)
}

/// Alteração de cargo: a empresa e o cargo de destino, o nome e as permissões novas, e a versão que quem edita leu.
pub struct AlteracaoCargo<'a> {
    pub empresa: i64,
    pub cargo: i64,
    pub nome: &'a str,
    pub permissoes: &'a [String],
    pub versao_lida: i32,
}

/// Altera nome e permissões do cargo da empresa, com a versão que quem edita leu. Devolve a versão nova.
pub async fn alterar_cargo(
    pool: &PgPool,
    quem: i64,
    alteracao: AlteracaoCargo<'_>,
    segredo: &[u8],
) -> Result<i32, ErroEscrita> {
    let AlteracaoCargo {
        empresa,
        cargo,
        nome,
        permissoes,
        versao_lida,
    } = alteracao;
    let mut tx = transacao_do_solicitante(pool, quem, segredo).await?;
    let nova_versao: i32 = sqlx::query_scalar("SELECT app.alterar_cargo($1, $2, $3, $4, $5)")
        .bind(empresa)
        .bind(cargo)
        .bind(nome)
        .bind(permissoes)
        .bind(versao_lida)
        .fetch_one(&mut *tx)
        .await
        .map_err(traduzir)?;
    let gravadas = permissoes_do_cargo(&mut tx, empresa, cargo).await?;
    registrar_auditoria_com_alvo(
        &mut tx,
        Some(quem),
        "cargo_alterado",
        detalhes_cargo(nome.trim(), None, &gravadas),
        AlvoAuditoria {
            tipo: "Cargo",
            id: cargo,
            empresa_id: Some(empresa),
            fazenda_id: None,
            sub_area_id: None,
        },
    )
    .await?;
    tx.commit().await?;
    Ok(nova_versao)
}

/// Cria categoria de dado da empresa e grava `categoria_dado_criada` na mesma transação. Devolve o id.
pub async fn criar_categoria(
    pool: &PgPool,
    quem: i64,
    empresa: i64,
    nome: &str,
    segredo: &[u8],
) -> Result<i64, ErroEscrita> {
    let mut tx = transacao_do_solicitante(pool, quem, segredo).await?;
    let categoria: i64 = sqlx::query_scalar("SELECT app.criar_categoria_dado($1, $2)")
        .bind(empresa)
        .bind(nome)
        .fetch_one(&mut *tx)
        .await
        .map_err(traduzir)?;
    registrar_auditoria_com_alvo(
        &mut tx,
        Some(quem),
        "categoria_dado_criada",
        categoria_detalhe(categoria),
        AlvoAuditoria {
            tipo: "CategoriaDado",
            id: categoria,
            empresa_id: Some(empresa),
            fazenda_id: None,
            sub_area_id: None,
        },
    )
    .await?;
    tx.commit().await?;
    Ok(categoria)
}

/// Renomeia categoria de dado da empresa e grava `categoria_dado_alterada` na mesma transação. `nome_visto` é o nome que
/// quem edita leu: se o gravado já mudou, `CategoriaDesatualizada` (409) e nada é gravado.
pub async fn renomear_categoria(
    pool: &PgPool,
    quem: i64,
    empresa: i64,
    categoria: i64,
    nome: &str,
    nome_visto: &str,
    segredo: &[u8],
) -> Result<(), ErroEscrita> {
    let mut tx = transacao_do_solicitante(pool, quem, segredo).await?;
    sqlx::query("SELECT app.renomear_categoria_dado($1, $2, $3, $4)")
        .bind(empresa)
        .bind(categoria)
        .bind(nome)
        .bind(nome_visto)
        .execute(&mut *tx)
        .await
        .map_err(traduzir)?;
    registrar_auditoria_com_alvo(
        &mut tx,
        Some(quem),
        "categoria_dado_alterada",
        categoria_detalhe(categoria),
        AlvoAuditoria {
            tipo: "CategoriaDado",
            id: categoria,
            empresa_id: Some(empresa),
            fazenda_id: None,
            sub_area_id: None,
        },
    )
    .await?;
    tx.commit().await?;
    Ok(())
}

/// Arquiva categoria de dado da empresa (sai das opções novas) e grava `categoria_dado_arquivada` na mesma transação.
/// Arquivada, já arquivada ou última ativa são recusas do banco; nada é gravado nelas.
pub async fn arquivar_categoria(
    pool: &PgPool,
    quem: i64,
    empresa: i64,
    categoria: i64,
    segredo: &[u8],
) -> Result<(), ErroEscrita> {
    alternar_arquivamento(
        pool,
        quem,
        empresa,
        categoria,
        segredo,
        Alternancia::Arquivar,
    )
    .await
}

/// Desarquiva categoria de dado da empresa e grava `categoria_dado_desarquivada` na mesma transação. Ativa é recusa.
pub async fn desarquivar_categoria(
    pool: &PgPool,
    quem: i64,
    empresa: i64,
    categoria: i64,
    segredo: &[u8],
) -> Result<(), ErroEscrita> {
    alternar_arquivamento(
        pool,
        quem,
        empresa,
        categoria,
        segredo,
        Alternancia::Desarquivar,
    )
    .await
}

#[derive(Clone, Copy)]
enum Alternancia {
    Arquivar,
    Desarquivar,
}

// A função do banco e a auditoria andam na mesma transação: se a auditoria falha, o arquivamento não fica gravado.
async fn alternar_arquivamento(
    pool: &PgPool,
    quem: i64,
    empresa: i64,
    categoria: i64,
    segredo: &[u8],
    alternancia: Alternancia,
) -> Result<(), ErroEscrita> {
    let mut tx = transacao_do_solicitante(pool, quem, segredo).await?;
    let (sql, evento) = match alternancia {
        Alternancia::Arquivar => (
            "SELECT app.arquivar_categoria_dado($1, $2)",
            "categoria_dado_arquivada",
        ),
        Alternancia::Desarquivar => (
            "SELECT app.desarquivar_categoria_dado($1, $2)",
            "categoria_dado_desarquivada",
        ),
    };
    sqlx::query(sql)
        .bind(empresa)
        .bind(categoria)
        .execute(&mut *tx)
        .await
        .map_err(traduzir)?;
    registrar_auditoria_com_alvo(
        &mut tx,
        Some(quem),
        evento,
        categoria_detalhe(categoria),
        AlvoAuditoria {
            tipo: "CategoriaDado",
            id: categoria,
            empresa_id: Some(empresa),
            fazenda_id: None,
            sub_area_id: None,
        },
    )
    .await?;
    tx.commit().await?;
    Ok(())
}

fn categoria_detalhe(categoria: i64) -> serde_json::Map<String, serde_json::Value> {
    let mut mapa = serde_json::Map::new();
    mapa.insert("categoria_dado_id".to_owned(), categoria.into());
    mapa
}
