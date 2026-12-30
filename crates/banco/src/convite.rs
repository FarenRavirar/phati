//! Convite por CPF (spec 021 Fase 2, F2; Django `permissao.convite.convidar_por_cpf`). Uma transação: a função
//! `app.convidar_por_cpf` (migração 0013) confere a autoridade com o contexto assinado, trava e grava a pessoa e a
//! concessão (CPF novo) ou o convite pendente (CPF já cadastrado). A auditoria de convite e de concessão entra na mesma
//! transação, com alvo e empresa; `pessoa_criada` é gravada pela própria função. O e-mail sai depois do commit, na
//! camada web. CPF chega só como busca e cifra, nunca em claro.

use crate::empresa::transacao_do_solicitante;
use crate::empresa::{CODIGO_SEM_PRIVILEGIO, CODIGO_UNICIDADE, RESTRICAO_CPF};
use crate::{AlvoAuditoria, ErroBanco, registrar_auditoria_com_alvo};
use serde_json::{Map, Value, json};
use sqlx::{PgPool, Postgres, Transaction};

/// Escopo e cargo propostos: a mesma pergunta de autoridade (`pode_convidar`) e a mesma gravação.
#[derive(Debug, Clone, Copy)]
pub struct Escopo<'a> {
    pub cargo_id: i64,
    pub empresa_id: i64,
    pub fazenda_id: Option<i64>,
    pub sub_area_id: Option<i64>,
    /// Período já validado e normalizado para UTC pela camada web (RFC 3339); `None` é período aberto.
    pub inicio: Option<&'a str>,
    pub fim: Option<&'a str>,
    pub categorias: &'a [i64],
}

/// Pessoa a convidar. O segredo do link de criar senha chega só como SHA-256 (64 hex); o texto dele fica com a camada web,
/// para o e-mail. CPF novo grava um pedido de criação com esse hash, na mesma transação.
#[derive(Debug, Clone, Copy)]
pub struct NovoConvite<'a> {
    pub nome: &'a str,
    pub email: &'a str,
    pub cpf_busca: &'a str,
    pub cpf_cifrado: &'a [u8],
    pub hash_segredo: &'a str,
}

/// O que aconteceu, com os ids de cada caso. Sem texto de CPF nem senha. `Repetido` e `JaTem` não mandam e-mail.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Situacao {
    /// CPF novo: pessoa criada sem senha, com o link de criar senha gravado, e concessão gravada.
    Nova { pessoa: i64, concessao: i64 },
    /// CPF já cadastrado: convite pendente gravado, sem concessão. `validade` é o texto do e-mail (`DD/MM/AAAA`).
    Convite {
        pessoa: i64,
        convite: i64,
        validade: String,
    },
    /// Mesmo convite pendente já existia: nada muda.
    Repetido { pessoa: i64 },
    /// A pessoa já tem exatamente este acesso: nada a convidar.
    JaTem { pessoa: i64 },
}

impl Situacao {
    /// Nome estável para o log (sem ids nem dado pessoal).
    pub fn nome(&self) -> &'static str {
        match self {
            Self::Nova { .. } => "nova",
            Self::Convite { .. } => "convite",
            Self::Repetido { .. } => "repetido",
            Self::JaTem { .. } => "ja_tem",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResultadoConvite {
    pub situacao: Situacao,
    /// Convites pendentes que saíram ao serem substituídos (auditoria `convite_cancelado`).
    pub substituidos: Vec<i64>,
    pub destino_nome: String,
    pub destino_email: Option<String>,
    pub empresa_nome: String,
    pub cargo_nome: String,
}

impl ResultadoConvite {
    pub fn pessoa_id(&self) -> i64 {
        match self.situacao {
            Situacao::Nova { pessoa, .. }
            | Situacao::Convite { pessoa, .. }
            | Situacao::Repetido { pessoa }
            | Situacao::JaTem { pessoa } => pessoa,
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ErroConvidar {
    /// Quem convida não tem autoridade sobre o escopo, cargo ou categoria: nada foi gravado.
    #[error("sem autoridade para convidar")]
    SemAutoridade,
    #[error("categoria não aceita neste cargo")]
    CategoriaIncompativel,
    #[error("categoria arquivada ou de outra empresa")]
    CategoriaArquivada,
    /// Cota de 50 convites ou pessoas criadas por hora de quem convida.
    #[error("convites demais na última hora")]
    CotaEsgotada,
    #[error("limite de reenvios do convite")]
    ReenvioEsgotado,
    #[error("aguarde antes de reenviar")]
    ReenvioCedo,
    #[error("período inválido")]
    PeriodoInvalido,
    /// O CPF virou pessoa entre a consulta e a gravação: a transação já desfez; a camada refaz uma vez.
    #[error("CPF já cadastrado por outra gravação")]
    CpfApareceu,
    #[error(transparent)]
    Banco(#[from] ErroBanco),
}

const CODIGO_CHECAGEM: &str = "23514";

#[derive(sqlx::FromRow)]
struct Linha {
    situacao: String,
    id_pessoa: i64,
    id_convite: Option<i64>,
    id_concessao: Option<i64>,
    substituidos: Vec<i64>,
    destino_nome: Option<String>,
    destino_email: Option<String>,
    empresa_nome: Option<String>,
    cargo_nome: Option<String>,
    validade: Option<String>,
}

/// Pergunta ao banco se a pessoa pode convidar para este escopo, cargo e categorias. A função de gravação repete a
/// mesma regra sob trava; esta é a checagem antes de validar o CPF e gastar o hash (ordem do Django, `convite.py:141-147`).
pub async fn pode_convidar(
    pool: &PgPool,
    solicitante: i64,
    escopo: &Escopo<'_>,
    segredo: &[u8],
) -> Result<bool, ErroBanco> {
    let mut tx = transacao_do_solicitante(pool, solicitante, segredo).await?;
    let pode: bool =
        sqlx::query_scalar("SELECT app.pode_convidar($1, $2, $3, $4, $5::timestamptz, $6)")
            .bind(escopo.cargo_id)
            .bind(escopo.empresa_id)
            .bind(escopo.fazenda_id)
            .bind(escopo.sub_area_id)
            .bind(escopo.fim)
            .bind(escopo.categorias)
            .fetch_one(&mut *tx)
            .await?;
    tx.commit().await?;
    Ok(pode)
}

/// Pergunta ao banco se quem convida já estourou a cota por hora, antes do hash. A função de gravação confere de novo,
/// sob trava, e é ela que vale.
pub async fn cota_esgotada(
    pool: &PgPool,
    solicitante: i64,
    segredo: &[u8],
) -> Result<bool, ErroBanco> {
    let mut tx = transacao_do_solicitante(pool, solicitante, segredo).await?;
    let esgotada: bool = sqlx::query_scalar("SELECT app.cota_convites_esgotada()")
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(esgotada)
}

/// Convida pelo CPF. Grava e audita numa transação; o e-mail é responsabilidade de quem chama, depois do commit.
/// Se o CPF virou pessoa entre a consulta e a gravação, refaz uma vez: a segunda tentativa trava a pessoa primeiro
/// (`convite.py:149-156`).
pub async fn convidar_por_cpf(
    pool: &PgPool,
    solicitante: i64,
    escopo: &Escopo<'_>,
    pessoa: &NovoConvite<'_>,
    segredo: &[u8],
) -> Result<ResultadoConvite, ErroConvidar> {
    match tentar(pool, solicitante, escopo, pessoa, segredo).await {
        Err(ErroConvidar::CpfApareceu) => tentar(pool, solicitante, escopo, pessoa, segredo).await,
        outro => outro,
    }
}

async fn tentar(
    pool: &PgPool,
    solicitante: i64,
    escopo: &Escopo<'_>,
    pessoa: &NovoConvite<'_>,
    segredo: &[u8],
) -> Result<ResultadoConvite, ErroConvidar> {
    let mut tx = transacao_do_solicitante(pool, solicitante, segredo).await?;
    let linha: Linha = sqlx::query_as(
        "SELECT * FROM app.convidar_por_cpf(
            $1, $2, $3, $4, $5::timestamptz, $6::timestamptz, $7, $8, $9, $10, $11, $12)",
    )
    .bind(escopo.cargo_id)
    .bind(escopo.empresa_id)
    .bind(escopo.fazenda_id)
    .bind(escopo.sub_area_id)
    .bind(escopo.inicio)
    .bind(escopo.fim)
    .bind(escopo.categorias)
    .bind(pessoa.nome)
    .bind(pessoa.email)
    .bind(pessoa.cpf_busca)
    .bind(pessoa.cpf_cifrado)
    .bind(pessoa.hash_segredo)
    .fetch_one(&mut *tx)
    .await
    .map_err(traduzir)?;
    let resultado = de_linha(linha)?;
    auditar(&mut tx, solicitante, escopo, &resultado).await?;
    tx.commit().await.map_err(ErroBanco::from)?;
    Ok(resultado)
}

fn traduzir(erro: sqlx::Error) -> ErroConvidar {
    let restricao = erro
        .as_database_error()
        .and_then(|banco| banco.constraint().map(str::to_owned));
    let (codigo, mensagem) = match erro.as_database_error() {
        Some(banco) => (
            banco.code().map(|c| c.into_owned()),
            banco.message().to_owned(),
        ),
        None => (None, String::new()),
    };
    match (codigo.as_deref(), mensagem.as_str()) {
        (Some(CODIGO_SEM_PRIVILEGIO), _) => ErroConvidar::SemAutoridade,
        (Some(CODIGO_UNICIDADE), _) if restricao.as_deref() == Some(RESTRICAO_CPF) => {
            ErroConvidar::CpfApareceu
        }
        (Some(CODIGO_CHECAGEM), "categoria_incompativel") => ErroConvidar::CategoriaIncompativel,
        (Some(CODIGO_CHECAGEM), "categoria_arquivada") => ErroConvidar::CategoriaArquivada,
        (Some(CODIGO_CHECAGEM), "convites_demais") => ErroConvidar::CotaEsgotada,
        (Some(CODIGO_CHECAGEM), "reenvio_esgotado") => ErroConvidar::ReenvioEsgotado,
        (Some(CODIGO_CHECAGEM), "reenvio_cedo") => ErroConvidar::ReenvioCedo,
        (Some(CODIGO_CHECAGEM), "periodo_invalido") => ErroConvidar::PeriodoInvalido,
        _ => ErroConvidar::Banco(ErroBanco::from(erro)),
    }
}

// Só as combinações que a função devolve. Qualquer outra (um id faltando, ou um id que não cabe na situação) é erro
// do contrato, não resultado: sai como erro do banco, e nada é auditado nem enviado.
fn de_linha(linha: Linha) -> Result<ResultadoConvite, ErroConvidar> {
    let pessoa = linha.id_pessoa;
    let situacao = match (
        linha.situacao.as_str(),
        linha.id_concessao,
        linha.id_convite,
        linha.validade,
    ) {
        ("nova", Some(concessao), None, None) => Situacao::Nova { pessoa, concessao },
        ("convite", None, Some(convite), Some(validade)) => Situacao::Convite {
            pessoa,
            convite,
            validade,
        },
        ("repetido", None, None, None) => Situacao::Repetido { pessoa },
        ("ja_tem", None, None, None) => Situacao::JaTem { pessoa },
        _ => {
            return Err(ErroConvidar::Banco(ErroBanco::from(sqlx::Error::Protocol(
                "situação de convite fora do contrato da função".to_owned(),
            ))));
        }
    };
    Ok(ResultadoConvite {
        situacao,
        substituidos: linha.substituidos,
        destino_nome: linha.destino_nome.unwrap_or_default(),
        destino_email: linha.destino_email,
        empresa_nome: linha.empresa_nome.unwrap_or_default(),
        cargo_nome: linha.cargo_nome.unwrap_or_default(),
    })
}

/// Auditoria na mesma transação, com alvo e empresa (Django `auditar`, `convite.py:104,114`; `delegacao.py:186-190`).
/// Só ids, nunca CPF, senha, link ou e-mail: o contrato da allowlist (`dominio::auditoria`) recusa o resto.
async fn auditar(
    tx: &mut Transaction<'_, Postgres>,
    solicitante: i64,
    escopo: &Escopo<'_>,
    resultado: &ResultadoConvite,
) -> Result<(), ErroBanco> {
    let pessoa = resultado.pessoa_id();
    let mut eventos: Vec<(&str, &str, i64, Value)> = resultado
        .substituidos
        .iter()
        .map(|convite| {
            (
                "convite_cancelado",
                "Convite",
                *convite,
                json!({"pessoa_id": pessoa, "substituido": true}),
            )
        })
        .collect();
    match resultado.situacao {
        Situacao::Nova { concessao, .. } => eventos.push((
            "concessao_criada",
            "Concessao",
            concessao,
            json!({
                "pessoa_id": pessoa,
                "cargo_id": escopo.cargo_id,
                "fazenda_id": escopo.fazenda_id,
                "sub_area_id": escopo.sub_area_id,
            }),
        )),
        Situacao::Convite { convite, .. } => eventos.push((
            "convite_criado",
            "Convite",
            convite,
            json!({"pessoa_id": pessoa, "cargo_id": escopo.cargo_id}),
        )),
        Situacao::Repetido { .. } | Situacao::JaTem { .. } => {}
    }
    for (acao, tipo, id, dados) in eventos {
        let Value::Object(dados) = dados else {
            unreachable!("json! com chaves devolve objeto")
        };
        evento(tx, solicitante, acao, dados, tipo, id, escopo.empresa_id).await?;
    }
    Ok(())
}

// Uma linha de auditoria com alvo (tipo e id) e a empresa, na transação de quem convida.
async fn evento(
    tx: &mut Transaction<'_, Postgres>,
    solicitante: i64,
    acao: &str,
    dados: Map<String, Value>,
    tipo: &str,
    id: i64,
    empresa_id: i64,
) -> Result<(), ErroBanco> {
    registrar_auditoria_com_alvo(
        tx,
        Some(solicitante),
        acao,
        dados,
        AlvoAuditoria {
            tipo,
            id,
            empresa_id: Some(empresa_id),
            fazenda_id: None,
            sub_area_id: None,
        },
    )
    .await
}

/// Convite pendente de quem chama, como o Início lista (Django `convites_da_pessoa`). Datas em UTC, RFC 3339.
#[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
pub struct ConviteRecebido {
    pub id: i64,
    pub empresa_nome: String,
    pub cargo_nome: String,
    pub convidado_por_nome: String,
    pub inicio: Option<String>,
    pub fim: Option<String>,
    pub expira_em: String,
}

/// Motivo de resposta recusada. Convite de outra pessoa e convite inexistente são `NaoEncontrado`, a mesma resposta.
#[derive(Debug, thiserror::Error)]
pub enum ErroResposta {
    #[error("convite não encontrado")]
    NaoEncontrado,
    #[error("convite já respondido")]
    Encerrado,
    #[error("convite vencido")]
    Vencido,
    /// Quem convidou não pode mais conceder (inclui escopo arquivado): Django `convite_sem_autoridade`, D225.
    #[error("quem convidou não pode mais conceder")]
    SemAutoridade,
    #[error("categoria arquivada")]
    CategoriaArquivada,
    /// Cargo virou Curador depois do envio e o convite tem categoria: Django `categoria_incompativel`.
    #[error("categoria não aceita neste cargo")]
    CategoriaIncompativel,
    /// Quatro envios já feitos (Django `reenvio_esgotado`).
    #[error("limite de reenvios do convite")]
    ReenvioEsgotado,
    /// Menos de 60 s desde o último envio (Django `reenvio_cedo`).
    #[error("aguarde antes de reenviar")]
    ReenvioCedo,
    #[error(transparent)]
    Banco(#[from] ErroBanco),
}

/// Aceite: a concessão usada (criada agora ou já existente, `criada` diz qual) e o alvo da auditoria.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResultadoAceite {
    pub concessao: i64,
    pub criada: bool,
}

#[derive(sqlx::FromRow)]
struct LinhaAceite {
    concessao_id: i64,
    criada: bool,
    empresa_id: i64,
    cargo_id: i64,
    fazenda_id: Option<i64>,
    sub_area_id: Option<i64>,
    convidador_id: i64,
}

/// Convites pendentes da pessoa, na ordem do id. Só lê o que é dela (a função confere o contexto).
pub async fn listar_recebidos(
    pool: &PgPool,
    pessoa: i64,
    segredo: &[u8],
) -> Result<Vec<ConviteRecebido>, ErroBanco> {
    let mut tx = transacao_do_solicitante(pool, pessoa, segredo).await?;
    let lista = sqlx::query_as("SELECT * FROM app.convites_recebidos()")
        .fetch_all(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(lista)
}

/// Aceita o convite da pessoa. Concessão, travas e checagens são da função `app.aceitar_convite` (0014). Auditoria na
/// mesma transação: `convite_aceito` em nome de quem aceita; `concessao_criada` em nome de quem convidou (Django
/// `_gravar`, `delegacao.py:186-187`, que audita com `quem` = convidador).
pub async fn aceitar(
    pool: &PgPool,
    pessoa: i64,
    convite: i64,
    segredo: &[u8],
) -> Result<ResultadoAceite, ErroResposta> {
    let mut tx = transacao_do_solicitante(pool, pessoa, segredo).await?;
    let linha: LinhaAceite = sqlx::query_as("SELECT * FROM app.aceitar_convite($1)")
        .bind(convite)
        .fetch_one(&mut *tx)
        .await
        .map_err(traduzir_resposta)?;
    let detalhe = json!({"concessao_id": linha.concessao_id, "pessoa_id": pessoa});
    evento(
        &mut tx,
        pessoa,
        "convite_aceito",
        objeto(detalhe),
        "Convite",
        convite,
        linha.empresa_id,
    )
    .await?;
    if linha.criada {
        let detalhe = json!({
            "pessoa_id": pessoa,
            "cargo_id": linha.cargo_id,
            "fazenda_id": linha.fazenda_id,
            "sub_area_id": linha.sub_area_id,
        });
        evento(
            &mut tx,
            linha.convidador_id,
            "concessao_criada",
            objeto(detalhe),
            "Concessao",
            linha.concessao_id,
            linha.empresa_id,
        )
        .await?;
    }
    tx.commit().await.map_err(ErroBanco::from)?;
    Ok(ResultadoAceite {
        concessao: linha.concessao_id,
        criada: linha.criada,
    })
}

/// Recusa o convite da pessoa e audita `convite_recusado` na mesma transação.
pub async fn recusar(
    pool: &PgPool,
    pessoa: i64,
    convite: i64,
    segredo: &[u8],
) -> Result<(), ErroResposta> {
    let mut tx = transacao_do_solicitante(pool, pessoa, segredo).await?;
    let empresa_id: i64 = sqlx::query_scalar("SELECT empresa_id FROM app.recusar_convite($1)")
        .bind(convite)
        .fetch_one(&mut *tx)
        .await
        .map_err(traduzir_resposta)?;
    let detalhe = objeto(json!({"pessoa_id": pessoa}));
    evento(
        &mut tx,
        pessoa,
        "convite_recusado",
        detalhe,
        "Convite",
        convite,
        empresa_id,
    )
    .await?;
    tx.commit().await.map_err(ErroBanco::from)?;
    Ok(())
}

/// Convite enviado por quem chama (Django `convites_enviados`, `permissao/api.py:343-350`). Datas em UTC, RFC 3339.
/// `onde` é o lugar do convite no formato do Django (`_onde`, `pessoas_paginas.py:115`). Não traz a pessoa convidada:
/// quem convida não vê dado de quem já existe (R24).
#[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
pub struct ConviteEnviado {
    pub id: i64,
    pub cargo_nome: String,
    pub empresa_nome: String,
    pub criado_em: String,
    pub expira_em: String,
    pub vencido: bool,
    pub empresa_id: i64,
    pub onde: String,
}

/// Reenvio feito: o que a camada web precisa para mandar o e-mail de convite, depois do commit.
#[derive(Debug, Clone, PartialEq, Eq, sqlx::FromRow)]
pub struct Reenvio {
    pub empresa_id: i64,
    pub pessoa_id: i64,
    pub destino_nome: String,
    pub destino_email: Option<String>,
    pub empresa_nome: String,
    pub cargo_nome: String,
    /// Validade nova em `DD/MM/AAAA` (fuso de São Paulo), como o e-mail de convite de CPF já existente.
    pub validade: String,
}

/// Tamanho da página dos convites enviados (Django `pessoas_paginas.py:39`, `ITENS_POR_PAGINA = 25`).
pub const CONVITES_POR_PAGINA: i64 = 25;

/// Uma página de convites enviados. `pagina` já vem limitada à última (`Paginator.get_page`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PaginaConvites {
    pub itens: Vec<ConviteEnviado>,
    pub total: i64,
    pub pagina: i64,
    pub limite: i64,
}

/// Página de convites enviados por quem chama, na ordem do id. Só os convites de quem chama, sem resposta, no prazo de 30
/// dias, com fim aberto ou no futuro e só nos lugares onde ele ainda convida (a função do banco confere). Conta o total,
/// limita a página pedida à última (pedido acima dela vira a última, como o `get_page` do Django) e pagina com
/// `LIMIT`/`OFFSET`, sem trazer a lista inteira.
pub async fn listar_enviados_pagina(
    pool: &PgPool,
    quem: i64,
    pagina: i64,
    segredo: &[u8],
) -> Result<PaginaConvites, ErroBanco> {
    let mut tx = transacao_do_solicitante(pool, quem, segredo).await?;
    let total: i64 = sqlx::query_scalar("SELECT count(*) FROM app.convites_enviados_com_onde()")
        .fetch_one(&mut *tx)
        .await?;
    let ultima = ((total + CONVITES_POR_PAGINA - 1) / CONVITES_POR_PAGINA).max(1);
    let pagina = pagina.clamp(1, ultima);
    let deslocamento = (pagina - 1) * CONVITES_POR_PAGINA;
    let itens = sqlx::query_as(
        "SELECT * FROM app.convites_enviados_com_onde() ORDER BY id LIMIT $1 OFFSET $2",
    )
    .bind(CONVITES_POR_PAGINA)
    .bind(deslocamento)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(PaginaConvites {
        itens,
        total,
        pagina,
        limite: CONVITES_POR_PAGINA,
    })
}

/// Cancela o convite de quem chama e audita `convite_cancelado` na mesma transação.
pub async fn cancelar(
    pool: &PgPool,
    quem: i64,
    convite: i64,
    segredo: &[u8],
) -> Result<(), ErroResposta> {
    let mut tx = transacao_do_solicitante(pool, quem, segredo).await?;
    let (empresa_id, pessoa_id): (i64, i64) =
        sqlx::query_as("SELECT empresa_id, pessoa_id FROM app.cancelar_convite($1)")
            .bind(convite)
            .fetch_one(&mut *tx)
            .await
            .map_err(traduzir_resposta)?;
    let detalhe = objeto(json!({"pessoa_id": pessoa_id}));
    evento(
        &mut tx,
        quem,
        "convite_cancelado",
        detalhe,
        "Convite",
        convite,
        empresa_id,
    )
    .await?;
    tx.commit().await.map_err(ErroBanco::from)?;
    Ok(())
}

/// Reenvia o convite de quem chama (renova 7 dias e soma um envio) e audita `convite_criado` com `reenvio: true` na
/// mesma transação. O e-mail não sai aqui: é da camada web, depois do commit.
pub async fn reenviar(
    pool: &PgPool,
    quem: i64,
    convite: i64,
    segredo: &[u8],
) -> Result<Reenvio, ErroResposta> {
    let mut tx = transacao_do_solicitante(pool, quem, segredo).await?;
    let reenvio: Reenvio = sqlx::query_as("SELECT * FROM app.reenviar_convite($1)")
        .bind(convite)
        .fetch_one(&mut *tx)
        .await
        .map_err(traduzir_resposta)?;
    let detalhe = objeto(json!({"pessoa_id": reenvio.pessoa_id, "reenvio": true}));
    evento(
        &mut tx,
        quem,
        "convite_criado",
        detalhe,
        "Convite",
        convite,
        reenvio.empresa_id,
    )
    .await?;
    tx.commit().await.map_err(ErroBanco::from)?;
    Ok(reenvio)
}

// Código de erro das funções de resposta. Só `convite_nao_encontrado` (P0002) vira 404; um GRANT perdido (42501)
// e os demais erros do banco são `Banco`, que a camada web responde 500 com log.
fn traduzir_resposta(erro: sqlx::Error) -> ErroResposta {
    let (codigo, mensagem) = match erro.as_database_error() {
        Some(banco) => (
            banco.code().map(|c| c.into_owned()),
            banco.message().to_owned(),
        ),
        None => (None, String::new()),
    };
    match (codigo.as_deref(), mensagem.as_str()) {
        (Some("P0002"), "convite_nao_encontrado") => ErroResposta::NaoEncontrado,
        (Some(CODIGO_CHECAGEM), "convite_encerrado") => ErroResposta::Encerrado,
        (Some(CODIGO_CHECAGEM), "convite_vencido") => ErroResposta::Vencido,
        (Some(CODIGO_CHECAGEM), "convite_sem_autoridade") => ErroResposta::SemAutoridade,
        (Some(CODIGO_CHECAGEM), "categoria_arquivada") => ErroResposta::CategoriaArquivada,
        (Some(CODIGO_CHECAGEM), "categoria_incompativel") => ErroResposta::CategoriaIncompativel,
        (Some(CODIGO_CHECAGEM), "reenvio_esgotado") => ErroResposta::ReenvioEsgotado,
        (Some(CODIGO_CHECAGEM), "reenvio_cedo") => ErroResposta::ReenvioCedo,
        _ => ErroResposta::Banco(ErroBanco::from(erro)),
    }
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

    fn linha(situacao: &str) -> Linha {
        Linha {
            situacao: situacao.to_owned(),
            id_pessoa: 7,
            id_convite: None,
            id_concessao: None,
            substituidos: Vec::new(),
            destino_nome: None,
            destino_email: None,
            empresa_nome: None,
            cargo_nome: None,
            validade: None,
        }
    }

    // Situação que a função não devolve (inventada, ou combinação com id faltando ou sobrando): erro do banco, nunca
    // convite inventado nem resultado parcial.
    #[test]
    fn situacao_fora_do_contrato_vira_erro_do_banco() {
        let mut convite_sem_validade = linha("convite");
        convite_sem_validade.id_convite = Some(9);
        let mut convite_com_concessao = linha("convite");
        convite_com_concessao.id_convite = Some(9);
        convite_com_concessao.validade = Some("10/01/2027".to_owned());
        convite_com_concessao.id_concessao = Some(3);
        let mut repetido_com_convite = linha("repetido");
        repetido_com_convite.id_convite = Some(9);
        let mut ja_tem_com_validade = linha("ja_tem");
        ja_tem_com_validade.validade = Some("10/01/2027".to_owned());
        let mut inventada = linha("inventada");
        inventada.id_convite = Some(9);
        for caso in [
            linha("nova"),
            convite_sem_validade,
            convite_com_concessao,
            repetido_com_convite,
            ja_tem_com_validade,
            inventada,
        ] {
            let nome = caso.situacao.clone();
            assert!(
                matches!(de_linha(caso), Err(ErroConvidar::Banco(_))),
                "{nome} fora do contrato"
            );
        }
    }

    #[test]
    fn situacao_conhecida_mantem_os_ids_e_a_lista_de_substituidos() {
        let mut convite = linha("convite");
        convite.id_convite = Some(9);
        convite.substituidos = vec![4, 5];
        convite.destino_nome = Some("Maria".to_owned());
        convite.empresa_nome = Some("Empresa".to_owned());
        convite.cargo_nome = Some("Cargo".to_owned());
        convite.validade = Some("10/01/2027".to_owned());
        let resultado = de_linha(convite).expect("situação conhecida");
        assert_eq!(
            resultado.situacao,
            Situacao::Convite {
                pessoa: 7,
                convite: 9,
                validade: "10/01/2027".to_owned(),
            }
        );
        assert_eq!(resultado.pessoa_id(), 7);
        assert_eq!(resultado.substituidos, vec![4, 5]);
        assert_eq!(
            resultado.destino_email, None,
            "e-mail ausente fica ausente, não vira texto vazio"
        );
    }
}
