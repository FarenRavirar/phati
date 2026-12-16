use argon2::{Argon2, PasswordHash, PasswordVerifier};
use banco::LOCK_TIMEOUT_MS;
use dominio::cpf_normalizado;
use serde_json::json;
use sqlx::{PgPool, Postgres, Transaction};
use std::time::Duration;

const MAX_BLOQUEIO: i64 = 15 * 60;
const PRIMEIRO_BLOQUEIO: i64 = 30;
const HASH_DUMMY: &str = "$argon2id$v=19$m=19456,t=2,p=1$7geYNo+Ct8ZRQsDY66gbDQ$WK7lmGH+p9Q6s+XZoWTXVoI3mJr+u9yFWabdyjypYxs";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResultadoLogin {
    Sucesso { pessoa_id: i64 },
    CredenciaisInvalidas,
    ContaBloqueada { segundos: i64 },
    CpfInvalido,
}

#[derive(Debug, thiserror::Error)]
pub enum ErroLogin {
    #[error(transparent)]
    Banco(#[from] sqlx::Error),
    #[error("ação de auditoria inválida")]
    AcaoInvalida,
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
    cpf: &str,
    senha: &str,
) -> Result<ResultadoLogin, ErroLogin> {
    let Some(cpf) = cpf_normalizado(cpf) else {
        return Ok(ResultadoLogin::CpfInvalido);
    };
    let mut tx = pool.begin().await?;
    sqlx::query("SELECT set_config('lock_timeout', $1, true)")
        .bind(format!("{LOCK_TIMEOUT_MS}ms"))
        .execute(&mut *tx)
        .await?;
    let pessoa = sqlx::query_as::<_, (i64, String, bool, i32, Option<i64>)>(
        "SELECT id, senha_hash, ativo, falhas_login, EXTRACT(EPOCH FROM (bloqueado_ate - now()))::bigint FROM app.pessoa WHERE cpf = $1 FOR UPDATE",
    )
    .bind(&cpf)
    .fetch_optional(&mut *tx)
    .await?;
    let (id, hash, ativo, falhas, bloqueado_ate) =
        pessoa.unwrap_or((0, HASH_DUMMY.into(), false, 0, None));
    let senha_correta = verificar_senha(&hash, senha)?;
    if id != 0 && bloqueado_ate.is_some_and(|segundos| segundos > 0) {
        return Ok(ResultadoLogin::ContaBloqueada {
            segundos: bloqueado_ate.unwrap().max(1),
        });
    }
    if id == 0 || !ativo || !senha_correta {
        if id != 0 {
            let novas_falhas = falhas.saturating_add(1);
            sqlx::query("UPDATE app.pessoa SET falhas_login = $1, bloqueado_ate = CASE WHEN $1 >= 5 THEN now() + make_interval(secs => $2) ELSE NULL END WHERE id = $3")
                .bind(novas_falhas)
                .bind(duracao_bloqueio(novas_falhas))
                .bind(id)
                .execute(&mut *tx).await?;
            registrar_auditoria(&mut tx, Some(id), AcaoAuditoria::LoginFalha, None).await?;
            if novas_falhas >= 5 {
                registrar_auditoria(
                    &mut tx,
                    Some(id),
                    AcaoAuditoria::ContaBloqueada,
                    Some(duracao_bloqueio(novas_falhas)),
                )
                .await?;
            }
        }
        tx.commit().await?;
        return Ok(ResultadoLogin::CredenciaisInvalidas);
    }
    sqlx::query("UPDATE app.pessoa SET falhas_login = 0, bloqueado_ate = NULL WHERE id = $1")
        .bind(id)
        .execute(&mut *tx)
        .await?;
    registrar_auditoria(&mut tx, Some(id), AcaoAuditoria::LoginSucesso, None).await?;
    tx.commit().await?;
    Ok(ResultadoLogin::Sucesso { pessoa_id: id })
}

fn verificar_senha(hash: &str, senha: &str) -> Result<bool, ErroLogin> {
    let Ok(hash) = PasswordHash::new(hash) else {
        // Hash legado inválido não transforma uma tentativa em erro 500.
        return Ok(false);
    };
    Ok(Argon2::default()
        .verify_password(senha.as_bytes(), &hash)
        .is_ok())
}

fn duracao_bloqueio(falhas: i32) -> i64 {
    if falhas < 5 {
        return 0;
    }
    PRIMEIRO_BLOQUEIO
        .saturating_mul(2_i64.saturating_pow((falhas - 5) as u32))
        .min(MAX_BLOQUEIO)
}

pub async fn registrar_auditoria(
    tx: &mut Transaction<'_, Postgres>,
    pessoa: Option<i64>,
    acao: AcaoAuditoria,
    segundos: Option<i64>,
) -> Result<(), ErroLogin> {
    let detalhe = match acao {
        AcaoAuditoria::ContaBloqueada => {
            json!({"segundos": segundos.ok_or(ErroLogin::AcaoInvalida)?})
        }
        AcaoAuditoria::LoginSucesso | AcaoAuditoria::LoginFalha => {
            if segundos.is_some() {
                return Err(ErroLogin::AcaoInvalida);
            }
            json!({})
        }
    };
    sqlx::query("INSERT INTO app.evento_auditoria (pessoa_id, acao, detalhe) VALUES ($1, $2, $3)")
        .bind(pessoa)
        .bind(acao.nome())
        .bind(detalhe)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// Só campos permitidos chegam ao log; valores de autenticação nunca são formatados.
pub fn redigir_log(campos: &[(&str, &str)]) -> String {
    campos
        .iter()
        .map(|(chave, valor)| {
            let sensivel = matches!(*chave, "cpf" | "senha" | "token" | "cookie" | "chave_api");
            format!("{chave}={}", if sensivel { "[REDACTED]" } else { valor })
        })
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn duracao_bloqueio_publica(falhas: i32) -> Duration {
    Duration::from_secs(duracao_bloqueio(falhas) as u64)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bloqueio_cresce_e_tem_teto() {
        assert_eq!(duracao_bloqueio(4), 0);
        assert_eq!(duracao_bloqueio(5), 30);
        assert_eq!(duracao_bloqueio(6), 60);
        assert_eq!(duracao_bloqueio(20), 900);
    }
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
}
