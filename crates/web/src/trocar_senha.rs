//! Troca de senha pela própria pessoa (spec 021 F3; Django `identidade/senha.py:trocar_senha` e
//! `projeto/paginas_acesso.py:trocar_senha`). Serve à troca obrigatória (senha temporária, que o middleware da sessão
//! força para esta página) e à voluntária. GET entrega a casca (ou o token CSRF por JSON). POST confere a senha atual,
//! grava a nova e encerra as sessões: 204 com JSON, 303 para `/entrar?trocada=1` sem JSON. Recusa: 400 com
//! `{"erro": codigo}`, com os códigos de `redefinir.rs`, mais `senha_atual_incorreta`. O GET em JSON devolve `{"csrf_token", "temporaria"}`: `temporaria` vale quando a troca é
//! obrigatória (senha temporária).

use crate::login::{self, ErroLogin};
use crate::redefinicao::{self, ErroRedefinicao, LIMITE_BYTES_SENHA};
use crate::redefinir;
use crate::{
    EstadoWeb, LIMITE_DESTINO, SESSAO_DEVE_TROCAR, SESSAO_PESSOA, casca_do_build, destino_interna,
    pede_json, percent_encode, redirect_sem_sessao, sessao_valida,
};
use axum::{
    Form,
    extract::{OriginalUri, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Redirect, Response},
};
use axum_tower_sessions_csrf::get_or_create_token;
use dominio::bloqueio::bloqueio_vigente;
use serde::Deserialize;
use serde_json::json;
use tower_sessions::Session;

#[derive(Debug, Deserialize)]
pub struct EntradaTroca {
    #[serde(default)]
    pub senha_atual: String,
    #[serde(default)]
    pub senha_nova: String,
    #[serde(default)]
    pub repeticao: String,
    #[serde(default)]
    pub proximo: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ErroTroca {
    /// Senha atual errada, ou conta bloqueada (as duas recusas saem iguais, como no Django).
    SenhaAtualIncorreta,
    /// Senha nova recusada pela regra; o código é o do Django (`senha_curta`, `senha_longa`, `senha_comum`, `senha_contexto`).
    Senha(&'static str),
    Interno(String),
}

impl From<sqlx::Error> for ErroTroca {
    fn from(_: sqlx::Error) -> Self {
        Self::Interno("banco".to_owned())
    }
}

impl From<banco::ErroBanco> for ErroTroca {
    fn from(_: banco::ErroBanco) -> Self {
        Self::Interno("banco".to_owned())
    }
}

impl From<ErroLogin> for ErroTroca {
    fn from(erro: ErroLogin) -> Self {
        // Só o tipo: a mensagem pode citar SQL ou dado da pessoa (mesmo critério de `ErroConfirmacao`).
        Self::Interno(
            match erro {
                ErroLogin::Banco(_) => "banco",
                ErroLogin::BancoAuditoria(_) => "auditoria",
                ErroLogin::AcaoInvalida => "acao",
                ErroLogin::Tarefa(_) => "tarefa",
                ErroLogin::Verificacao(_) => "verificacao",
            }
            .to_owned(),
        )
    }
}

impl From<ErroRedefinicao> for ErroTroca {
    fn from(erro: ErroRedefinicao) -> Self {
        Self::Interno(
            match erro {
                ErroRedefinicao::Banco(_) => "banco",
                ErroRedefinicao::BancoAuditoria(_) => "auditoria",
                ErroRedefinicao::Tarefa(_) => "tarefa",
                ErroRedefinicao::Hash => "hash",
            }
            .to_owned(),
        )
    }
}

/// Resultado da conferência da senha atual, decidido na thread bloqueante (com a vaga do semáforo).
enum Decisao {
    Errada,
    Recusada(&'static str),
    Trocar(String),
}

fn decidir(
    hash: &str,
    atual: &str,
    nova: &str,
    codigo_nova: Option<&'static str>,
) -> Result<Decisao, ErroLogin> {
    if !login::verificar_senha(hash, atual)? {
        return Ok(Decisao::Errada);
    }
    // Senha nova recusada só conta depois da atual certa: a ordem é a do Django (`definir_senha` vem depois da checagem).
    if let Some(codigo) = codigo_nova {
        return Ok(Decisao::Recusada(codigo));
    }
    redefinicao::gerar_hash_senha(nova)
        .map(Decisao::Trocar)
        .map_err(|_| ErroLogin::Verificacao("hash de senha".to_owned()))
}

/// Troca a senha da pessoa da sessão. Uma transação com o contexto da própria pessoa: trava a linha, confere a senha
/// atual (com a mesma regra de bloqueio e falha do login), valida a nova e grava. Recusa de senha atual errada conta
/// falha e faz commit antes de devolver o erro, senão o rollback desfaz a contagem.
pub async fn trocar(
    estado: &EstadoWeb,
    pessoa_id: i64,
    atual: String,
    nova: String,
) -> Result<(), ErroTroca> {
    // A vaga sai antes da transação: esperar a vaga não segura a linha da pessoa (mesma ordem do login).
    let permit = login::obter_permit(&login::SEMAFORO_VERIFICACOES).await?;
    let mut tx =
        banco::transacao_com_contexto(&estado.pool, pessoa_id, "", "", "", "", &estado.segredo_rls)
            .await?;
    let linha: Option<(String, i32, Option<i64>, Option<String>)> = sqlx::query_as(
        "SELECT senha_hash, falhas_login, EXTRACT(EPOCH FROM (bloqueado_ate - now()))::bigint, nome FROM app.pessoa WHERE id = $1 FOR NO KEY UPDATE",
    )
    .bind(pessoa_id)
    .fetch_optional(&mut *tx)
    .await?;
    // Pessoa que sumiu da sessão recusa como senha atual errada: a resposta não diz nada sobre a conta.
    let Some((hash, falhas, bloqueado_ate, nome)) = linha else {
        return Err(ErroTroca::SenhaAtualIncorreta);
    };
    // Conta bloqueada não troca e não conta falha de novo: a recusa sai sem gravar nada.
    if bloqueio_vigente(bloqueado_ate).is_some() {
        return Err(ErroTroca::SenhaAtualIncorreta);
    }
    let cpf = redefinicao::cpf_da_pessoa(&mut tx, &estado.chave_cpf).await?;
    let codigo_nova =
        redefinicao::validar_senha(&nova, nome.as_deref().unwrap_or_default(), cpf.as_deref())
            .err();
    let decisao =
        login::executar_bloqueante(permit, move || decidir(&hash, &atual, &nova, codigo_nova))
            .await??;
    match decisao {
        Decisao::Errada => {
            login::registrar_falha_de_senha(&mut tx, pessoa_id, falhas).await?;
            tx.commit().await?;
            Err(ErroTroca::SenhaAtualIncorreta)
        }
        Decisao::Recusada(codigo) => Err(ErroTroca::Senha(codigo)),
        Decisao::Trocar(novo_hash) => {
            redefinicao::gravar_senha(&mut tx, pessoa_id, None, novo_hash).await?;
            tx.commit().await?;
            Ok(())
        }
    }
}

/// Pessoa da sessão válida. Sem sessão (ou vencida), `None`.
async fn pessoa_da_sessao(session: &Session) -> Option<i64> {
    if !sessao_valida(session).await {
        return None;
    }
    session.get::<i64>(SESSAO_PESSOA).await.ok().flatten()
}

pub async fn get_trocar(
    OriginalUri(uri): OriginalUri,
    State(estado): State<EstadoWeb>,
    session: Session,
    headers: HeaderMap,
) -> Response {
    if !sessao_valida(&session).await {
        return redirect_sem_sessao(&uri);
    }
    if pede_json(&headers) {
        // `temporaria`: a flag da sessão (carregada do banco a cada requisição); a tela mostra o aviso só com ela.
        let temporaria = session
            .get::<bool>(SESSAO_DEVE_TROCAR)
            .await
            .ok()
            .flatten()
            .unwrap_or(false);
        return match get_or_create_token(&session).await {
            Ok(token) => (
                StatusCode::OK,
                axum::Json(json!({ "csrf_token": token, "temporaria": temporaria })),
            )
                .into_response(),
            Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        };
    }
    casca_do_build(&estado, "/trocar-senha/index.html").await
}

pub async fn post_trocar(
    State(estado): State<EstadoWeb>,
    session: Session,
    headers: HeaderMap,
    Form(entrada): Form<EntradaTroca>,
) -> Response {
    if entrada.senha_atual.len() > LIMITE_BYTES_SENHA
        || entrada.senha_nova.len() > LIMITE_BYTES_SENHA
        || entrada.repeticao.len() > LIMITE_BYTES_SENHA
        || entrada.proximo.len() > LIMITE_DESTINO
    {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let Some(pessoa_id) = pessoa_da_sessao(&session).await else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    if entrada.senha_nova != entrada.repeticao {
        return responder_erro(StatusCode::BAD_REQUEST, "senhas_diferentes");
    }
    match trocar(&estado, pessoa_id, entrada.senha_atual, entrada.senha_nova).await {
        Ok(()) => {
            // A troca invalida a sessão (R15 da 001): a pessoa entra de novo com a senha nova (Django `logout`).
            if session.flush().await.is_err() {
                return StatusCode::SERVICE_UNAVAILABLE.into_response();
            }
            // O aviso sai depois do commit, em segundo plano, pelo mesmo caminho da redefinição.
            tokio::spawn(redefinir::avisar_troca(estado.clone(), pessoa_id));
            if pede_json(&headers) {
                return StatusCode::NO_CONTENT.into_response();
            }
            let destino = if entrada.proximo.is_empty() {
                "/entrar?trocada=1".to_owned()
            } else {
                format!(
                    "/entrar?trocada=1&proximo={}",
                    percent_encode(&destino_interna(&entrada.proximo))
                )
            };
            Redirect::to(&destino).into_response()
        }
        Err(ErroTroca::SenhaAtualIncorreta) => {
            responder_erro(StatusCode::BAD_REQUEST, "senha_atual_incorreta")
        }
        Err(ErroTroca::Senha(codigo)) => responder_erro(StatusCode::BAD_REQUEST, codigo),
        Err(ErroTroca::Interno(motivo)) => {
            tracing::error!(evento = "troca_senha", motivo = motivo.as_str());
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                axum::Json(json!({ "erro": "interno" })),
            )
                .into_response()
        }
    }
}

fn responder_erro(status: StatusCode, codigo: &str) -> Response {
    (status, axum::Json(json!({ "erro": codigo }))).into_response()
}
