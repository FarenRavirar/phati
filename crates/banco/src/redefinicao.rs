//! Autoridade de redefinir a senha de outra pessoa (spec 021 T3.2). A decisão fica no banco
//! (`app.pode_redefinir_senha`, 0018): aqui só se abre a transação com o contexto de quem pede.

use crate::{ErroBanco, transacao_com_contexto};
use sqlx::PgPool;

/// `true` se `solicitante` pode iniciar a redefinição da `pessoa_id` pela empresa `empresa_id`. Negado e alvo
/// inexistente saem igual (`false`), e o chamador responde 404 nos dois casos.
pub async fn pode_redefinir_senha(
    pool: &PgPool,
    solicitante: i64,
    empresa_id: i64,
    pessoa_id: i64,
    segredo: &[u8],
) -> Result<bool, ErroBanco> {
    let mut tx = transacao_com_contexto(pool, solicitante, "", "", "", "", segredo).await?;
    let pode: bool = sqlx::query_scalar("SELECT app.pode_redefinir_senha($1, $2)")
        .bind(empresa_id)
        .bind(pessoa_id)
        .fetch_one(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(pode)
}
