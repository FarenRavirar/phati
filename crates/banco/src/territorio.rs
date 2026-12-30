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
        arquivado,
    ): (bool, bool, bool, bool, bool, bool, bool, bool) = sqlx::query_as(
        "SELECT app.autorizado($1::bigint, $2::bigint, $3::bigint, 'ver'),
                app.autorizado($1::bigint, $2::bigint, $3::bigint, 'editar'),
                app.autorizado($1::bigint, $2::bigint, $3::bigint, 'criar_fazenda'),
                app.autorizado($1::bigint, $2::bigint, $3::bigint, 'criar_sub_area'),
                app.autorizado($1::bigint, $2::bigint, $3::bigint, 'renomear'),
                app.autorizado($1::bigint, $2::bigint, $3::bigint, 'lancar_matricula'),
                app.autorizado($1::bigint, $2::bigint, $3::bigint, 'tornar_revisao_vigente'),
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
