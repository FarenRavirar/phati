//! Redefinição de senha por link (spec 020 T6.1; Django `identidade/redefinicao.py` e `senha.py:validar_senha`).
//!
//! Só o SHA-256 do segredo fica no banco. O link de redefinição vale 10 minutos e o de criação (convite e titular novo), 24 horas; ambos são de uso único, preso ao pedido, com 5 tentativas.
//! Pedido anônimo: intervalo de 1 minuto entre pedidos da mesma pessoa e teto de 5 pedidos por hora. Quem recusa por
//! intervalo ou teto sai sem erro e sem e-mail, como o pedido aceito, para a resposta não virar oráculo de CPF.
//! A confirmação não abre sessão. O aviso de troca sai depois do commit (quem chama o envia).
//!
//! Gap conhecido (fora desta fatia): a lista de senhas comuns e a checagem do CPF no contexto da senha (Django
//! `senha.py:validar_senha`) entram com a política completa de senha da spec 021 (T3.1). Aqui valem tamanho (15 a
//! 128) e o contexto de nome e produto.

use crate::EstadoWeb;
use argon2::{Algorithm, Argon2, Params, PasswordHasher, Version};
use rand::RngCore;

pub const VALIDADE_SEGUNDOS: i64 = 10 * 60;
pub const INTERVALO_SEGUNDOS: i64 = 60;
pub const JANELA_TETO_SEGUNDOS: i64 = 60 * 60;
pub const TETO_POR_HORA: i64 = 5;
pub const TENTATIVAS_POR_PEDIDO: i16 = 5;
pub const COMPRIMENTO_MINIMO: usize = 15;
pub const COMPRIMENTO_MAXIMO: usize = 128;
/// Teto em bytes, o mesmo do login (`entrar_post`): 128 caracteres de 3 bytes passariam de 256 e o login recusaria.
pub const LIMITE_BYTES_SENHA: usize = 256;
/// Palavras do produto que a senha não pode conter (Django `NOMES_DO_PRODUTO`).
const NOMES_DO_PRODUTO: [&str; 2] = ["agrion", "phati"];

#[derive(Debug, thiserror::Error)]
pub enum ErroRedefinicao {
    #[error(transparent)]
    Banco(#[from] sqlx::Error),
    #[error(transparent)]
    BancoAuditoria(#[from] banco::ErroBanco),
    #[error("tarefa de hash de senha falhou: {0}")]
    Tarefa(#[from] tokio::task::JoinError),
    #[error("hash de senha inválido")]
    Hash,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ErroConfirmacao {
    /// Link inexistente, vencido, usado ou esgotado (Django `link_invalido`).
    LinkInvalido,
    /// Senha recusada pela regra; o código é o do Django (`senha_curta`, `senha_longa`, `senha_contexto`).
    Senha(&'static str),
    Interno(String),
}

impl From<ErroRedefinicao> for ErroConfirmacao {
    fn from(erro: ErroRedefinicao) -> Self {
        // Sem o texto do erro: pode citar SQL ou dado da pessoa. O log do chamador recebe só o tipo.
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

/// Segredo do link: 16 bytes aleatórios em hexadecimal (128 bits, como o `token_urlsafe(16)` do Django).
pub fn gerar_segredo() -> String {
    let mut bytes = [0u8; 16];
    rand::rng().fill_bytes(&mut bytes);
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Só o hash vai ao banco; o segredo não é guardado.
pub fn hash_do_segredo(segredo: &str) -> String {
    banco::sha256_hex(segredo.as_bytes())
}

/// Link de redefinir ou criar a senha, com o segredo no fragmento. Serve ao esqueci, ao convite e ao titular de empresa.
pub fn link(origem_publica: &str, segredo: &str) -> String {
    format!(
        "{}/redefinir-senha#segredo={segredo}",
        origem_publica.trim_end_matches('/')
    )
}

/// Pessoa de um CPF (chave de busca). `None` quando não existe: o chamador responde igual.
pub async fn pessoa_do_cpf(
    pool: &sqlx::PgPool,
    chave_cpf: &banco::ChaveCpf,
    cpf: &str,
) -> Result<Option<(i64, String, Option<String>)>, sqlx::Error> {
    let busca = chave_cpf.busca(cpf);
    let linha: Option<(i64, Option<String>, Option<String>)> =
        sqlx::query_as("SELECT id, nome, email FROM app.pessoa WHERE cpf_busca = $1")
            .bind(busca)
            .fetch_optional(pool)
            .await?;
    Ok(linha.map(|(id, nome, email)| (id, nome.unwrap_or_default(), email)))
}

/// Registra um pedido para `pessoa_id` e devolve o segredo do link, ou `None` quando o intervalo ou o teto recusa.
pub async fn registrar_pedido(
    estado: &EstadoWeb,
    pessoa_id: i64,
) -> Result<Option<String>, ErroRedefinicao> {
    let mut tx =
        banco::transacao_com_contexto(&estado.pool, pessoa_id, "", "", "", "", &estado.segredo_rls)
            .await?;
    // Trava a pessoa: dois pedidos simultâneos se serializam e só o último link fica de pé (Django select_for_update no_key).
    sqlx::query("SELECT id FROM app.pessoa WHERE id = $1 FOR NO KEY UPDATE")
        .bind(pessoa_id)
        .execute(&mut *tx)
        .await?;
    // Só os pedidos de redefinição contam: um convite pendente (finalidade 'criacao', 24 h) não bloqueia o esqueci.
    let recente: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM app.pedido_redefinicao WHERE pessoa_id = $1 AND finalidade = 'redefinicao' AND expira_em > now() + make_interval(secs => $2))",
    )
    .bind(pessoa_id)
    .bind((VALIDADE_SEGUNDOS - INTERVALO_SEGUNDOS) as f64)
    .fetch_one(&mut *tx)
    .await?;
    if recente {
        return Ok(None);
    }
    // Teto por hora: só os pedidos que a própria pessoa fez pela rota pública (solicitado_por = alvo).
    let pedidos_na_hora: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM app.pedido_redefinicao WHERE pessoa_id = $1 AND solicitado_por_id = $1 AND finalidade = 'redefinicao' AND expira_em > now() + make_interval(secs => $2)",
    )
    .bind(pessoa_id)
    .bind((VALIDADE_SEGUNDOS - JANELA_TETO_SEGUNDOS) as f64)
    .fetch_one(&mut *tx)
    .await?;
    if pedidos_na_hora >= TETO_POR_HORA {
        return Ok(None);
    }
    // Retenção: o pedido fica até sair da janela do teto, que precisa dele para contar.
    sqlx::query("DELETE FROM app.pedido_redefinicao WHERE pessoa_id = $1 AND expira_em <= now() + make_interval(secs => $2)")
        .bind(pessoa_id)
        .bind((VALIDADE_SEGUNDOS - JANELA_TETO_SEGUNDOS) as f64)
        .execute(&mut *tx)
        .await?;
    // Só pedidos de redefinição: o link de criação (24 h) de convite ou titular novo segue válido até ser usado.
    sqlx::query("UPDATE app.pedido_redefinicao SET usado_em = now() WHERE pessoa_id = $1 AND usado_em IS NULL AND finalidade = 'redefinicao'")
        .bind(pessoa_id)
        .execute(&mut *tx)
        .await?;
    let segredo = gerar_segredo();
    sqlx::query(
        "INSERT INTO app.pedido_redefinicao (pessoa_id, hash_segredo, solicitado_por_id, expira_em, finalidade) VALUES ($1, $2, $1, now() + make_interval(secs => $3), 'redefinicao')",
    )
    .bind(pessoa_id)
    .bind(hash_do_segredo(&segredo))
    .bind(VALIDADE_SEGUNDOS as f64)
    .execute(&mut *tx)
    .await?;
    // Pedido anônimo: sem autor (como o Django, `solicitante` vazio).
    banco::registrar_auditoria(&mut tx, None, "redefinicao_pedida", serde_json::Map::new()).await?;
    tx.commit().await?;
    Ok(Some(segredo))
}

/// Regra de senha desta fatia (Django `validar_senha`, sem a lista de comuns e sem o CPF: ver o cabeçalho).
pub fn validar_senha(senha: &str, nome: &str) -> Result<(), &'static str> {
    let tamanho = senha.chars().count();
    if tamanho < COMPRIMENTO_MINIMO {
        return Err("senha_curta");
    }
    if tamanho > COMPRIMENTO_MAXIMO || senha.len() > LIMITE_BYTES_SENHA {
        return Err("senha_longa");
    }
    let minuscula = senha.to_lowercase();
    let contexto = NOMES_DO_PRODUTO
        .iter()
        .map(|palavra| (*palavra).to_owned())
        .chain(
            nome.split_whitespace()
                .map(str::to_lowercase)
                .filter(|parte| parte.chars().count() >= 4),
        );
    if contexto
        .into_iter()
        .any(|palavra| minuscula.contains(&palavra))
    {
        return Err("senha_contexto");
    }
    Ok(())
}

/// Hash Argon2id com os parâmetros do Django (`GeradorHashArgon2`: 19 MiB, 2 iterações, paralelismo 1). Roda fora do
/// runtime async.
pub async fn hash_senha(senha: String) -> Result<String, ErroRedefinicao> {
    tokio::task::spawn_blocking(move || {
        let params = Params::new(19 * 1024, 2, 1, None).map_err(|_| ErroRedefinicao::Hash)?;
        Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
            .hash_password(senha.as_bytes())
            .map(|hash| hash.to_string())
            .map_err(|_| ErroRedefinicao::Hash)
    })
    .await?
}

/// Id do pedido, se o link ainda vale. `None` quando inexistente, vencido, usado ou esgotado.
async fn pedido_vigente(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    hash: &str,
    pessoa_id: i64,
) -> Result<Option<i64>, ErroRedefinicao> {
    let pedido: Option<(i64, bool, bool, i16)> = sqlx::query_as(
        "SELECT id, expira_em > now(), usado_em IS NULL, tentativas FROM app.pedido_redefinicao WHERE hash_segredo = $1 AND pessoa_id = $2 FOR UPDATE",
    )
    .bind(hash)
    .bind(pessoa_id)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(pedido.and_then(|(id, vigente, livre, tentativas)| {
        (vigente && livre && tentativas < TENTATIVAS_POR_PEDIDO).then_some(id)
    }))
}

/// Grava a senha nova, zera as flags da troca e gasta o link (e os pedidos antigos da pessoa).
async fn gravar_senha(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    pessoa_id: i64,
    pedido_id: i64,
    novo_hash: String,
) -> Result<(), ErroRedefinicao> {
    sqlx::query(
        "UPDATE app.pessoa SET senha_hash = $1, senha_alterada_em = clock_timestamp(), deve_trocar_senha = false, senha_temporaria_ate = NULL, falhas_login = 0, bloqueado_ate = NULL WHERE id = $2",
    )
    .bind(novo_hash)
    .bind(pessoa_id)
    .execute(&mut **tx)
    .await?;
    sqlx::query("UPDATE app.pedido_redefinicao SET usado_em = now() WHERE id = $1 OR (pessoa_id = $2 AND usado_em IS NULL)")
        .bind(pedido_id)
        .bind(pessoa_id)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// Confirma o link: grava a senha nova e gasta o link. Recusa de senha gasta uma das 5 tentativas do pedido.
pub async fn confirmar(
    estado: &EstadoWeb,
    segredo: &str,
    senha_nova: &str,
) -> Result<i64, ErroConfirmacao> {
    if segredo.is_empty() || segredo.len() > 128 {
        return Err(ErroConfirmacao::LinkInvalido);
    }
    let hash = hash_do_segredo(segredo);
    // Descoberta da pessoa pelo hash (função SECURITY DEFINER: sem contexto, o RLS do pedido não deixa ler).
    let pessoa_id: Option<i64> = sqlx::query_scalar("SELECT app.pessoa_do_pedido_redefinicao($1)")
        .bind(&hash)
        .fetch_one(&estado.pool)
        .await
        .map_err(ErroRedefinicao::from)?;
    let Some(pessoa_id) = pessoa_id else {
        return Err(ErroConfirmacao::LinkInvalido);
    };
    let mut tx =
        banco::transacao_com_contexto(&estado.pool, pessoa_id, "", "", "", "", &estado.segredo_rls)
            .await
            .map_err(ErroRedefinicao::from)?;
    // Mesma ordem de `senha.definir_senha`: pessoa antes do pedido, para não dar deadlock com outra troca de senha.
    sqlx::query("SELECT id FROM app.pessoa WHERE id = $1 FOR NO KEY UPDATE")
        .bind(pessoa_id)
        .execute(&mut *tx)
        .await
        .map_err(ErroRedefinicao::from)?;
    let nome: Option<String> = sqlx::query_scalar("SELECT nome FROM app.pessoa WHERE id = $1")
        .bind(pessoa_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(ErroRedefinicao::from)?;
    let Some(pedido_id) = pedido_vigente(&mut tx, &hash, pessoa_id).await? else {
        return Err(ErroConfirmacao::LinkInvalido);
    };
    sqlx::query("UPDATE app.pedido_redefinicao SET tentativas = tentativas + 1 WHERE id = $1")
        .bind(pedido_id)
        .execute(&mut *tx)
        .await
        .map_err(ErroRedefinicao::from)?;
    if let Err(codigo) = validar_senha(senha_nova, nome.as_deref().unwrap_or_default()) {
        // A tentativa gasta fica gravada: o commit sai antes do erro, senão o rollback desfaz o contador.
        tx.commit().await.map_err(ErroRedefinicao::from)?;
        return Err(ErroConfirmacao::Senha(codigo));
    }
    let novo_hash = hash_senha(senha_nova.to_owned()).await?;
    gravar_senha(&mut tx, pessoa_id, pedido_id, novo_hash).await?;
    banco::registrar_auditoria(
        &mut tx,
        None,
        "redefinicao_confirmada",
        serde_json::Map::new(),
    )
    .await
    .map_err(ErroRedefinicao::from)?;
    tx.commit().await.map_err(ErroRedefinicao::from)?;
    Ok(pessoa_id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn segredo_tem_16_bytes_em_hex_e_muda_a_cada_pedido() {
        let (a, b) = (gerar_segredo(), gerar_segredo());
        assert_eq!(a.len(), 32);
        assert!(a.bytes().all(|byte| byte.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }

    #[test]
    fn hash_do_segredo_e_sha256_hex_e_nao_e_o_segredo() {
        let hash = hash_do_segredo("abc");
        assert_eq!(hash.len(), 64);
        assert_eq!(
            hash,
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_ne!(hash, "abc");
    }

    #[test]
    fn senha_abaixo_do_minimo_e_acima_do_maximo_recusa_com_codigo_do_django() {
        assert_eq!(validar_senha(&"a".repeat(14), "Maria"), Err("senha_curta"));
        assert_eq!(validar_senha(&"a".repeat(129), "Maria"), Err("senha_longa"));
    }

    #[test]
    fn limites_exatos_15_e_128_passam() {
        assert_eq!(validar_senha(&"x".repeat(15), "Maria"), Ok(()));
        assert_eq!(validar_senha(&"xyzw".repeat(32), "Maria"), Ok(()));
    }

    #[test]
    fn senha_com_nome_do_produto_ou_parte_do_nome_recusa() {
        assert_eq!(
            validar_senha("minha-AGRION-senha-2026", "Maria"),
            Err("senha_contexto")
        );
        assert_eq!(
            validar_senha("senha-com-maria-forte", "Maria Souza"),
            Err("senha_contexto")
        );
        // Partes com menos de 4 letras do nome não contam (Django: len >= 4).
        assert_eq!(validar_senha("senha-de-ana-forte-x", "Ana Lu"), Ok(()));
    }

    #[test]
    fn senha_contagem_de_caracteres_nao_de_bytes() {
        // 15 letras acentuadas são 30 bytes: passa pelo mínimo de caracteres, como o `len` do Python.
        assert_eq!(validar_senha(&"ç".repeat(15), "Maria"), Ok(()));
        assert_eq!(validar_senha(&"ç".repeat(14), "Maria"), Err("senha_curta"));
    }

    #[test]
    fn senha_acima_de_256_bytes_recusa_como_o_login() {
        // 128 caracteres de 3 bytes são 384 bytes: o login recusa acima de 256, então a redefinição também recusa.
        assert_eq!(validar_senha(&"€".repeat(128), "Maria"), Err("senha_longa"));
        assert_eq!(validar_senha(&"é".repeat(128), "Maria"), Ok(()));
    }

    #[test]
    fn erro_interno_nao_leva_texto_do_erro() {
        let erro = ErroConfirmacao::from(ErroRedefinicao::Hash);
        assert_eq!(erro, ErroConfirmacao::Interno("hash".to_owned()));
    }
}
