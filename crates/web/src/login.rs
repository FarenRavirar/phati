use argon2::{Argon2, PasswordHash, PasswordVerifier};
use banco::{ChaveCpf, aplicar_lock_timeout_local};
use dominio::bloqueio::{bloqueio_vigente, registrar_falha};
use dominio::cpf_normalizado;
use serde_json::json;
use sqlx::{PgPool, Postgres, Transaction};
use std::sync::{Arc, LazyLock};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

const LIMITE_VERIFICACOES_SENHA: usize = 2;
const HASH_DUMMY: &str = "$argon2id$v=19$m=19456,t=2,p=1$7geYNo+Ct8ZRQsDY66gbDQ$WK7lmGH+p9Q6s+XZoWTXVoI3mJr+u9yFWabdyjypYxs";

// Argon2 é CPU-bound: roda fora do runtime async e com teto de tarefas simultâneas (docs.rs/tokio 1.54.2).
pub(crate) static SEMAFORO_VERIFICACOES: LazyLock<Arc<Semaphore>> =
    LazyLock::new(|| Arc::new(Semaphore::new(LIMITE_VERIFICACOES_SENHA)));

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResultadoLogin {
    /// `deve_trocar`: a pessoa entra com senha temporária vigente e a sessão só alcança a troca (spec 021 F3).
    Sucesso {
        pessoa_id: i64,
        deve_trocar: bool,
    },
    CredenciaisInvalidas,
    ContaBloqueada {
        segundos: i64,
    },
    CpfInvalido,
}

#[derive(Debug, thiserror::Error)]
pub enum ErroLogin {
    #[error(transparent)]
    Banco(#[from] sqlx::Error),
    #[error(transparent)]
    BancoAuditoria(#[from] banco::ErroBanco),
    #[error("ação de auditoria inválida")]
    AcaoInvalida,
    #[error("tarefa de verificação de senha falhou: {0}")]
    Tarefa(#[from] tokio::task::JoinError),
    #[error("verificação de senha falhou: {0}")]
    Verificacao(String),
}

#[derive(Debug, Clone, Copy)]
pub enum AcaoAuditoria {
    ContaBloqueada,
    LoginSucesso,
    LoginFalha,
}

impl AcaoAuditoria {
    fn nome(self) -> &'static str {
        match self {
            Self::ContaBloqueada => "conta_bloqueada",
            Self::LoginSucesso => "login_sucesso",
            Self::LoginFalha => "login_falha",
        }
    }
}

pub async fn autenticar(
    pool: &PgPool,
    chave_cpf: &ChaveCpf,
    cpf: &str,
    senha: &str,
) -> Result<ResultadoLogin, ErroLogin> {
    let Some(cpf) = cpf_normalizado(cpf) else {
        return Ok(ResultadoLogin::CpfInvalido);
    };
    let cpf_busca = chave_cpf.busca(&cpf);
    let senha = senha.to_owned();
    // O semáforo é adquirido antes da transação: esperar vaga não segura a linha FOR UPDATE.
    let permit = obter_permit(&SEMAFORO_VERIFICACOES).await?;
    let mut tx = pool.begin().await?;
    aplicar_lock_timeout_local(&mut tx).await?;
    let pessoa = sqlx::query_as::<_, (i64, String, bool, i32, Option<i64>, bool, bool)>(
        "SELECT id, senha_hash, ativo, falhas_login, EXTRACT(EPOCH FROM (bloqueado_ate - now()))::bigint, deve_trocar_senha, senha_temporaria_ate IS NOT NULL AND senha_temporaria_ate > now() FROM app.pessoa WHERE cpf_busca = $1 FOR UPDATE",
    )
    .bind(&cpf_busca)
    .fetch_optional(&mut *tx)
    .await?;
    let (id, hash, ativo, falhas, bloqueado_ate, deve_trocar, temporaria_vigente) =
        pessoa.unwrap_or((0, HASH_DUMMY.into(), false, 0, None, false, false));
    let senha_correta =
        executar_bloqueante(permit, move || verificar_senha(&hash, &senha)).await??;
    // Regra de bloqueio em `dominio::bloqueio` (espelha login.py:62); aqui só se lê a conta.
    if let Some(segundos) = bloqueio_vigente(bloqueado_ate) {
        return Ok(ResultadoLogin::ContaBloqueada { segundos });
    }
    if id == 0 || !ativo || !senha_correta {
        if id != 0 {
            registrar_falha_de_senha(&mut tx, id, falhas).await?;
        }
        tx.commit().await?;
        return Ok(ResultadoLogin::CredenciaisInvalidas);
    }
    // Senha temporária (Django `deve_trocar_senha`): vencida ou sem prazo, recusa com a resposta genérica e sem contar
    // falha. Vigente, entra só para a troca (o middleware da sessão barra o resto). Não consome a senha temporária,
    // como o web do Django (`consumir=False`); a troca é que grava a senha nova.
    if deve_trocar && !temporaria_vigente {
        tx.commit().await?;
        return Ok(ResultadoLogin::CredenciaisInvalidas);
    }
    sqlx::query("UPDATE app.pessoa SET falhas_login = 0, bloqueado_ate = NULL WHERE id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    registrar_auditoria(&mut tx, Some(id), AcaoAuditoria::LoginSucesso, None).await?;
    tx.commit().await?;
    Ok(ResultadoLogin::Sucesso {
        pessoa_id: id,
        deve_trocar,
    })
}

/// Conta uma senha errada: grava falhas e bloqueio, a `login_falha` e, ao atingir o limite, a `conta_bloqueada`, tudo
/// na transação do chamador. Login e troca de senha usam esta regra só (`dominio::bloqueio`). O chamador faz o commit
/// antes de devolver a recusa, senão o rollback desfaz a contagem.
pub(crate) async fn registrar_falha_de_senha(
    tx: &mut Transaction<'_, Postgres>,
    id: i64,
    falhas: i32,
) -> Result<(), ErroLogin> {
    let registro = registrar_falha(falhas);
    sqlx::query("UPDATE app.pessoa SET falhas_login = $1, bloqueado_ate = CASE WHEN $2 > 0 THEN now() + make_interval(secs => $2) ELSE NULL END WHERE id = $3")
        .bind(registro.falhas)
        .bind(registro.segundos_de_bloqueio)
        .bind(id)
        .execute(&mut **tx)
        .await?;
    registrar_auditoria(tx, Some(id), AcaoAuditoria::LoginFalha, None).await?;
    if registro.bloqueou() {
        registrar_auditoria(
            tx,
            Some(id),
            AcaoAuditoria::ContaBloqueada,
            Some(registro.segundos_de_bloqueio),
        )
        .await?;
    }
    Ok(())
}

pub(crate) async fn obter_permit(
    semaforo: &Arc<Semaphore>,
) -> Result<OwnedSemaphorePermit, ErroLogin> {
    semaforo.clone().acquire_owned().await.map_err(|erro| {
        ErroLogin::Verificacao(format!("semáforo de verificação indisponível: {erro}"))
    })
}

pub(crate) async fn executar_bloqueante<F, T>(
    _permit: OwnedSemaphorePermit,
    tarefa: F,
) -> Result<T, ErroLogin>
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    tokio::task::spawn_blocking(tarefa)
        .await
        .map_err(ErroLogin::Tarefa)
}

// Hash vazio (conta sem senha) ou inválido gasta o mesmo Argon2 do dummy; o login Django faz igual (login.py:57-60).
fn hash_a_verificar(hash: &str) -> &str {
    if PasswordHash::new(hash).is_ok() {
        hash
    } else {
        HASH_DUMMY
    }
}

pub(crate) fn verificar_senha(hash: &str, senha: &str) -> Result<bool, ErroLogin> {
    // Hash legado inválido não transforma uma tentativa em erro 500: recusa sem confirmar.
    let utilizavel = PasswordHash::new(hash).is_ok();
    let Ok(parseado) = PasswordHash::new(hash_a_verificar(hash)) else {
        return Ok(false);
    };
    let confere = match Argon2::default().verify_password(senha.as_bytes(), &parseado) {
        Ok(()) => true,
        Err(argon2::password_hash::Error::PasswordInvalid) => false,
        Err(erro) => return Err(ErroLogin::Verificacao(erro.to_string())),
    };
    Ok(utilizavel && confere)
}

pub async fn registrar_auditoria(
    tx: &mut Transaction<'_, Postgres>,
    pessoa: Option<i64>,
    acao: AcaoAuditoria,
    segundos: Option<i64>,
) -> Result<(), ErroLogin> {
    let mut detalhes = serde_json::Map::new();
    match acao {
        AcaoAuditoria::ContaBloqueada => {
            detalhes.insert(
                "segundos".to_owned(),
                json!(segundos.ok_or(ErroLogin::AcaoInvalida)?),
            );
        }
        AcaoAuditoria::LoginSucesso | AcaoAuditoria::LoginFalha => {
            if segundos.is_some() {
                return Err(ErroLogin::AcaoInvalida);
            }
        }
    }
    if let (AcaoAuditoria::ContaBloqueada, Some(id)) = (acao, pessoa) {
        // Django `conta_bloqueada` (login.py:38): sem ator, alvo é a própria pessoa, com a empresa de origem dela.
        let empresa_id: Option<i64> =
            sqlx::query_scalar("SELECT empresa_origem_id FROM app.pessoa WHERE id = $1")
                .bind(id)
                .fetch_one(&mut **tx)
                .await?;
        banco::registrar_auditoria_com_alvo(
            tx,
            None,
            acao.nome(),
            detalhes,
            banco::AlvoAuditoria {
                tipo: "Pessoa",
                id,
                empresa_id,
                fazenda_id: None,
                sub_area_id: None,
            },
        )
        .await?;
    } else {
        banco::registrar_auditoria(tx, pessoa, acao.nome(), detalhes).await?;
    }
    Ok(())
}

/// Só campos permitidos chegam ao log; valores de autenticação nunca são formatados.
pub fn redigir_log(campos: &[(&str, &str)]) -> String {
    campos
        .iter()
        .map(|(chave, valor)| format!("{chave}={}", crate::log_global::redigir_valor(chave, valor)))
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    #[test]
    fn log_redige_campos_sensiveis() {
        let texto = redigir_log(&[
            ("cpf", "52998224725"),
            ("senha", "segredo"),
            ("resultado", "falha"),
        ]);
        assert!(!texto.contains("52998224725") && !texto.contains("segredo"));
        assert!(texto.contains("resultado=falha"));
    }

    #[test]
    fn phc_dummy_e_valido_e_usa_o_mesmo_custo() {
        assert!(verificar_senha(HASH_DUMMY, "senha-correta").unwrap());
        assert!(HASH_DUMMY.contains("m=19456,t=2,p=1"));
        assert!(!verificar_senha(HASH_DUMMY, "senha-errada").unwrap());
    }

    #[test]
    fn hash_vazio_ou_invalido_e_trocado_pelo_dummy_antes_de_verificar() {
        // Sem hash utilizável, o Argon2 roda contra o dummy, como o Django (login.py:57-60).
        assert_eq!(hash_a_verificar(""), HASH_DUMMY);
        assert_eq!(hash_a_verificar("hash-lixo"), HASH_DUMMY);
        assert_eq!(hash_a_verificar(HASH_DUMMY), HASH_DUMMY);
    }

    #[test]
    fn hash_vazio_recusa_qualquer_senha() {
        assert!(!verificar_senha("", "senha-correta").unwrap());
        assert!(!verificar_senha("hash-lixo", "senha-correta").unwrap());
    }

    #[test]
    fn hash_com_parametros_invalidos_propaga_erro_de_verificacao() {
        let invalido = HASH_DUMMY.replace("m=19456,t=2,p=1", "m=8,t=1,p=2");
        let resultado = verificar_senha(&invalido, "senha-correta");
        assert!(
            matches!(resultado, Err(ErroLogin::Verificacao(_))),
            "resultado: {resultado:?}"
        );
    }

    #[tokio::test]
    async fn verificacao_em_tarefa_bloqueante_preserva_feliz_errada_e_dummy() {
        let semaforo = Arc::new(Semaphore::new(1));
        for (senha, esperado) in [
            ("senha-correta", true),
            ("senha-errada", false),
            ("outra", false),
        ] {
            let permit = obter_permit(&semaforo).await.unwrap();
            let hash = HASH_DUMMY.to_owned();
            let tentativa = senha.to_owned();
            let correto = executar_bloqueante(permit, move || verificar_senha(&hash, &tentativa))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(correto, esperado, "senha {senha}");
        }
    }

    #[tokio::test]
    async fn falha_da_tarefa_bloqueante_e_propagada_como_erro() {
        let semaforo = Arc::new(Semaphore::new(1));
        let permit = obter_permit(&semaforo).await.unwrap();
        let resultado: Result<(), ErroLogin> =
            executar_bloqueante(permit, || panic!("falha sintética")).await;
        assert!(matches!(resultado, Err(ErroLogin::Tarefa(_))));
    }

    #[tokio::test]
    async fn limite_de_concorrencia_das_verificacoes_e_respeitado() {
        let limite = 2;
        let semaforo = Arc::new(Semaphore::new(limite));
        let ativos = Arc::new(AtomicUsize::new(0));
        let maximo = Arc::new(AtomicUsize::new(0));
        let mut tarefas = Vec::new();
        for _ in 0..6 {
            let semaforo = semaforo.clone();
            let ativos = ativos.clone();
            let maximo = maximo.clone();
            tarefas.push(tokio::spawn(async move {
                let permit = obter_permit(&semaforo).await.unwrap();
                executar_bloqueante(permit, move || {
                    let atual = ativos.fetch_add(1, Ordering::SeqCst) + 1;
                    maximo.fetch_max(atual, Ordering::SeqCst);
                    std::thread::sleep(Duration::from_millis(100));
                    ativos.fetch_sub(1, Ordering::SeqCst);
                })
                .await
                .unwrap();
            }));
        }
        for tarefa in tarefas {
            tarefa.await.unwrap();
        }
        assert_eq!(maximo.load(Ordering::SeqCst), limite);
    }
}
