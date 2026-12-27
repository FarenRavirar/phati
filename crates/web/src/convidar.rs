//! Convidar pelo CPF (spec 021 Fase 2, F2; Django `permissao.convite.convidar_por_cpf`, `convite.py:118-184`, e a rota
//! `api.py:116-130` e `240-252`). Rota `POST convites`. Ordem: sessão, formato do corpo, categorias e período (400 antes
//! de qualquer consulta), autoridade (negado responde 404 sem corpo, igual à rota inexistente), valores (nome, e-mail e
//! CPF), hash (custo igual nos dois casos, R6), gravação, e-mail depois do commit, resposta.
//! Resposta 201 nos dois casos: CPF novo traz id e concessão, sem senha nem segredo; quem recebe o acesso cria a senha pelo
//! link que vai por e-mail (24 h, uso único, só o hash no banco). CPF que já existe, repetido e já-tem trazem só `pendente`,
//! sem dado da pessoa (R24). Piso de 500 ms (`CONVITE_PISO_DE_TEMPO_MS`). Nada de CPF, e-mail ou link em log nem em auditoria.

use crate::catalogo::sessao_pessoa;
use crate::criar_empresa::{erro, hash_com_limite, senha_temporaria};
use crate::{EstadoWeb, envio, redefinicao};
use axum::{
    Json,
    body::Bytes,
    extract::{OriginalUri, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use banco::convite::{ErroConvidar, Escopo, NovoConvite, ResultadoConvite, Situacao};
use serde::Deserialize;
use serde_json::json;
use std::time::{Duration, Instant};
use time::{OffsetDateTime, UtcOffset, format_description::well_known::Rfc3339};
use tower_sessions::Session;

const PISO_DE_TEMPO: Duration = Duration::from_millis(500);
const LIMITE_NOME: usize = 200;
/// Teto de bytes do CPF digitado (o formato completo tem 14 com máscara); acima disso nem chega à checagem.
const LIMITE_CPF: usize = 32;
/// Teto de categorias do pedido, como no Django (`api.py:42`, `max_length=100`).
const LIMITE_CATEGORIAS: usize = 100;
/// Faixa de anos do período, em UTC: a de `datetime` do Python (o Django) e a que o PostgreSQL aceita sem surpresa.
/// Fora dela o banco recusava com erro de faixa (500); aqui vira 400.
const ANO_MINIMO: i32 = 1;
const ANO_MAXIMO: i32 = 9999;
const PERIODO_INVALIDO: &str = "periodo_invalido";

// Sem `Debug`: a entrada leva CPF e não pode aparecer em log nem em erro de depuração.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EntradaConvite {
    nome: String,
    email: String,
    cpf: String,
    cargo_id: i64,
    empresa_id: i64,
    #[serde(default)]
    fazenda_id: Option<i64>,
    #[serde(default)]
    sub_area_id: Option<i64>,
    #[serde(default)]
    inicio: Option<String>,
    #[serde(default)]
    fim: Option<String>,
    #[serde(default)]
    categorias: Vec<i64>,
}

pub async fn convidar(
    State(estado): State<EstadoWeb>,
    OriginalUri(uri): OriginalUri,
    session: Session,
    corpo: Bytes,
) -> Response {
    let solicitante = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    let inicio = Instant::now();
    let resposta = convidar_depois_da_sessao(&estado, solicitante, &corpo).await;
    tokio::time::sleep_until(tokio::time::Instant::from_std(inicio + PISO_DE_TEMPO)).await;
    resposta
}

async fn convidar_depois_da_sessao(estado: &EstadoWeb, solicitante: i64, corpo: &[u8]) -> Response {
    let entrada: EntradaConvite = match serde_json::from_slice(corpo) {
        Ok(entrada) => entrada,
        Err(_) => return erro(StatusCode::BAD_REQUEST, "entrada_invalida"),
    };
    if entrada.categorias.len() > LIMITE_CATEGORIAS {
        return erro(StatusCode::BAD_REQUEST, "entrada_invalida");
    }
    let (inicio, fim) = match periodos(entrada.inicio.as_deref(), entrada.fim.as_deref()) {
        Ok(periodo) => periodo,
        Err(codigo) => return erro(StatusCode::BAD_REQUEST, codigo),
    };
    let escopo = Escopo {
        cargo_id: entrada.cargo_id,
        empresa_id: entrada.empresa_id,
        fazenda_id: entrada.fazenda_id,
        sub_area_id: entrada.sub_area_id,
        inicio: inicio.as_deref(),
        fim: fim.as_deref(),
        categorias: &entrada.categorias,
    };
    // Autoridade antes de qualquer valor: negado e rota inexistente têm a mesma resposta.
    match banco::convite::pode_convidar(&estado.pool, solicitante, &escopo, &estado.segredo_rls)
        .await
    {
        Ok(true) => {}
        Ok(false) => return StatusCode::NOT_FOUND.into_response(),
        Err(_) => {
            tracing::error!(evento = "convidar", motivo = "banco", quem = solicitante);
            return erro(StatusCode::INTERNAL_SERVER_ERROR, "interno");
        }
    }
    let (nome, cpf) = match valores(&entrada) {
        Ok(valores) => valores,
        Err(codigo) => return erro(StatusCode::BAD_REQUEST, codigo),
    };
    // Cota antes do hash: quem estourou não gasta vaga do semáforo do Argon2. A gravação confere de novo, sob trava.
    match banco::convite::cota_esgotada(&estado.pool, solicitante, &estado.segredo_rls).await {
        Ok(false) => {}
        Ok(true) => return resposta_de_erro(solicitante, ErroConvidar::CotaEsgotada),
        Err(erro_banco) => {
            return resposta_de_erro(solicitante, ErroConvidar::Banco(erro_banco));
        }
    }
    gravar(estado, solicitante, &escopo, &entrada.email, &nome, &cpf).await
}

/// Nome, e-mail e CPF depois da autoridade: a mesma regra de entrada da criação de empresa.
fn valores(entrada: &EntradaConvite) -> Result<(String, String), &'static str> {
    let nome = dominio::nome_valido(&entrada.nome, LIMITE_NOME).ok_or("nome_invalido")?;
    if !envio::endereco_valido(&entrada.email) {
        return Err("email_invalido");
    }
    if entrada.cpf.len() > LIMITE_CPF {
        return Err("cpf_invalido");
    }
    let cpf = dominio::cpf_normalizado(&entrada.cpf).ok_or("cpf_invalido")?;
    Ok((nome, cpf))
}

// Hash, cifra do CPF, gravação e, depois do commit, o e-mail com o link de criar senha (CPF novo) ou o convite.
async fn gravar(
    estado: &EstadoWeb,
    solicitante: i64,
    escopo: &Escopo<'_>,
    email: &str,
    nome: &str,
    cpf: &str,
) -> Response {
    // O hash roda nos dois casos (CPF novo e existente), então o custo não revela se a pessoa já existe (R6). O valor
    // não é guardado: a senha de quem entra nasce pelo link.
    if hash_com_limite(senha_temporaria()).await.is_none() {
        return erro(StatusCode::INTERNAL_SERVER_ERROR, "interno");
    }
    let segredo = redefinicao::gerar_segredo();
    let hash_segredo = redefinicao::hash_do_segredo(&segredo);
    let busca = estado.chave_cpf.busca(cpf);
    let Ok(cifrado) = estado.chave_cpf.cifrar(cpf) else {
        return erro(StatusCode::INTERNAL_SERVER_ERROR, "interno");
    };
    let pessoa = NovoConvite {
        nome,
        email,
        cpf_busca: &busca,
        cpf_cifrado: &cifrado,
        hash_segredo: &hash_segredo,
    };
    let resultado = match banco::convite::convidar_por_cpf(
        &estado.pool,
        solicitante,
        escopo,
        &pessoa,
        &estado.segredo_rls,
    )
    .await
    {
        Ok(resultado) => resultado,
        Err(erro_convite) => return resposta_de_erro(solicitante, erro_convite),
    };
    tracing::info!(
        evento = "convidar",
        situacao = resultado.situacao.nome(),
        pessoa = resultado.pessoa_id()
    );
    enviar_depois_do_commit(estado, &segredo, &resultado);
    resposta(&resultado)
}

/// Período informado (RFC 3339, com fuso). Vai ao banco em UTC, na faixa de anos `ANO_MINIMO..=ANO_MAXIMO`. Fim tem de
/// ser depois do início, e o início nunca fica antes de agora: `GREATEST(inicio, now())` no banco, a mesma regra aqui
/// (sem início, o começo é agora; Django `api.py:46-51`). Sem período, o acesso é aberto.
fn periodos(
    inicio: Option<&str>,
    fim: Option<&str>,
) -> Result<(Option<String>, Option<String>), &'static str> {
    let de = ler_periodo(inicio)?;
    let ate = ler_periodo(fim)?;
    let agora = OffsetDateTime::now_utc();
    if let Some(ate) = ate
        && ate <= de.map_or(agora, |de| de.max(agora))
    {
        return Err(PERIODO_INVALIDO);
    }
    Ok((
        de.map(formatar).transpose()?,
        ate.map(formatar).transpose()?,
    ))
}

fn ler_periodo(texto: Option<&str>) -> Result<Option<OffsetDateTime>, &'static str> {
    let Some(texto) = texto else {
        return Ok(None);
    };
    let em_utc = OffsetDateTime::parse(texto, &Rfc3339)
        .map_err(|_| PERIODO_INVALIDO)?
        .to_offset(UtcOffset::UTC);
    if (ANO_MINIMO..=ANO_MAXIMO).contains(&em_utc.year()) {
        Ok(Some(em_utc))
    } else {
        Err(PERIODO_INVALIDO)
    }
}

fn formatar(data: OffsetDateTime) -> Result<String, &'static str> {
    data.format(&Rfc3339).map_err(|_| PERIODO_INVALIDO)
}

// CPF novo devolve id e concessão, sem senha nem segredo (o link vai por e-mail); os demais só dizem que ficou pendente.
fn resposta(resultado: &ResultadoConvite) -> Response {
    let corpo = match resultado.situacao {
        Situacao::Nova { pessoa, concessao } => json!({
            "pendente": false,
            "id": pessoa,
            "concessao_id": concessao,
        }),
        Situacao::Convite { .. } | Situacao::Repetido { .. } | Situacao::JaTem { .. } => {
            json!({ "pendente": true })
        }
    };
    (StatusCode::CREATED, Json(corpo)).into_response()
}

fn resposta_de_erro(solicitante: i64, erro_convite: ErroConvidar) -> Response {
    match erro_convite {
        // Corrida com a troca de permissão entre a consulta e a gravação: a função recusa e nada fica gravado.
        ErroConvidar::SemAutoridade => StatusCode::NOT_FOUND.into_response(),
        ErroConvidar::CategoriaIncompativel => {
            erro(StatusCode::BAD_REQUEST, "categoria_incompativel")
        }
        ErroConvidar::CategoriaArquivada => erro(StatusCode::BAD_REQUEST, "categoria_arquivada"),
        ErroConvidar::CotaEsgotada => erro(StatusCode::BAD_REQUEST, "convites_demais"),
        ErroConvidar::ReenvioEsgotado => erro(StatusCode::BAD_REQUEST, "reenvio_esgotado"),
        ErroConvidar::ReenvioCedo => erro(StatusCode::BAD_REQUEST, "reenvio_cedo"),
        ErroConvidar::PeriodoInvalido => erro(StatusCode::BAD_REQUEST, PERIODO_INVALIDO),
        ErroConvidar::Banco(_) | ErroConvidar::CpfApareceu => {
            // Só o tipo: o erro do banco pode citar SQL ou dado.
            tracing::error!(evento = "convidar", motivo = "banco", quem = solicitante);
            erro(StatusCode::INTERNAL_SERVER_ERROR, "interno")
        }
    }
}

/// E-mail depois do commit e fora da resposta. Link de criar senha para CPF novo; convite para CPF existente. Repetido e
/// já-tem não mandam nada. O envio em si (e o que vai para o log) é de `envio::enviar_depois_do_commit`.
fn enviar_depois_do_commit(estado: &EstadoWeb, segredo: &str, resultado: &ResultadoConvite) {
    let url_base = estado.origem_publica.trim_end_matches('/');
    let (modelo, mensagem) = match &resultado.situacao {
        Situacao::Nova { .. } => (
            "criacao",
            envio::mensagem_criacao_de_senha(
                &resultado.destino_nome,
                &redefinicao::link(&estado.origem_publica, segredo),
            ),
        ),
        Situacao::Convite { validade, .. } => (
            "convite",
            envio::mensagem_convite(
                &resultado.destino_nome,
                &resultado.empresa_nome,
                &resultado.cargo_nome,
                url_base,
                validade,
            ),
        ),
        Situacao::Repetido { .. } | Situacao::JaTem { .. } => return,
    };
    envio::enviar_depois_do_commit(
        estado.envio.as_ref(),
        resultado.destino_email.as_deref(),
        modelo,
        mensagem,
        resultado.pessoa_id(),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn periodo_aberto_e_aceito_sem_datas() {
        assert_eq!(periodos(None, None), Ok((None, None)));
    }

    #[test]
    fn fim_depois_do_inicio_passa_e_igual_ou_antes_recusa() {
        let (de, ate) = ("2999-01-01T00:00:00Z", "2999-01-02T00:00:00Z");
        assert_eq!(
            periodos(Some(de), Some(ate)),
            Ok((Some(de.to_owned()), Some(ate.to_owned())))
        );
        assert_eq!(periodos(Some(de), Some(de)), Err(PERIODO_INVALIDO));
        assert_eq!(periodos(Some(ate), Some(de)), Err(PERIODO_INVALIDO));
    }

    // Sem início o começo é agora: um fim já passado é recusado mesmo sem início (defeito: entrava e virava 500).
    #[test]
    fn fim_passado_sem_inicio_e_recusado_e_fim_futuro_sem_inicio_passa() {
        assert_eq!(
            periodos(None, Some("2020-01-01T00:00:00Z")),
            Err(PERIODO_INVALIDO)
        );
        assert_eq!(
            periodos(None, Some("2999-01-01T00:00:00Z")),
            Ok((None, Some("2999-01-01T00:00:00Z".to_owned())))
        );
    }

    // Período inteiro no passado: o início não fica antes de agora, então um fim já passado é recusado (defeito: passava
    // e gravava convite sem limite de envio e concessão vencida).
    #[test]
    fn periodo_inteiro_no_passado_e_recusado() {
        assert_eq!(
            periodos(Some("2019-01-01T00:00:00Z"), Some("2020-01-01T00:00:00Z")),
            Err(PERIODO_INVALIDO)
        );
    }

    #[test]
    fn data_sem_fuso_ou_malformada_recusa() {
        assert_eq!(periodos(Some("2027-01-01"), None), Err(PERIODO_INVALIDO));
        assert_eq!(periodos(None, Some("amanha")), Err(PERIODO_INVALIDO));
    }

    // O PostgreSQL recusa deslocamento acima de ±15:59 (medido: `+20:00` dá "time zone displacement out of range").
    // A camada web converte para UTC antes de gravar, então o mesmo instante passa.
    #[test]
    fn deslocamento_fora_do_que_o_banco_aceita_vai_normalizado_para_utc() {
        assert_eq!(
            periodos(Some("2999-01-01T00:00:00+20:00"), None),
            Ok((Some("2998-12-31T04:00:00Z".to_owned()), None))
        );
    }

    // O PostgreSQL recusa o ano 0000 (medido: "date/time field value out of range"). Fora da faixa vira 400.
    #[test]
    fn ano_fora_da_faixa_em_utc_e_recusado() {
        assert_eq!(
            periodos(Some("0000-01-01T00:00:00Z"), None),
            Err(PERIODO_INVALIDO)
        );
        // 0001-01-01 à meia-noite em +01:00 é 0000-12-31 em UTC: fora da faixa depois da conversão.
        assert_eq!(
            periodos(Some("0001-01-01T00:00:00+01:00"), None),
            Err(PERIODO_INVALIDO)
        );
        assert_eq!(
            periodos(Some("9999-12-31T23:59:59Z"), None),
            Ok((Some("9999-12-31T23:59:59Z".to_owned()), None))
        );
    }
}
