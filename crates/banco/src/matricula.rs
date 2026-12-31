//! Cartório, matrícula e versão (spec 022 R15 e A14; D231, D194). Escrita por `pode()` e RLS, no molde de
//! `territorio.rs`: a decisão é `dominio::pode` (com as flags de `app.autorizado` no próprio alvo), a RLS é a segunda
//! barreira, e a auditoria entra na mesma transação com a lista fechada de `dominio::auditoria`.
//!
//! Ações: `cadastrar_cartorio` e `lancar_matricula` e `ajustar_perimetro` pedem `LancarMatricula` (Técnico); `tornar_vigente`
//! pede `TornarRevisaoVigente` (Administrador ou perfil de aprovação cartográfica). Negado sem ação, de outra empresa ou
//! sem contexto sai `NaoEncontrado`, o mesmo erro do inexistente.
//!
//! Pendente nesta fatia (T1.7b): linhagem N:N (desmembrar e remembrar), apagar cartório com transferência ao alias.
use crate::empresa::transacao_do_solicitante;
use crate::territorio::{ErroCadastro, carregar_alvo, decidir, linha_travada};
use crate::{AlvoAuditoria, registrar_auditoria_com_alvo};
use dominio::territorio::nome_de_territorio;
use dominio::{Acao, Alvo};
use serde_json::Map;
use sqlx::{PgPool, Postgres, Transaction};

/// Dados de uma versão da matrícula (perímetro, área informada, titularidade e motivo), ainda sem validação.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct DadosVersao<'a> {
    pub perimetro: &'a str,
    pub area_ha: f64,
    pub titularidade: &'a str,
    pub motivo: Option<&'a str>,
}

/// Texto aparado, sem NUL, com tamanho entre 1 e `maximo` caracteres. Fora disso: `DadoInvalido(campo)`.
fn texto(valor: &str, campo: &'static str, maximo: usize) -> Result<String, ErroCadastro> {
    let limpo = valor.trim();
    if limpo.is_empty() || limpo.contains('\0') || limpo.chars().count() > maximo {
        return Err(ErroCadastro::DadoInvalido(campo));
    }
    Ok(limpo.to_owned())
}

/// UF: exatamente duas letras maiúsculas, como a CHECK da 0026. Minúscula é recusada, não convertida.
fn uf_valida(valor: &str) -> Result<&str, ErroCadastro> {
    if valor.len() == 2 && valor.chars().all(|c| c.is_ascii_uppercase()) {
        Ok(valor)
    } else {
        Err(ErroCadastro::DadoInvalido("uf"))
    }
}

/// CNS: exatamente seis dígitos, como a CHECK da 0026.
fn cns_valido(valor: &str) -> Result<&str, ErroCadastro> {
    if valor.len() == 6 && valor.chars().all(|c| c.is_ascii_digit()) {
        Ok(valor)
    } else {
        Err(ErroCadastro::DadoInvalido("cns"))
    }
}

struct VersaoValidada {
    perimetro: String,
    area_ha: f64,
    titularidade: String,
    motivo: Option<String>,
}

fn validar_versao(dados: &DadosVersao<'_>) -> Result<VersaoValidada, ErroCadastro> {
    let perimetro = texto(dados.perimetro, "perimetro", 5000)?;
    // Área finita, não negativa e dentro de numeric(14,4): a 022 não calcula área, só guarda o valor informado.
    // O arredondamento é o do numeric(14,4), na escala 4, e vale tanto para comparar o limite (10^14 - 1 em escala
    // 10^4) quanto para o valor gravado. Sem isso, o f64 9999999999.999949 passa na conta escalada mas o Postgres o
    // converte para 9999999999.99995 e estoura o numeric(14,4) (500); com o valor já arredondado, grava 9999999999.9999.
    const ESCALA_AREA: f64 = 10_000.0;
    const LIMITE_ESCALADO: f64 = 100_000_000_000_000.0;
    let area_escalada = dados.area_ha * ESCALA_AREA;
    if !(dados.area_ha.is_finite()
        && dados.area_ha >= 0.0
        && area_escalada.is_finite()
        && area_escalada.round() < LIMITE_ESCALADO)
    {
        return Err(ErroCadastro::DadoInvalido("area"));
    }
    let area_ha = area_escalada.round() / ESCALA_AREA;
    let titularidade = texto(dados.titularidade, "titularidade", 200)?;
    let motivo = match dados.motivo {
        Some(motivo) => Some(texto(motivo, "motivo", 500)?),
        None => None,
    };
    Ok(VersaoValidada {
        perimetro,
        area_ha,
        titularidade,
        motivo,
    })
}

/// Grava a versão (histórico só de inserção, R15). O papel `app` não tem UPDATE nem DELETE nessa tabela.
async fn inserir_versao(
    tx: &mut Transaction<'_, Postgres>,
    empresa_id: i64,
    matricula_id: i64,
    autor: i64,
    dados: &VersaoValidada,
) -> Result<i64, ErroCadastro> {
    let versao_id: i64 = sqlx::query_scalar(
        "INSERT INTO app.matricula_versao
            (empresa_id, matricula_id, perimetro, area_informada_ha, titularidade, autor_id, motivo)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id",
    )
    .bind(empresa_id)
    .bind(matricula_id)
    .bind(dados.perimetro.as_str())
    .bind(dados.area_ha)
    .bind(dados.titularidade.as_str())
    .bind(autor)
    .bind(dados.motivo.as_deref())
    .fetch_one(&mut **tx)
    .await?;
    Ok(versao_id)
}

/// Cartório visível à empresa, para a escolha do campo no lançamento de matrícula (nome e CNS visíveis; id é o valor).
#[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
pub struct CartorioDaEmpresa {
    pub id: i64,
    pub nome: String,
    pub cns: String,
}

/// Cartórios da empresa visíveis a quem tem `ver` nela (RLS de `app.cartorio`). Sem acesso: `NaoEncontrado`.
pub async fn listar_cartorios(
    pool: &PgPool,
    solicitante: i64,
    segredo: &[u8],
    empresa_id: i64,
) -> Result<Vec<CartorioDaEmpresa>, ErroCadastro> {
    let mut tx = transacao_do_solicitante(pool, solicitante, segredo).await?;
    let (alvo, autorizacao) = carregar_alvo(
        &mut tx,
        solicitante,
        Alvo::Empresa {
            empresa_id,
            arquivado: false,
        },
    )
    .await?;
    decidir(solicitante, Acao::Ver, alvo, &autorizacao)?;
    let cartorios = sqlx::query_as(
        "SELECT id, nome, cns FROM app.cartorio WHERE empresa_id = $1 ORDER BY nome, id",
    )
    .bind(empresa_id)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(cartorios)
}

/// Permissão de aprovação cartográfica na matrícula: true só se a pessoa vê a fazenda da matrícula e pode
/// `tornar_revisao_vigente` nela (mesma decisão de `tornar_vigente`). Sem acesso: `NaoEncontrado`.
pub async fn pode_aprovar(
    pool: &PgPool,
    solicitante: i64,
    segredo: &[u8],
    matricula_id: i64,
) -> Result<bool, ErroCadastro> {
    let mut tx = transacao_do_solicitante(pool, solicitante, segredo).await?;
    let (empresa_id, fazenda_id): (i64, i64) = linha_travada(
        sqlx::query_as("SELECT empresa_id, fazenda_id FROM app.matricula WHERE id=$1")
            .bind(matricula_id)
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
    decidir(solicitante, Acao::Ver, alvo, &autorizacao)?;
    let pode = dominio::pode(
        solicitante,
        Acao::TornarRevisaoVigente,
        alvo,
        std::slice::from_ref(&autorizacao),
    );
    tx.commit().await?;
    Ok(pode)
}

/// Dados do cartório (nome, comarca, UF e CNS), ainda sem validação.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct DadosCartorio<'a> {
    pub nome: &'a str,
    pub comarca: &'a str,
    pub uf: &'a str,
    pub cns: &'a str,
}

/// Cadastra o cartório da empresa (R15). Se outra empresa já tem o mesmo CNS como principal, a nova entra como alias
/// desse principal (D231); se a própria empresa já tem o principal, é duplicata e sai `CartorioDuplicado`.
pub async fn cadastrar_cartorio(
    pool: &PgPool,
    solicitante: i64,
    segredo: &[u8],
    empresa_id: i64,
    dados: &DadosCartorio<'_>,
) -> Result<i64, ErroCadastro> {
    let nome = nome_de_territorio(dados.nome)?;
    let comarca = texto(dados.comarca, "comarca", 200)?;
    let uf = uf_valida(dados.uf)?;
    let cns = cns_valido(dados.cns)?;
    let mut tx = transacao_do_solicitante(pool, solicitante, segredo).await?;
    let (alvo, autorizacao) = carregar_alvo(
        &mut tx,
        solicitante,
        Alvo::Empresa {
            empresa_id,
            arquivado: false,
        },
    )
    .await?;
    decidir(solicitante, Acao::LancarMatricula, alvo, &autorizacao)?;
    // Principal do CNS no banco inteiro, pela função DEFINER que devolve só o id (D231).
    let principal: Option<i64> = sqlx::query_scalar("SELECT app.principal_do_cns($1)")
        .bind(cns)
        .fetch_one(&mut *tx)
        .await?;
    if principal.is_some() {
        let ja_nesta_empresa: Option<i64> =
            sqlx::query_scalar("SELECT id FROM app.cartorio WHERE empresa_id = $1 AND cns = $2")
                .bind(empresa_id)
                .bind(cns)
                .fetch_optional(&mut *tx)
                .await?;
        if ja_nesta_empresa.is_some() {
            return Err(ErroCadastro::CartorioDuplicado);
        }
    }
    let cartorio_id: i64 = sqlx::query_scalar(
        "INSERT INTO app.cartorio (empresa_id, nome, comarca, uf, cns, principal_id)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
    )
    .bind(empresa_id)
    .bind(nome.as_str())
    .bind(comarca.as_str())
    .bind(uf)
    .bind(cns)
    .bind(principal)
    .fetch_one(&mut *tx)
    .await?;
    registrar_auditoria_com_alvo(
        &mut tx,
        Some(solicitante),
        "cartorio_cadastrado",
        Map::new(),
        AlvoAuditoria {
            tipo: "Cartorio",
            id: cartorio_id,
            empresa_id: Some(empresa_id),
            fazenda_id: None,
            sub_area_id: None,
        },
    )
    .await?;
    tx.commit().await?;
    Ok(cartorio_id)
}

/// Lança a matrícula na fazenda, no cartório visível à empresa, com a primeira versão (R15). Devolve (matrícula, versão).
/// A unicidade do número dentro da empresa é a restrição do banco; repetição sai `NumeroDuplicado` (D235).
pub async fn lancar_matricula(
    pool: &PgPool,
    solicitante: i64,
    segredo: &[u8],
    fazenda_id: i64,
    cartorio_id: i64,
    numero: &str,
    dados: &DadosVersao<'_>,
) -> Result<(i64, i64), ErroCadastro> {
    let numero = texto(numero, "numero", 50)?;
    let dados = validar_versao(dados)?;
    let mut tx = transacao_do_solicitante(pool, solicitante, segredo).await?;
    // Sem FOR UPDATE: a RLS de UPDATE da 0025 não admite quem só lança; a chave estrangeira já trava a fazenda.
    let (empresa_id,): (i64,) = linha_travada(
        sqlx::query_as("SELECT empresa_id FROM app.fazenda WHERE id=$1")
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
    decidir(solicitante, Acao::LancarMatricula, alvo, &autorizacao)?;
    // Cartório de outra empresa sai `NaoEncontrado` antes do INSERT (filtro explícito, sem depender só da RLS).
    let _: i64 = linha_travada(
        sqlx::query_scalar("SELECT id FROM app.cartorio WHERE id = $1 AND empresa_id = $2")
            .bind(cartorio_id)
            .bind(empresa_id)
            .fetch_optional(&mut *tx)
            .await?,
    )?;
    let matricula_id: i64 = sqlx::query_scalar(
        "INSERT INTO app.matricula (empresa_id, fazenda_id, cartorio_id, numero)
         VALUES ($1, $2, $3, $4) RETURNING id",
    )
    .bind(empresa_id)
    .bind(fazenda_id)
    .bind(cartorio_id)
    .bind(numero.as_str())
    .fetch_one(&mut *tx)
    .await?;
    let versao_id = inserir_versao(&mut tx, empresa_id, matricula_id, solicitante, &dados).await?;
    registrar_auditoria_com_alvo(
        &mut tx,
        Some(solicitante),
        "matricula_lancada",
        Map::new(),
        AlvoAuditoria {
            tipo: "Matricula",
            id: matricula_id,
            empresa_id: Some(empresa_id),
            fazenda_id: Some(fazenda_id),
            sub_area_id: None,
        },
    )
    .await?;
    tx.commit().await?;
    Ok((matricula_id, versao_id))
}

/// Ajuste de perímetro: grava uma versão nova da mesma matrícula, sem alterar a anterior (R15). Pede `LancarMatricula`.
pub async fn ajustar_perimetro(
    pool: &PgPool,
    solicitante: i64,
    segredo: &[u8],
    matricula_id: i64,
    dados: &DadosVersao<'_>,
) -> Result<i64, ErroCadastro> {
    let dados = validar_versao(dados)?;
    let mut tx = transacao_do_solicitante(pool, solicitante, segredo).await?;
    let (empresa_id, fazenda_id): (i64, i64) = linha_travada(
        sqlx::query_as("SELECT empresa_id, fazenda_id FROM app.matricula WHERE id=$1")
            .bind(matricula_id)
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
    decidir(solicitante, Acao::LancarMatricula, alvo, &autorizacao)?;
    let versao_id = inserir_versao(&mut tx, empresa_id, matricula_id, solicitante, &dados).await?;
    registrar_auditoria_com_alvo(
        &mut tx,
        Some(solicitante),
        "matricula_ajustada",
        Map::new(),
        AlvoAuditoria {
            tipo: "Matricula",
            id: matricula_id,
            empresa_id: Some(empresa_id),
            fazenda_id: Some(fazenda_id),
            sub_area_id: None,
        },
    )
    .await?;
    tx.commit().await?;
    Ok(versao_id)
}

/// Serializa as vigências da matrícula (sem UPDATE no papel `app`, não dá para travar a linha) e recusa a versão que
/// já é a vigente.
async fn recusar_se_ja_vigente(
    tx: &mut Transaction<'_, Postgres>,
    matricula_id: i64,
    versao_id: i64,
) -> Result<(), ErroCadastro> {
    sqlx::query(
        "SELECT pg_advisory_xact_lock(hashtext('app.matricula_vigencia'), hashtext($1::text))",
    )
    .bind(matricula_id)
    .execute(&mut **tx)
    .await?;
    let atual: Option<i64> = sqlx::query_scalar(
        "SELECT versao_id FROM app.matricula_vigencia WHERE matricula_id = $1 ORDER BY id DESC LIMIT 1",
    )
    .bind(matricula_id)
    .fetch_optional(&mut **tx)
    .await?;
    if atual == Some(versao_id) {
        return Err(ErroCadastro::JaVigente);
    }
    Ok(())
}

/// Torna a versão vigente da matrícula (AGENTS.md §Código). Pede `TornarRevisaoVigente`: o Técnico, que só lança, sai
/// `NaoEncontrado`. Há uma única vigente (a linha mais nova); a anterior fica no histórico. Repetir a versão que já é a
/// vigente sai `JaVigente`.
pub async fn tornar_vigente(
    pool: &PgPool,
    solicitante: i64,
    segredo: &[u8],
    matricula_id: i64,
    versao_id: i64,
    justificativa: &str,
) -> Result<(), ErroCadastro> {
    let justificativa = texto(justificativa, "justificativa", 500)?;
    let mut tx = transacao_do_solicitante(pool, solicitante, segredo).await?;
    let (empresa_id, fazenda_id): (i64, i64) = linha_travada(
        sqlx::query_as("SELECT empresa_id, fazenda_id FROM app.matricula WHERE id=$1")
            .bind(matricula_id)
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
    decidir(solicitante, Acao::TornarRevisaoVigente, alvo, &autorizacao)?;
    let _: i64 = linha_travada(
        sqlx::query_scalar(
            "SELECT id FROM app.matricula_versao WHERE id = $1 AND matricula_id = $2",
        )
        .bind(versao_id)
        .bind(matricula_id)
        .fetch_optional(&mut *tx)
        .await?,
    )?;
    recusar_se_ja_vigente(&mut tx, matricula_id, versao_id).await?;
    sqlx::query(
        "INSERT INTO app.matricula_vigencia (empresa_id, matricula_id, versao_id, aprovador_id, justificativa)
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(empresa_id)
    .bind(matricula_id)
    .bind(versao_id)
    .bind(solicitante)
    .bind(justificativa.as_str())
    .execute(&mut *tx)
    .await?;
    registrar_auditoria_com_alvo(
        &mut tx,
        Some(solicitante),
        "matricula_vigente",
        Map::new(),
        AlvoAuditoria {
            tipo: "Matricula",
            id: matricula_id,
            empresa_id: Some(empresa_id),
            fazenda_id: Some(fazenda_id),
            sub_area_id: None,
        },
    )
    .await?;
    tx.commit().await?;
    Ok(())
}
