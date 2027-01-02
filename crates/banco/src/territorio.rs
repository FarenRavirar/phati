//! Escrita do cadastro de território (spec 022, Fases 1 e 2): criar fazenda e sub-área, renomear empresa, fazenda e
//! sub-área. Piso: `servidor/territorio/cadastro.py` (travas, ordem, auditoria e caminho da sub-área).
//!
//! A decisão é uma só: `dominio::pode`. As flags vêm de `app.autorizado` avaliado no próprio alvo, e o arquivamento da
//! cascata vem de `app.escopo_arquivado_de`, na mesma transação (contexto assinado do `transacao_do_solicitante`).
//! Sem permissão, fora do alcance da RLS ou inexistente: `NaoEncontrado`, o mesmo erro. Escrita em escopo arquivado:
//! `Arquivado`. A RLS (0025) é a segunda barreira; a checagem de aplicação vem antes do UPDATE e do INSERT.
use crate::empresa::transacao_do_solicitante;
use crate::{AlvoAuditoria, ErroBanco, registrar_auditoria_com_alvo};
use dominio::territorio::{
    ErroTerritorio, PaiSubArea, municipio_de_territorio, nivel_da_sub_area, nome_de_territorio,
    validar_desarquivamento,
};
use dominio::{Acao, Alvo, Autorizacao, pode};
use serde_json::{Map, Value};
use sqlx::{PgPool, Postgres, Transaction};

/// Restrições de nome ativo único (0025). Violação delas é nome duplicado, sem diferenciar maiúscula.
const RESTRICOES_NOME_ATIVO: [&str; 3] = [
    "empresa_nome_ativo_unico",
    "fazenda_nome_ativo_unico",
    "sub_area_nome_ativo_unico",
];
/// SQLSTATE do Postgres: 42501 = RLS recusou; 23505 = violação de unicidade.
const CODIGO_SEM_PRIVILEGIO: &str = "42501";
const CODIGO_UNICIDADE: &str = "23505";

#[derive(Debug, thiserror::Error)]
pub enum ErroCadastro {
    /// Inexistente, alheio ou sem a ação: o mesmo erro, para não revelar o que a pessoa não alcança.
    #[error("território não encontrado")]
    NaoEncontrado,
    /// Dado de cartório ou matrícula fora da regra (campo, formato ou tamanho), recusado antes do banco.
    #[error("dado inválido: {0}")]
    DadoInvalido(&'static str),
    /// Mesmo cartório principal (CNS) já cadastrado para esta empresa (R15).
    #[error("cartório já cadastrado nesta empresa")]
    CartorioDuplicado,
    /// Número de matrícula repetido na mesma empresa (R15, D235).
    #[error("matrícula com este número já existe nesta empresa")]
    NumeroDuplicado,
    /// A matrícula já tem revisão vigente (uma por matrícula, R15).
    #[error("esta versão já é a vigente")]
    JaVigente,
    /// A empresa, a fazenda ou um ancestral está arquivado: escrita recusada (spec 022 R3).
    #[error("território arquivado: escrita recusada")]
    Arquivado,
    /// O que o arquivamento atinge mudou desde a confirmação (Django `efeitos_mudaram`, 409).
    #[error("O que o arquivamento atinge mudou desde a confirmação.")]
    EfeitosMudaram,
    #[error("já existe território ativo com este nome")]
    NomeDuplicado,
    #[error(transparent)]
    Dominio(#[from] ErroTerritorio),
    #[error(transparent)]
    Banco(#[from] ErroBanco),
}

impl From<sqlx::Error> for ErroCadastro {
    fn from(erro: sqlx::Error) -> Self {
        match erro.as_database_error() {
            Some(banco) if banco.code().as_deref() == Some(CODIGO_SEM_PRIVILEGIO) => {
                ErroCadastro::NaoEncontrado
            }
            Some(banco)
                if banco.code().as_deref() == Some(CODIGO_UNICIDADE)
                    && banco
                        .constraint()
                        .is_some_and(|nome| RESTRICOES_NOME_ATIVO.contains(&nome)) =>
            {
                ErroCadastro::NomeDuplicado
            }
            Some(banco) if banco.code().as_deref() == Some(CODIGO_UNICIDADE) => {
                match banco.constraint().map(str::to_owned).as_deref() {
                    Some("matricula_numero_unico_por_empresa") => ErroCadastro::NumeroDuplicado,
                    Some("cartorio_principal_por_cns" | "cartorio_cns_por_empresa") => {
                        ErroCadastro::CartorioDuplicado
                    }
                    _ => ErroCadastro::Banco(ErroBanco::from(erro)),
                }
            }
            _ => ErroCadastro::Banco(ErroBanco::from(erro)),
        }
    }
}

/// Alvo com o arquivamento da cascata lido do banco, e a autorização do próprio alvo. As flags são as cinco ações de
/// `app.autorizado` avaliadas no alvo (já com a expansão de sub-área feita pelo banco). O vínculo vira "do alvo":
/// `fazenda_id` do alvo e `sub_area_id` nulo, porque a regra de alcance já foi resolvida pelo banco.
pub(crate) async fn carregar_alvo(
    tx: &mut Transaction<'_, Postgres>,
    pessoa: i64,
    alvo: Alvo,
) -> Result<(Alvo, Autorizacao), ErroCadastro> {
    let (empresa_id, fazenda_id, sub_area_id) = ids_do_alvo(alvo);
    let (
        ver,
        editar,
        criar_fazenda,
        criar_sub_area,
        renomear,
        lancar_matricula,
        vigencia,
        arquivar,
        desarquivar,
        arquivado,
    ): (bool, bool, bool, bool, bool, bool, bool, bool, bool, bool) = sqlx::query_as(
        "SELECT app.autorizado($1::bigint, $2::bigint, $3::bigint, 'ver'),
                app.autorizado($1::bigint, $2::bigint, $3::bigint, 'editar'),
                app.autorizado($1::bigint, $2::bigint, $3::bigint, 'criar_fazenda'),
                app.autorizado($1::bigint, $2::bigint, $3::bigint, 'criar_sub_area'),
                app.autorizado($1::bigint, $2::bigint, $3::bigint, 'renomear'),
                app.autorizado($1::bigint, $2::bigint, $3::bigint, 'lancar_matricula'),
                app.autorizado($1::bigint, $2::bigint, $3::bigint, 'tornar_revisao_vigente'),
                app.autorizado($1::bigint, $2::bigint, $3::bigint, 'arquivar'),
                app.autorizado($1::bigint, $2::bigint, $3::bigint, 'desarquivar'),
                app.escopo_arquivado_de($1::bigint, $2::bigint, $3::bigint)",
    )
    .bind(empresa_id)
    .bind(fazenda_id)
    .bind(sub_area_id)
    .fetch_one(&mut **tx)
    .await?;
    let autorizacao = Autorizacao {
        pessoa_id: pessoa,
        empresa_id,
        fazenda_id,
        sub_area_id: None,
        pode_ver: ver,
        pode_editar: editar,
        pode_criar_fazenda: criar_fazenda,
        pode_criar_sub_area: criar_sub_area,
        pode_renomear: renomear,
        pode_lancar_matricula: lancar_matricula,
        pode_tornar_revisao_vigente: vigencia,
        pode_arquivar: arquivar,
        pode_desarquivar: desarquivar,
        revogada: false,
        inicio: true,
        fim: false,
    };
    Ok((com_arquivado(alvo, arquivado), autorizacao))
}

fn ids_do_alvo(alvo: Alvo) -> (i64, Option<i64>, Option<i64>) {
    match alvo {
        Alvo::Empresa { empresa_id, .. } => (empresa_id, None, None),
        Alvo::Fazenda {
            empresa_id,
            fazenda_id,
            ..
        } => (empresa_id, Some(fazenda_id), None),
        Alvo::SubArea {
            empresa_id,
            fazenda_id,
            sub_area_id,
            ..
        } => (empresa_id, Some(fazenda_id), Some(sub_area_id)),
    }
}

fn com_arquivado(alvo: Alvo, valor: bool) -> Alvo {
    match alvo {
        Alvo::Empresa { empresa_id, .. } => Alvo::Empresa {
            empresa_id,
            arquivado: valor,
        },
        Alvo::Fazenda {
            empresa_id,
            fazenda_id,
            ..
        } => Alvo::Fazenda {
            empresa_id,
            fazenda_id,
            arquivado: valor,
        },
        Alvo::SubArea {
            empresa_id,
            fazenda_id,
            sub_area_id,
            ..
        } => Alvo::SubArea {
            empresa_id,
            fazenda_id,
            sub_area_id,
            arquivado: valor,
        },
    }
}

/// Decisão única: `dominio::pode`. Negado só pelo arquivamento sai `Arquivado`; negado por qualquer outro motivo sai
/// `NaoEncontrado`, o mesmo erro do inexistente.
pub(crate) fn decidir(
    pessoa: i64,
    acao: Acao,
    alvo: Alvo,
    autorizacao: &Autorizacao,
) -> Result<(), ErroCadastro> {
    let autorizacoes = std::slice::from_ref(autorizacao);
    if pode(pessoa, acao, alvo, autorizacoes) {
        return Ok(());
    }
    if pode(pessoa, acao, com_arquivado(alvo, false), autorizacoes) {
        return Err(ErroCadastro::Arquivado);
    }
    Err(ErroCadastro::NaoEncontrado)
}

/// Trava a linha como o Django `_travar` (`select_for_update(no_key=True)`). Fora do alcance da RLS a linha some.
pub(crate) fn linha_travada<T>(linha: Option<T>) -> Result<T, ErroCadastro> {
    linha.ok_or(ErroCadastro::NaoEncontrado)
}

fn detalhe_renomeacao(antigo: &str, novo: &str) -> Map<String, Value> {
    let mut detalhes = Map::new();
    detalhes.insert("nome_antigo".to_owned(), Value::from(antigo));
    detalhes.insert("nome_novo".to_owned(), Value::from(novo));
    detalhes
}

/// Cria a fazenda na empresa (Django `criar_fazenda`): trava a empresa, decide `criar_fazenda`, grava e audita.
/// `currval` lê o id que o INSERT sem id acabou de usar; o papel `app` não tem INSERT em `id` (0025), e sem RETURNING.
pub async fn criar_fazenda(
    pool: &PgPool,
    solicitante: i64,
    segredo: &[u8],
    empresa_id: i64,
    nome: &str,
    municipio: &str,
) -> Result<i64, ErroCadastro> {
    let nome = nome_de_territorio(nome)?;
    let municipio = municipio_de_territorio(municipio)?;
    let mut tx = transacao_do_solicitante(pool, solicitante, segredo).await?;
    let _: (i64,) = linha_travada(
        sqlx::query_as("SELECT id FROM app.empresa WHERE id=$1 FOR NO KEY UPDATE")
            .bind(empresa_id)
            .fetch_optional(&mut *tx)
            .await?,
    )?;
    let (alvo, autorizacao) = carregar_alvo(
        &mut tx,
        solicitante,
        Alvo::Empresa {
            empresa_id,
            arquivado: false,
        },
    )
    .await?;
    decidir(solicitante, Acao::CriarFazenda, alvo, &autorizacao)?;
    sqlx::query("INSERT INTO app.fazenda (empresa_id, nome, municipio) VALUES ($1, $2, $3)")
        .bind(empresa_id)
        .bind(nome.as_str())
        .bind(municipio.as_str())
        .execute(&mut *tx)
        .await?;
    let fazenda_id: i64 = sqlx::query_scalar("SELECT currval('app.fazenda_id_seq')")
        .fetch_one(&mut *tx)
        .await?;
    registrar_auditoria_com_alvo(
        &mut tx,
        Some(solicitante),
        "fazenda_criada",
        Map::new(),
        AlvoAuditoria {
            tipo: "Fazenda",
            id: fazenda_id,
            empresa_id: Some(empresa_id),
            fazenda_id: Some(fazenda_id),
            sub_area_id: None,
        },
    )
    .await?;
    tx.commit().await?;
    Ok(fazenda_id)
}

/// Trava o pai (Django `_travar`) e lê o id, o caminho e o nível dele para o domínio. Nível fora de u8 vira 255, que
/// `nivel_valido` recusa como nível inválido.
async fn carregar_pai(
    tx: &mut Transaction<'_, Postgres>,
    id: i64,
) -> Result<(i64, String, PaiSubArea), ErroCadastro> {
    let (_, pai_fazenda, nivel, caminho) = linha_travada(
        sqlx::query_as::<_, (i64, i64, i32, String)>(
            "SELECT id, fazenda_id, nivel, caminho FROM app.sub_area WHERE id=$1 FOR NO KEY UPDATE",
        )
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?,
    )?;
    let pai = PaiSubArea {
        fazenda_id: pai_fazenda,
        nivel: u8::try_from(nivel).unwrap_or(u8::MAX),
    };
    Ok((id, caminho, pai))
}

/// Alvo da decisão e caminho da sub-área nova: raiz decide na fazenda com caminho `/`; filha decide no pai com o
/// caminho do pai seguido do id dele e `/`.
fn alvo_e_caminho_da_nova(
    empresa_id: i64,
    fazenda_id: i64,
    pai: Option<&(i64, String, PaiSubArea)>,
) -> (Alvo, String) {
    match pai {
        None => (
            Alvo::Fazenda {
                empresa_id,
                fazenda_id,
                arquivado: false,
            },
            "/".to_owned(),
        ),
        Some((id, caminho_do_pai, _)) => (
            Alvo::SubArea {
                empresa_id,
                fazenda_id,
                sub_area_id: *id,
                arquivado: false,
            },
            format!("{caminho_do_pai}{id}/"),
        ),
    }
}

/// Cria a sub-área raiz (sem `pai_id`) ou filha de `pai_id` (Django `criar_sub_area`). Trava a fazenda e o pai, decide
/// `criar_sub_area` no pai (ou na fazenda, se raiz), grava com o nível e o caminho, e audita.
/// O caminho segue o gatilho do Django (`servidor/territorio/migrations/0001_initial.py`): '/' na raiz, e
/// `caminho do pai || id do pai || '/'` na filha.
pub async fn criar_sub_area(
    pool: &PgPool,
    solicitante: i64,
    segredo: &[u8],
    fazenda_id: i64,
    pai_id: Option<i64>,
    nome: &str,
) -> Result<i64, ErroCadastro> {
    let nome = nome_de_territorio(nome)?;
    let mut tx = transacao_do_solicitante(pool, solicitante, segredo).await?;
    let (empresa_id,): (i64,) = linha_travada(
        sqlx::query_as("SELECT empresa_id FROM app.fazenda WHERE id=$1 FOR NO KEY UPDATE")
            .bind(fazenda_id)
            .fetch_optional(&mut *tx)
            .await?,
    )?;
    let pai = match pai_id {
        None => None,
        Some(id) => Some(carregar_pai(&mut tx, id).await?),
    };
    let nivel = nivel_da_sub_area(fazenda_id, pai.as_ref().map(|(_, _, p)| *p))?;
    let (alvo_inicial, caminho) = alvo_e_caminho_da_nova(empresa_id, fazenda_id, pai.as_ref());
    let (alvo, autorizacao) = carregar_alvo(&mut tx, solicitante, alvo_inicial).await?;
    decidir(solicitante, Acao::CriarSubArea, alvo, &autorizacao)?;
    sqlx::query(
        "INSERT INTO app.sub_area (empresa_id, fazenda_id, pai_id, nome, nivel, caminho)
         VALUES ($1, $2, $3, $4, $5, $6)",
    )
    .bind(empresa_id)
    .bind(fazenda_id)
    .bind(pai_id)
    .bind(nome.as_str())
    .bind(i32::from(nivel))
    .bind(caminho.as_str())
    .execute(&mut *tx)
    .await?;
    let sub_area_id: i64 = sqlx::query_scalar("SELECT currval('app.sub_area_id_seq')")
        .fetch_one(&mut *tx)
        .await?;
    registrar_auditoria_com_alvo(
        &mut tx,
        Some(solicitante),
        "sub_area_criada",
        Map::new(),
        AlvoAuditoria {
            tipo: "SubArea",
            id: sub_area_id,
            empresa_id: Some(empresa_id),
            fazenda_id: Some(fazenda_id),
            sub_area_id: Some(sub_area_id),
        },
    )
    .await?;
    tx.commit().await?;
    Ok(sub_area_id)
}

/// Renomeia a empresa (Django `renomear`). Trava, decide `renomear` no alvo, grava e audita com o nome antigo e o novo.
pub async fn renomear_empresa(
    pool: &PgPool,
    solicitante: i64,
    segredo: &[u8],
    empresa_id: i64,
    nome: &str,
) -> Result<(), ErroCadastro> {
    let nome = nome_de_territorio(nome)?;
    let mut tx = transacao_do_solicitante(pool, solicitante, segredo).await?;
    let (nome_antigo,): (String,) = linha_travada(
        sqlx::query_as("SELECT nome FROM app.empresa WHERE id=$1 FOR NO KEY UPDATE")
            .bind(empresa_id)
            .fetch_optional(&mut *tx)
            .await?,
    )?;
    let (alvo, autorizacao) = carregar_alvo(
        &mut tx,
        solicitante,
        Alvo::Empresa {
            empresa_id,
            arquivado: false,
        },
    )
    .await?;
    decidir(solicitante, Acao::Renomear, alvo, &autorizacao)?;
    let linhas = sqlx::query("UPDATE app.empresa SET nome=$2 WHERE id=$1")
        .bind(empresa_id)
        .bind(nome.as_str())
        .execute(&mut *tx)
        .await?
        .rows_affected();
    if linhas != 1 {
        return Err(ErroCadastro::NaoEncontrado);
    }
    registrar_auditoria_com_alvo(
        &mut tx,
        Some(solicitante),
        "empresa_renomeada",
        detalhe_renomeacao(&nome_antigo, &nome),
        AlvoAuditoria {
            tipo: "Empresa",
            id: empresa_id,
            empresa_id: Some(empresa_id),
            fazenda_id: None,
            sub_area_id: None,
        },
    )
    .await?;
    tx.commit().await?;
    Ok(())
}

/// Edita nome e município da fazenda (Django `editar`/`renomear` da fazenda). O município só entra no evento quando muda.
pub async fn renomear_fazenda(
    pool: &PgPool,
    solicitante: i64,
    segredo: &[u8],
    fazenda_id: i64,
    nome: &str,
    municipio: &str,
) -> Result<(), ErroCadastro> {
    let nome = nome_de_territorio(nome)?;
    let municipio = municipio_de_territorio(municipio)?;
    let mut tx = transacao_do_solicitante(pool, solicitante, segredo).await?;
    let (empresa_id, nome_antigo, municipio_antigo): (i64, String, Option<String>) = linha_travada(
        sqlx::query_as(
            "SELECT empresa_id, nome, municipio FROM app.fazenda WHERE id=$1 FOR NO KEY UPDATE",
        )
        .bind(fazenda_id)
        .fetch_optional(&mut *tx)
        .await?,
    )?;
    let (alvo, autorizacao) = carregar_alvo(
        &mut tx,
        solicitante,
        Alvo::Fazenda {
            empresa_id,
            fazenda_id,
            arquivado: false,
        },
    )
    .await?;
    decidir(solicitante, Acao::Renomear, alvo, &autorizacao)?;
    let linhas = sqlx::query("UPDATE app.fazenda SET nome=$2, municipio=$3 WHERE id=$1")
        .bind(fazenda_id)
        .bind(nome.as_str())
        .bind(municipio.as_str())
        .execute(&mut *tx)
        .await?
        .rows_affected();
    if linhas != 1 {
        return Err(ErroCadastro::NaoEncontrado);
    }
    let mut detalhes = detalhe_renomeacao(&nome_antigo, &nome);
    if municipio_antigo.as_deref() != Some(municipio.as_str()) {
        detalhes.insert("municipio_antigo".to_owned(), Value::from(municipio_antigo));
        detalhes.insert("municipio_novo".to_owned(), Value::from(municipio.as_str()));
    }
    registrar_auditoria_com_alvo(
        &mut tx,
        Some(solicitante),
        "fazenda_renomeada",
        detalhes,
        AlvoAuditoria {
            tipo: "Fazenda",
            id: fazenda_id,
            empresa_id: Some(empresa_id),
            fazenda_id: Some(fazenda_id),
            sub_area_id: None,
        },
    )
    .await?;
    tx.commit().await?;
    Ok(())
}

/// Renomeia a sub-área (Django `renomear`). Trava, decide `renomear` no alvo (com a cascata de arquivamento), grava e audita.
pub async fn renomear_sub_area(
    pool: &PgPool,
    solicitante: i64,
    segredo: &[u8],
    sub_area_id: i64,
    nome: &str,
) -> Result<(), ErroCadastro> {
    let nome = nome_de_territorio(nome)?;
    let mut tx = transacao_do_solicitante(pool, solicitante, segredo).await?;
    let (empresa_id, fazenda_id, nome_antigo): (i64, i64, String) = linha_travada(
        sqlx::query_as(
            "SELECT empresa_id, fazenda_id, nome FROM app.sub_area WHERE id=$1 FOR NO KEY UPDATE",
        )
        .bind(sub_area_id)
        .fetch_optional(&mut *tx)
        .await?,
    )?;
    let (alvo, autorizacao) = carregar_alvo(
        &mut tx,
        solicitante,
        Alvo::SubArea {
            empresa_id,
            fazenda_id,
            sub_area_id,
            arquivado: false,
        },
    )
    .await?;
    decidir(solicitante, Acao::Renomear, alvo, &autorizacao)?;
    let linhas = sqlx::query("UPDATE app.sub_area SET nome=$2 WHERE id=$1")
        .bind(sub_area_id)
        .bind(nome.as_str())
        .execute(&mut *tx)
        .await?
        .rows_affected();
    if linhas != 1 {
        return Err(ErroCadastro::NaoEncontrado);
    }
    registrar_auditoria_com_alvo(
        &mut tx,
        Some(solicitante),
        "sub_area_renomeada",
        detalhe_renomeacao(&nome_antigo, &nome),
        AlvoAuditoria {
            tipo: "SubArea",
            id: sub_area_id,
            empresa_id: Some(empresa_id),
            fazenda_id: Some(fazenda_id),
            sub_area_id: Some(sub_area_id),
        },
    )
    .await?;
    tx.commit().await?;
    Ok(())
}

/// Tipo do alvo do arquivamento (spec 022 R3): empresa, fazenda ou sub-área.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TipoAlvo {
    Empresa,
    Fazenda,
    SubArea,
}

impl TipoAlvo {
    /// Nome do alvo para a resposta da tela (Django `arquivadas.html`: Empresa/Fazenda/SubArea).
    pub fn nome(self) -> &'static str {
        match self {
            Self::Empresa => "Empresa",
            Self::Fazenda => "Fazenda",
            Self::SubArea => "SubArea",
        }
    }
}

/// Operação da tela de confirmação: arquivar ou desarquivar.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OperacaoArquivamento {
    Arquivar,
    Desarquivar,
}

/// O que o arquivamento atinge além do próprio alvo (Django `efeitos_do_arquivamento`): contagem de fazendas,
/// sub-áreas e convites pendentes que o ato arrasta.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct EfeitosArquivamento {
    pub fazendas: i64,
    pub sub_areas: i64,
    pub convites: i64,
}

/// Dados da confirmação de arquivar ou desarquivar: nome, tipo, situação e efeitos do arquivamento.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfirmacaoArquivamento {
    pub id: i64,
    pub nome: String,
    pub tipo: TipoAlvo,
    pub arquivada: bool,
    pub efeitos: EfeitosArquivamento,
}

#[derive(Debug, Clone)]
struct AlvoLocal {
    tipo: TipoAlvo,
    id: i64,
    empresa_id: i64,
    fazenda_id: Option<i64>,
    sub_area_id: Option<i64>,
    nome: String,
}

/// Lê o alvo sob a RLS de `ver`. Fora do alcance, inexistente ou sem leitura: `NaoEncontrado`.
async fn ler_alvo(
    tx: &mut Transaction<'_, Postgres>,
    tipo: TipoAlvo,
    id: i64,
) -> Result<AlvoLocal, ErroCadastro> {
    match tipo {
        TipoAlvo::Empresa => {
            let nome: Option<String> =
                sqlx::query_scalar("SELECT nome FROM app.empresa WHERE id=$1")
                    .bind(id)
                    .fetch_optional(&mut **tx)
                    .await?;
            Ok(AlvoLocal {
                tipo,
                id,
                empresa_id: id,
                fazenda_id: None,
                sub_area_id: None,
                nome: linha_travada(nome)?,
            })
        }
        TipoAlvo::Fazenda => {
            let linha: Option<(i64, String)> =
                sqlx::query_as("SELECT empresa_id, nome FROM app.fazenda WHERE id=$1")
                    .bind(id)
                    .fetch_optional(&mut **tx)
                    .await?;
            let (empresa_id, nome) = linha_travada(linha)?;
            Ok(AlvoLocal {
                tipo,
                id,
                empresa_id,
                fazenda_id: Some(id),
                sub_area_id: None,
                nome,
            })
        }
        TipoAlvo::SubArea => {
            let linha: Option<(i64, i64, String)> =
                sqlx::query_as("SELECT empresa_id, fazenda_id, nome FROM app.sub_area WHERE id=$1")
                    .bind(id)
                    .fetch_optional(&mut **tx)
                    .await?;
            let (empresa_id, fazenda_id, nome) = linha_travada(linha)?;
            Ok(AlvoLocal {
                tipo,
                id,
                empresa_id,
                fazenda_id: Some(fazenda_id),
                sub_area_id: Some(id),
                nome,
            })
        }
    }
}

fn alvo_de_dominio(alvo: &AlvoLocal, arquivado: bool) -> Alvo {
    match alvo.tipo {
        TipoAlvo::Empresa => Alvo::Empresa {
            empresa_id: alvo.empresa_id,
            arquivado,
        },
        TipoAlvo::Fazenda => Alvo::Fazenda {
            empresa_id: alvo.empresa_id,
            fazenda_id: alvo.id,
            arquivado,
        },
        TipoAlvo::SubArea => Alvo::SubArea {
            empresa_id: alvo.empresa_id,
            fazenda_id: alvo.fazenda_id.unwrap_or(alvo.id),
            sub_area_id: alvo.id,
            arquivado,
        },
    }
}

fn ids_do_alvo_local(alvo: &AlvoLocal) -> (i64, Option<i64>, Option<i64>) {
    (alvo.empresa_id, alvo.fazenda_id, alvo.sub_area_id)
}

/// Trava a árvore do alvo: sub-áreas, fazendas e empresa, cada nível em ordem de id. É a mesma ordem das funções de
/// convite (0013/0016), para arquivar e cancelar/reenviar convite não formarem ciclo; o alvo e os filhos entram na
/// mesma sequência. Sob a RLS, a política restritiva filtra as linhas: quem não tem a ação lê zero linha e sai como
/// inexistente.
async fn travar_arvore(
    tx: &mut Transaction<'_, Postgres>,
    alvo: &AlvoLocal,
) -> Result<(), ErroCadastro> {
    match alvo.tipo {
        TipoAlvo::Empresa => {
            let _: Vec<i64> = sqlx::query_scalar(
                "SELECT id FROM app.sub_area WHERE empresa_id=$1 ORDER BY id FOR NO KEY UPDATE",
            )
            .bind(alvo.empresa_id)
            .fetch_all(&mut **tx)
            .await?;
            let _: Vec<i64> = sqlx::query_scalar(
                "SELECT id FROM app.fazenda WHERE empresa_id=$1 ORDER BY id FOR NO KEY UPDATE",
            )
            .bind(alvo.empresa_id)
            .fetch_all(&mut **tx)
            .await?;
            let empresa: Option<i64> =
                sqlx::query_scalar("SELECT id FROM app.empresa WHERE id=$1 FOR NO KEY UPDATE")
                    .bind(alvo.id)
                    .fetch_optional(&mut **tx)
                    .await?;
            linha_travada(empresa)?;
        }
        TipoAlvo::Fazenda => {
            let _: Vec<i64> = sqlx::query_scalar(
                "SELECT id FROM app.sub_area
                  WHERE empresa_id=$1 AND fazenda_id=$2 ORDER BY id FOR NO KEY UPDATE",
            )
            .bind(alvo.empresa_id)
            .bind(alvo.id)
            .fetch_all(&mut **tx)
            .await?;
            let fazenda: Option<i64> =
                sqlx::query_scalar("SELECT id FROM app.fazenda WHERE id=$1 FOR NO KEY UPDATE")
                    .bind(alvo.id)
                    .fetch_optional(&mut **tx)
                    .await?;
            linha_travada(fazenda)?;
        }
        TipoAlvo::SubArea => {
            let _: Vec<i64> = sqlx::query_scalar(
                "WITH RECURSIVE ramo AS (
                     SELECT id FROM app.sub_area
                      WHERE id=$1 AND empresa_id=$2 AND fazenda_id=$3
                     UNION ALL
                     SELECT s.id FROM app.sub_area s JOIN ramo r ON s.pai_id = r.id
                      WHERE s.empresa_id=$2 AND s.fazenda_id=$3
                 )
                 SELECT id FROM ramo ORDER BY id FOR NO KEY UPDATE",
            )
            .bind(alvo.id)
            .bind(alvo.empresa_id)
            .bind(alvo.fazenda_id)
            .fetch_all(&mut **tx)
            .await?;
        }
    }
    Ok(())
}

/// Estado de uma linha de território: arquivada_em preenchido e identificador do ato (texto).
async fn estado_da_linha(
    tx: &mut Transaction<'_, Postgres>,
    sql: &'static str,
    id: i64,
) -> Result<(bool, Option<String>), ErroCadastro> {
    let linha: Option<(bool, Option<String>)> = sqlx::query_as(sql)
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?;
    linha_travada(linha)
}

/// Se algum ancestral do alvo está arquivado (empresa, fazenda e, na sub-área, o ramo acima dela).
async fn ancestral_arquivado(
    tx: &mut Transaction<'_, Postgres>,
    alvo: &AlvoLocal,
) -> Result<bool, ErroCadastro> {
    let ancestral: bool = match alvo.tipo {
        TipoAlvo::Empresa => false,
        TipoAlvo::Fazenda => sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM app.empresa WHERE id=$1 AND arquivada_em IS NOT NULL)",
        )
        .bind(alvo.empresa_id)
        .fetch_one(&mut **tx)
        .await?,
        TipoAlvo::SubArea => {
            sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM app.empresa WHERE id=$1 AND arquivada_em IS NOT NULL)
                     OR EXISTS (SELECT 1 FROM app.fazenda WHERE id=$2 AND arquivada_em IS NOT NULL)
                     OR EXISTS (
                         WITH RECURSIVE acima AS (
                             SELECT s.id, s.pai_id, s.arquivada_em
                               FROM app.sub_area s
                              WHERE s.id=$3 AND s.empresa_id=$1 AND s.fazenda_id=$2
                             UNION ALL
                             SELECT p.id, p.pai_id, p.arquivada_em
                               FROM app.sub_area p JOIN acima a ON p.id = a.pai_id
                              WHERE p.empresa_id=$1 AND p.fazenda_id=$2
                         )
                         SELECT 1 FROM acima WHERE arquivada_em IS NOT NULL AND id <> $3
                     )",
            )
            .bind(alvo.empresa_id)
            .bind(alvo.fazenda_id)
            .bind(alvo.id)
            .fetch_one(&mut **tx)
            .await?
        }
    };
    Ok(ancestral)
}

/// Estado do alvo depois das travas: arquivado nele mesmo, identificador do ato e se há ancestral arquivado.
async fn estado_arquivamento(
    tx: &mut Transaction<'_, Postgres>,
    alvo: &AlvoLocal,
) -> Result<(bool, Option<String>, bool), ErroCadastro> {
    let (sql, id): (&'static str, i64) = match alvo.tipo {
        TipoAlvo::Empresa => (
            "SELECT arquivada_em IS NOT NULL, arquivamento::text FROM app.empresa WHERE id=$1",
            alvo.id,
        ),
        TipoAlvo::Fazenda => (
            "SELECT arquivada_em IS NOT NULL, arquivamento::text FROM app.fazenda WHERE id=$1",
            alvo.id,
        ),
        TipoAlvo::SubArea => (
            "SELECT arquivada_em IS NOT NULL, arquivamento::text FROM app.sub_area WHERE id=$1",
            alvo.id,
        ),
    };
    let (propria, ato) = estado_da_linha(tx, sql, id).await?;
    let ancestral = ancestral_arquivado(tx, alvo).await?;
    Ok((propria, ato, ancestral))
}

/// Ids ativos que o arquivamento atinge, incluindo o próprio alvo quando fazenda ou sub-área (Django `_afetados`).
async fn filhos_ativos(
    tx: &mut Transaction<'_, Postgres>,
    alvo: &AlvoLocal,
) -> Result<(Vec<i64>, Vec<i64>), ErroCadastro> {
    let (fazendas, sub_areas): (Vec<i64>, Vec<i64>) = match alvo.tipo {
        TipoAlvo::Empresa => {
            let fazendas = sqlx::query_scalar(
                "SELECT id FROM app.fazenda WHERE empresa_id=$1 AND arquivada_em IS NULL ORDER BY id",
            )
            .bind(alvo.empresa_id)
            .fetch_all(&mut **tx)
            .await?;
            let sub_areas = sqlx::query_scalar(
                "SELECT id FROM app.sub_area WHERE empresa_id=$1 AND arquivada_em IS NULL ORDER BY id",
            )
            .bind(alvo.empresa_id)
            .fetch_all(&mut **tx)
            .await?;
            (fazendas, sub_areas)
        }
        TipoAlvo::Fazenda => {
            let fazendas = sqlx::query_scalar(
                "SELECT id FROM app.fazenda WHERE id=$1 AND arquivada_em IS NULL",
            )
            .bind(alvo.id)
            .fetch_all(&mut **tx)
            .await?;
            let sub_areas = sqlx::query_scalar(
                "SELECT id FROM app.sub_area
                  WHERE empresa_id=$1 AND fazenda_id=$2 AND arquivada_em IS NULL ORDER BY id",
            )
            .bind(alvo.empresa_id)
            .bind(alvo.id)
            .fetch_all(&mut **tx)
            .await?;
            (fazendas, sub_areas)
        }
        TipoAlvo::SubArea => {
            let sub_areas = sqlx::query_scalar(
                "WITH RECURSIVE ramo AS (
                     SELECT id, arquivada_em FROM app.sub_area
                      WHERE id=$1 AND empresa_id=$2 AND fazenda_id=$3
                     UNION ALL
                     SELECT s.id, s.arquivada_em FROM app.sub_area s JOIN ramo r ON s.pai_id = r.id
                      WHERE s.empresa_id=$2 AND s.fazenda_id=$3
                 )
                 SELECT id FROM ramo WHERE arquivada_em IS NULL ORDER BY id",
            )
            .bind(alvo.id)
            .bind(alvo.empresa_id)
            .bind(alvo.fazenda_id)
            .fetch_all(&mut **tx)
            .await?;
            (Vec::new(), sub_areas)
        }
    };
    Ok((fazendas, sub_areas))
}

fn efeitos_das_listas(
    alvo: &AlvoLocal,
    fazendas: &[i64],
    sub_areas: &[i64],
    convites: usize,
) -> EfeitosArquivamento {
    let fazendas = fazendas.len() as i64 - i64::from(alvo.tipo == TipoAlvo::Fazenda);
    let sub_areas = sub_areas.len() as i64 - i64::from(alvo.tipo == TipoAlvo::SubArea);
    EfeitosArquivamento {
        fazendas,
        sub_areas,
        convites: convites as i64,
    }
}

async fn convites_do_escopo(
    tx: &mut Transaction<'_, Postgres>,
    alvo: &AlvoLocal,
    cancelar: bool,
) -> Result<Vec<i64>, ErroCadastro> {
    let (empresa_id, fazenda_id, sub_area_id) = ids_do_alvo_local(alvo);
    let ids: Vec<i64> = if cancelar {
        sqlx::query_scalar(
            "SELECT app.convites_do_arquivamento($1, $2, $3, clock_timestamp(), true)",
        )
        .bind(empresa_id)
        .bind(fazenda_id)
        .bind(sub_area_id)
        .fetch_one(&mut **tx)
        .await?
    } else {
        sqlx::query_scalar(
            "SELECT app.convites_do_arquivamento($1, $2, $3, clock_timestamp(), false)",
        )
        .bind(empresa_id)
        .bind(fazenda_id)
        .bind(sub_area_id)
        .fetch_one(&mut **tx)
        .await?
    };
    Ok(ids)
}

async fn agora_e_ato(tx: &mut Transaction<'_, Postgres>) -> Result<(String, String), ErroCadastro> {
    let (agora, ato): (String, String) =
        sqlx::query_as("SELECT clock_timestamp()::text, gen_random_uuid()::text")
            .fetch_one(&mut **tx)
            .await?;
    Ok((agora, ato))
}

async fn gravar_ato_arquivamento(
    tx: &mut Transaction<'_, Postgres>,
    alvo: &AlvoLocal,
    fazendas: &[i64],
    sub_areas: &[i64],
    solicitante: i64,
    agora: &str,
    ato: &str,
) -> Result<(), ErroCadastro> {
    if !fazendas.is_empty() {
        sqlx::query(
            "UPDATE app.fazenda
                SET arquivada_em = $2::timestamptz, arquivada_por_id = $3, arquivamento = $4::uuid
              WHERE id = ANY($1)",
        )
        .bind(fazendas)
        .bind(agora)
        .bind(solicitante)
        .bind(ato)
        .execute(&mut **tx)
        .await?;
    }
    if !sub_areas.is_empty() {
        sqlx::query(
            "UPDATE app.sub_area
                SET arquivada_em = $2::timestamptz, arquivada_por_id = $3, arquivamento = $4::uuid
              WHERE id = ANY($1)",
        )
        .bind(sub_areas)
        .bind(agora)
        .bind(solicitante)
        .bind(ato)
        .execute(&mut **tx)
        .await?;
    }
    if alvo.tipo == TipoAlvo::Empresa {
        sqlx::query(
            "UPDATE app.empresa
                SET arquivada_em = $2::timestamptz, arquivada_por_id = $3, arquivamento = $4::uuid
              WHERE id = $1",
        )
        .bind(alvo.id)
        .bind(agora)
        .bind(solicitante)
        .bind(ato)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

async fn arquivar_alvo(
    tx: &mut Transaction<'_, Postgres>,
    solicitante: i64,
    alvo: &AlvoLocal,
    efeitos_esperados: Option<EfeitosArquivamento>,
) -> Result<bool, ErroCadastro> {
    let (alvo_dom, autorizacao) =
        carregar_alvo(tx, solicitante, alvo_de_dominio(alvo, false)).await?;
    decidir(solicitante, Acao::Arquivar, alvo_dom, &autorizacao)?;
    let (fazendas, sub_areas) = filhos_ativos(tx, alvo).await?;
    let convites = convites_do_escopo(tx, alvo, true).await?;
    let efeitos = efeitos_das_listas(alvo, &fazendas, &sub_areas, convites.len());
    if let Some(esperados) = efeitos_esperados
        && esperados != efeitos
    {
        return Ok(false);
    }
    let (agora, ato) = agora_e_ato(tx).await?;
    gravar_ato_arquivamento(tx, alvo, &fazendas, &sub_areas, solicitante, &agora, &ato).await?;
    let mut detalhes = Map::new();
    detalhes.insert("arquivamento".to_owned(), Value::from(ato));
    detalhes.insert("convites_invalidados".to_owned(), Value::from(convites));
    registrar_auditoria_com_alvo(
        tx,
        Some(solicitante),
        "territorio_arquivado",
        detalhes,
        AuditoriaDoAlvo::de(alvo),
    )
    .await?;
    Ok(true)
}

async fn restaurar_empresa(
    tx: &mut Transaction<'_, Postgres>,
    alvo: &AlvoLocal,
    ato: &str,
) -> Result<(), ErroCadastro> {
    for sql in [
        "UPDATE app.fazenda
            SET arquivada_em = NULL, arquivada_por_id = NULL, arquivamento = NULL
          WHERE empresa_id = $1 AND arquivamento = $2::uuid",
        "UPDATE app.sub_area
            SET arquivada_em = NULL, arquivada_por_id = NULL, arquivamento = NULL
          WHERE empresa_id = $1 AND arquivamento = $2::uuid",
        "UPDATE app.empresa
            SET arquivada_em = NULL, arquivada_por_id = NULL, arquivamento = NULL
          WHERE id = $1 AND arquivamento = $2::uuid",
    ] {
        sqlx::query(sql)
            .bind(alvo.empresa_id)
            .bind(ato)
            .execute(&mut **tx)
            .await?;
    }
    Ok(())
}

async fn restaurar_fazenda(
    tx: &mut Transaction<'_, Postgres>,
    alvo: &AlvoLocal,
    ato: &str,
) -> Result<(), ErroCadastro> {
    sqlx::query(
        "UPDATE app.sub_area
            SET arquivada_em = NULL, arquivada_por_id = NULL, arquivamento = NULL
          WHERE empresa_id = $1 AND fazenda_id = $2 AND arquivamento = $3::uuid",
    )
    .bind(alvo.empresa_id)
    .bind(alvo.id)
    .bind(ato)
    .execute(&mut **tx)
    .await?;
    sqlx::query(
        "UPDATE app.fazenda
            SET arquivada_em = NULL, arquivada_por_id = NULL, arquivamento = NULL
          WHERE id = $1 AND arquivamento = $2::uuid",
    )
    .bind(alvo.id)
    .bind(ato)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn restaurar_subarea(
    tx: &mut Transaction<'_, Postgres>,
    alvo: &AlvoLocal,
    ato: &str,
) -> Result<(), ErroCadastro> {
    sqlx::query(
        "WITH RECURSIVE ramo AS (
             SELECT id FROM app.sub_area
              WHERE id=$1 AND empresa_id=$2 AND fazenda_id=$3
             UNION ALL
             SELECT s.id FROM app.sub_area s JOIN ramo r ON s.pai_id = r.id
              WHERE s.empresa_id=$2 AND s.fazenda_id=$3
         )
         UPDATE app.sub_area s
            SET arquivada_em = NULL, arquivada_por_id = NULL, arquivamento = NULL
          WHERE s.id IN (SELECT id FROM ramo) AND s.arquivamento = $4::uuid",
    )
    .bind(alvo.id)
    .bind(alvo.empresa_id)
    .bind(alvo.fazenda_id)
    .bind(ato)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn desarquivar_alvo(
    tx: &mut Transaction<'_, Postgres>,
    solicitante: i64,
    alvo: &AlvoLocal,
) -> Result<(), ErroCadastro> {
    let (propria, ato, ancestral) = estado_arquivamento(tx, alvo).await?;
    let (alvo_dom, autorizacao) =
        carregar_alvo(tx, solicitante, alvo_de_dominio(alvo, false)).await?;
    decidir(solicitante, Acao::Desarquivar, alvo_dom, &autorizacao)?;
    validar_desarquivamento(propria, ancestral).map_err(ErroCadastro::Dominio)?;
    let ato = ato.ok_or(ErroCadastro::Dominio(ErroTerritorio::NaoArquivado))?;
    match alvo.tipo {
        TipoAlvo::Empresa => restaurar_empresa(tx, alvo, &ato).await?,
        TipoAlvo::Fazenda => restaurar_fazenda(tx, alvo, &ato).await?,
        TipoAlvo::SubArea => restaurar_subarea(tx, alvo, &ato).await?,
    }
    let mut detalhes = Map::new();
    detalhes.insert("arquivamento".to_owned(), Value::from(ato));
    registrar_auditoria_com_alvo(
        tx,
        Some(solicitante),
        "territorio_desarquivado",
        detalhes,
        AuditoriaDoAlvo::de(alvo),
    )
    .await?;
    Ok(())
}

struct AuditoriaDoAlvo;
impl AuditoriaDoAlvo {
    fn de(alvo: &AlvoLocal) -> AlvoAuditoria<'_> {
        AlvoAuditoria {
            tipo: alvo.tipo.nome(),
            id: alvo.id,
            empresa_id: Some(alvo.empresa_id),
            fazenda_id: alvo.fazenda_id,
            sub_area_id: alvo.sub_area_id,
        }
    }
}

/// Arquiva a empresa, a fazenda ou a sub-área em cascata (D082, R3): trava a árvore na ordem fixa, decide `arquivar`
/// na única `pode()`, cancela os convites pendentes do escopo na mesma transação, marca raiz e filhos ativos com o
/// mesmo `arquivamento` e audita. Se `efeitos_esperados` veio da tela e o que o ato atinge mudou, devolve
/// `EfeitosMudaram` e nada fica gravado.
pub async fn arquivar(
    pool: &PgPool,
    solicitante: i64,
    segredo: &[u8],
    tipo: TipoAlvo,
    id: i64,
    efeitos_esperados: Option<EfeitosArquivamento>,
) -> Result<(), ErroCadastro> {
    let mut tx = transacao_do_solicitante(pool, solicitante, segredo).await?;
    let alvo = ler_alvo(&mut tx, tipo, id).await?;
    travar_arvore(&mut tx, &alvo).await?;
    if !arquivar_alvo(&mut tx, solicitante, &alvo, efeitos_esperados).await? {
        tx.rollback().await?;
        return Err(ErroCadastro::EfeitosMudaram);
    }
    tx.commit().await?;
    Ok(())
}

/// Desarquiva o alvo e só os filhos com o mesmo identificador de ato (R3, D082). Recusa alvo não arquivado,
/// ancestral arquivado e nome já ocupado por irmão ativo. Convite invalidado no arquivamento não volta.
pub async fn desarquivar(
    pool: &PgPool,
    solicitante: i64,
    segredo: &[u8],
    tipo: TipoAlvo,
    id: i64,
) -> Result<(), ErroCadastro> {
    let mut tx = transacao_do_solicitante(pool, solicitante, segredo).await?;
    let alvo = ler_alvo(&mut tx, tipo, id).await?;
    travar_arvore(&mut tx, &alvo).await?;
    desarquivar_alvo(&mut tx, solicitante, &alvo).await?;
    tx.commit().await?;
    Ok(())
}

/// Dados da tela de confirmação (GET): nome, tipo, situação e efeitos que o arquivamento atinge. Arquivar exige
/// `arquivar` no alvo; desarquivar exige `desarquivar` no alvo. A recusa por estado fica no POST, como no Django.
pub async fn confirmar_arquivamento(
    pool: &PgPool,
    solicitante: i64,
    segredo: &[u8],
    tipo: TipoAlvo,
    id: i64,
    operacao: OperacaoArquivamento,
) -> Result<ConfirmacaoArquivamento, ErroCadastro> {
    let mut tx = transacao_do_solicitante(pool, solicitante, segredo).await?;
    let alvo = ler_alvo(&mut tx, tipo, id).await?;
    let (propria, _ato, _ancestral) = estado_arquivamento(&mut tx, &alvo).await?;
    let (alvo_dom, autorizacao) =
        carregar_alvo(&mut tx, solicitante, alvo_de_dominio(&alvo, false)).await?;
    let efeitos = match operacao {
        OperacaoArquivamento::Arquivar => {
            decidir(solicitante, Acao::Arquivar, alvo_dom, &autorizacao)?;
            let (fazendas, sub_areas) = filhos_ativos(&mut tx, &alvo).await?;
            let convites = convites_do_escopo(&mut tx, &alvo, false).await?;
            efeitos_das_listas(&alvo, &fazendas, &sub_areas, convites.len())
        }
        OperacaoArquivamento::Desarquivar => {
            decidir(solicitante, Acao::Desarquivar, alvo_dom, &autorizacao)?;
            EfeitosArquivamento::default()
        }
    };
    tx.commit().await?;
    Ok(ConfirmacaoArquivamento {
        id: alvo.id,
        nome: alvo.nome,
        tipo,
        arquivada: propria,
        efeitos,
    })
}
