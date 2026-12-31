//! Redefinição de senha por link (spec 020 T6.1; Django `identidade/redefinicao.py` e `senha.py:validar_senha`).
//!
//! Só o SHA-256 do segredo fica no banco. O link de redefinição vale 10 minutos e o de criação (convite e titular novo), 24 horas; ambos são de uso único, preso ao pedido, com 5 tentativas.
//! Pedido anônimo: intervalo de 1 minuto entre pedidos da mesma pessoa e teto de 5 pedidos por hora. Quem recusa por
//! intervalo ou teto sai sem erro e sem e-mail, como o pedido aceito, para a resposta não virar oráculo de CPF.
//! A confirmação não abre sessão. O aviso de troca sai depois do commit (quem chama o envia).
//!
//! Política de senha (spec 021 T3.1; Django `senha.py:validar_senha`), nesta ordem: tamanho (15 a 128), senha comum
//! (lista do Django, em `senhas_comuns.txt`) e contexto (nome, produto e CPF). O CPF chega pela função
//! `app.cpf_cifrado_proprio()` (0018), já que o papel `app` não tem SELECT em `cpf_cifrado` (medido antes: f).

use crate::EstadoWeb;
use crate::envio::{self, ConfigEmail};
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
/// Lista de senhas comuns do Django 6.1.3 (`contrib/auth/common-passwords.txt.gz`, BSD-3), sem gzip, sem duplicatas e
/// sem espaços nas pontas: 19640 entradas, sha256 do .gz começa `3c1baed62596de36`. Vai inteira, não só as de 15+
/// caracteres: o Django compara a senha depois de `lower().strip()`, então `"          123456"` (16) bate em `"123456"`.
const SENHAS_COMUNS: &str = include_str!("senhas_comuns.txt");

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
    /// Senha recusada pela regra; o código é o do Django (`senha_curta`, `senha_longa`, `senha_comum`, `senha_contexto`).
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

/// Id da pessoa de um CPF (chave de busca). `None` quando não existe: o chamador responde igual.
pub async fn pessoa_do_cpf(
    pool: &sqlx::PgPool,
    chave_cpf: &banco::ChaveCpf,
    cpf: &str,
) -> Result<Option<i64>, sqlx::Error> {
    let busca = chave_cpf.busca(cpf);
    sqlx::query_scalar("SELECT id FROM app.pessoa WHERE cpf_busca = $1")
        .bind(busca)
        .fetch_optional(pool)
        .await
}

/// Pedido gravado: o segredo do link e o contato da pessoa, lidos na mesma transação do pedido.
pub struct PedidoRegistrado {
    pub segredo: String,
    pub nome: String,
    pub email: Option<String>,
}

/// Alvo de auditoria de uma pessoa (`alvo_tipo = Pessoa`, como o Django), com a empresa de origem quando houver.
fn alvo_da_pessoa(pessoa_id: i64, empresa_id: Option<i64>) -> banco::AlvoAuditoria<'static> {
    banco::AlvoAuditoria {
        tipo: "Pessoa",
        id: pessoa_id,
        empresa_id,
        fazenda_id: None,
        sub_area_id: None,
    }
}

/// Empresa de origem da pessoa, lida na transação da ação (Django `redefinicao_confirmada`, `redefinicao.py:157`).
async fn empresa_de_origem(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    pessoa_id: i64,
) -> Result<Option<i64>, ErroRedefinicao> {
    Ok(
        sqlx::query_scalar("SELECT empresa_origem_id FROM app.pessoa WHERE id = $1")
            .bind(pessoa_id)
            .fetch_one(&mut **tx)
            .await?,
    )
}

/// Intervalo de 1 minuto (vale para todos) e teto de 5 por hora (só anônimo ou a própria pessoa, como o Django). Um
/// pedido recente, mesmo já usado, segura o novo.
async fn recusado_por_intervalo_ou_teto(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    pessoa_id: i64,
    solicitante: Option<i64>,
) -> Result<bool, sqlx::Error> {
    // Só os pedidos de redefinição contam: um convite pendente (finalidade 'criacao', 24 h) não bloqueia o esqueci.
    let recente: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM app.pedido_redefinicao WHERE pessoa_id = $1 AND finalidade = 'redefinicao' AND expira_em > now() + make_interval(secs => $2))",
    )
    .bind(pessoa_id)
    .bind((VALIDADE_SEGUNDOS - INTERVALO_SEGUNDOS) as f64)
    .fetch_one(&mut **tx)
    .await?;
    if recente {
        return Ok(true);
    }
    if solicitante.is_some() && solicitante != Some(pessoa_id) {
        return Ok(false);
    }
    let pedidos_na_hora: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM app.pedido_redefinicao WHERE pessoa_id = $1 AND solicitado_por_id = $1 AND finalidade = 'redefinicao' AND expira_em > now() + make_interval(secs => $2)",
    )
    .bind(pessoa_id)
    .bind((VALIDADE_SEGUNDOS - JANELA_TETO_SEGUNDOS) as f64)
    .fetch_one(&mut **tx)
    .await?;
    Ok(pedidos_na_hora >= TETO_POR_HORA)
}

/// Registra um pedido para `pessoa_id`; `None` quando o intervalo ou o teto recusa (sem erro, como o aceito).
/// `solicitante` é quem administra (tela de pessoas) e `None` no esqueci, sem sessão. O intervalo vale para todos; o
/// teto de 5 por hora só para o pedido anônimo ou o da própria pessoa; a auditoria leva o solicitante como ator.
pub async fn registrar_pedido(
    estado: &EstadoWeb,
    pessoa_id: i64,
    solicitante: Option<i64>,
) -> Result<Option<PedidoRegistrado>, ErroRedefinicao> {
    let mut tx =
        banco::transacao_com_contexto(&estado.pool, pessoa_id, "", "", "", "", &estado.segredo_rls)
            .await?;
    // Trava a pessoa: dois pedidos simultâneos se serializam e só o último link fica de pé (Django select_for_update no_key).
    sqlx::query("SELECT id FROM app.pessoa WHERE id = $1 FOR NO KEY UPDATE")
        .bind(pessoa_id)
        .execute(&mut *tx)
        .await?;
    if recusado_por_intervalo_ou_teto(&mut tx, pessoa_id, solicitante).await? {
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
        "INSERT INTO app.pedido_redefinicao (pessoa_id, hash_segredo, solicitado_por_id, expira_em, finalidade) VALUES ($1, $2, $3, now() + make_interval(secs => $4), 'redefinicao')",
    )
    .bind(pessoa_id)
    .bind(hash_do_segredo(&segredo))
    .bind(solicitante.unwrap_or(pessoa_id))
    .bind(VALIDADE_SEGUNDOS as f64)
    .execute(&mut *tx)
    .await?;
    let (nome, email, empresa_origem): (Option<String>, Option<String>, Option<i64>) =
        sqlx::query_as("SELECT nome, email, empresa_origem_id FROM app.pessoa WHERE id = $1")
            .bind(pessoa_id)
            .fetch_one(&mut *tx)
            .await?;
    banco::registrar_auditoria_com_alvo(
        &mut tx,
        solicitante,
        "redefinicao_pedida",
        serde_json::Map::new(),
        alvo_da_pessoa(pessoa_id, empresa_origem),
    )
    .await?;
    tx.commit().await?;
    Ok(Some(PedidoRegistrado {
        segredo,
        nome: nome.unwrap_or_default(),
        email,
    }))
}

/// Pedido e envio do link: o único caminho do esqueci (sem solicitante) e do Administrador (com solicitante). Pedido
/// recusado sai sem envio. Falha de SMTP só vai ao log, com o tipo do erro: o link e o endereço não saem.
pub async fn pedir_e_enviar(
    estado: &EstadoWeb,
    config: &ConfigEmail,
    pessoa_id: i64,
    solicitante: Option<i64>,
) -> Result<(), ErroRedefinicao> {
    let Some(pedido) = registrar_pedido(estado, pessoa_id, solicitante).await? else {
        return Ok(());
    };
    let Some(email) = pedido.email else {
        tracing::warn!(
            evento = "esqueci_senha",
            motivo = "sem_email",
            pessoa = pessoa_id
        );
        return Ok(());
    };
    let link = link(&estado.origem_publica, &pedido.segredo);
    let mensagem = envio::mensagem_redefinicao(&pedido.nome, &link);
    if let Err(erro) = envio::enviar(config, &email, &mensagem).await {
        tracing::warn!(
            evento = "email_falhou",
            modelo = "redefinicao",
            motivo = erro.nome(),
            pessoa = pessoa_id
        );
    }
    Ok(())
}

/// Regra de senha (Django `validar_senha`). `cpf` é o CPF da pessoa, puro ou formatado, quando o chamador consegue
/// lê-lo; `None` deixa o CPF de fora do contexto.
pub fn validar_senha(senha: &str, nome: &str, cpf: Option<&str>) -> Result<(), &'static str> {
    let tamanho = senha.chars().count();
    if tamanho < COMPRIMENTO_MINIMO {
        return Err("senha_curta");
    }
    if tamanho > COMPRIMENTO_MAXIMO || senha.len() > LIMITE_BYTES_SENHA {
        return Err("senha_longa");
    }
    if e_senha_comum(senha) {
        return Err("senha_comum");
    }
    let minuscula = senha.to_lowercase();
    let mut palavras: Vec<String> = NOMES_DO_PRODUTO
        .iter()
        .map(|palavra| (*palavra).to_owned())
        .collect();
    if let Some(cpf) = cpf {
        palavras.extend(termos_do_cpf(cpf));
    }
    palavras.extend(
        nome.split_whitespace()
            .map(str::to_lowercase)
            .filter(|parte| parte.chars().count() >= 4),
    );
    if palavras
        .iter()
        .any(|palavra| minuscula.contains(palavra.as_str()))
    {
        return Err("senha_contexto");
    }
    Ok(())
}

/// Igual ao `password.lower().strip() in self.passwords` do Django. A lista já vem em minúsculas e sem espaços.
fn e_senha_comum(senha: &str) -> bool {
    let normalizada = senha.to_lowercase();
    let normalizada = normalizada.trim();
    SENHAS_COMUNS.lines().any(|linha| linha == normalizada)
}

/// CPF puro e formatado (`000.000.000-00`), como o Django. Sem 11 dígitos não há termo a recusar.
fn termos_do_cpf(cpf: &str) -> Vec<String> {
    let digitos: String = cpf.chars().filter(char::is_ascii_digit).collect();
    if digitos.len() != 11 {
        return Vec::new();
    }
    let formatado = format!(
        "{}.{}.{}-{}",
        &digitos[..3],
        &digitos[3..6],
        &digitos[6..9],
        &digitos[9..]
    );
    vec![digitos, formatado]
}

/// Hash Argon2id com os parâmetros do Django (`GeradorHashArgon2`: 19 MiB, 2 iterações, paralelismo 1). Síncrono: quem
/// chama roda fora do runtime async e com a vaga do semáforo (`login::SEMAFORO_VERIFICACOES`).
pub(crate) fn gerar_hash_senha(senha: &str) -> Result<String, ErroRedefinicao> {
    let params = Params::new(19 * 1024, 2, 1, None).map_err(|_| ErroRedefinicao::Hash)?;
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password(senha.as_bytes())
        .map(|hash| hash.to_string())
        .map_err(|_| ErroRedefinicao::Hash)
}

/// Hash da confirmação do link, em thread bloqueante (sem vaga do semáforo, como antes da troca de senha).
pub async fn hash_senha(senha: String) -> Result<String, ErroRedefinicao> {
    tokio::task::spawn_blocking(move || gerar_hash_senha(&senha)).await?
}

/// CPF da pessoa do contexto, pela função `app.cpf_cifrado_proprio()` (0018): o papel app não lê a coluna. Decifra e
/// devolve o CPF puro. Sem CPF (NULL ou falha ao decifrar), devolve `None` e loga só o tipo do erro: a validação da
/// senha roda do mesmo jeito, sem o termo do CPF, e a confirmação não vira 500.
pub(crate) async fn cpf_da_pessoa(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    chave_cpf: &banco::ChaveCpf,
) -> Result<Option<String>, ErroRedefinicao> {
    let cifrado: Option<Vec<u8>> = sqlx::query_scalar("SELECT app.cpf_cifrado_proprio()")
        .fetch_one(&mut **tx)
        .await?;
    let Some(cifrado) = cifrado else {
        return Ok(None);
    };
    match chave_cpf.decifrar(&cifrado) {
        Ok(cpf) => Ok(Some(cpf)),
        Err(_) => {
            tracing::warn!(evento = "cpf_nao_decifrado", motivo = "decifrar");
            Ok(None)
        }
    }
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
/// `pedido_id` é o link usado (confirmação); `None` na troca de senha da sessão, que só gasta os pedidos abertos.
pub(crate) async fn gravar_senha(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    pessoa_id: i64,
    pedido_id: Option<i64>,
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
    let cpf = cpf_da_pessoa(&mut tx, &estado.chave_cpf).await?;
    if let Err(codigo) = validar_senha(
        senha_nova,
        nome.as_deref().unwrap_or_default(),
        cpf.as_deref(),
    ) {
        // A tentativa gasta fica gravada: o commit sai antes do erro, senão o rollback desfaz o contador.
        tx.commit().await.map_err(ErroRedefinicao::from)?;
        return Err(ErroConfirmacao::Senha(codigo));
    }
    let novo_hash = hash_senha(senha_nova.to_owned()).await?;
    gravar_senha(&mut tx, pessoa_id, Some(pedido_id), novo_hash).await?;
    let empresa_origem = empresa_de_origem(&mut tx, pessoa_id).await?;
    banco::registrar_auditoria_com_alvo(
        &mut tx,
        None,
        "redefinicao_confirmada",
        serde_json::Map::new(),
        alvo_da_pessoa(pessoa_id, empresa_origem),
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
        assert_eq!(
            validar_senha(&"a".repeat(14), "Maria", None),
            Err("senha_curta")
        );
        assert_eq!(
            validar_senha(&"a".repeat(129), "Maria", None),
            Err("senha_longa")
        );
    }

    #[test]
    fn limites_exatos_15_e_128_passam() {
        assert_eq!(validar_senha(&"x".repeat(15), "Maria", None), Ok(()));
        assert_eq!(validar_senha(&"xyzw".repeat(32), "Maria", None), Ok(()));
    }

    #[test]
    fn senha_com_nome_do_produto_ou_parte_do_nome_recusa() {
        assert_eq!(
            validar_senha("minha-AGRION-senha-2026", "Maria", None),
            Err("senha_contexto")
        );
        assert_eq!(
            validar_senha("senha-com-maria-forte", "Maria Souza", None),
            Err("senha_contexto")
        );
        // Partes com menos de 4 letras do nome não contam (Django: len >= 4).
        assert_eq!(
            validar_senha("senha-de-ana-forte-x", "Ana Lu", None),
            Ok(())
        );
    }

    #[test]
    fn senha_contagem_de_caracteres_nao_de_bytes() {
        // 15 letras acentuadas são 30 bytes: passa pelo mínimo de caracteres, como o `len` do Python.
        assert_eq!(validar_senha(&"ç".repeat(15), "Maria", None), Ok(()));
        assert_eq!(
            validar_senha(&"ç".repeat(14), "Maria", None),
            Err("senha_curta")
        );
    }

    #[test]
    fn senha_acima_de_256_bytes_recusa_como_o_login() {
        // 128 caracteres de 3 bytes são 384 bytes: o login recusa acima de 256, então a redefinição também recusa.
        assert_eq!(
            validar_senha(&"€".repeat(128), "Maria", None),
            Err("senha_longa")
        );
        assert_eq!(validar_senha(&"é".repeat(128), "Maria", None), Ok(()));
    }

    #[test]
    fn senha_comum_recusa_com_codigo_do_django_mesmo_com_maiusculas_e_espacos_nas_pontas() {
        assert_eq!(
            validar_senha("1q2w3e4r5t6y7u8i9o0p", "Maria", None),
            Err("senha_comum")
        );
        assert_eq!(
            validar_senha("1Q2W3E4R5T6Y7U8I9O0P", "Maria", None),
            Err("senha_comum")
        );
        // 16 caracteres: o strip do Django deixa "123456", que está na lista (por isso a lista vai inteira).
        assert_eq!(
            validar_senha("          123456", "Maria", None),
            Err("senha_comum")
        );
        // 15 caracteres com espaços nas pontas: "password123" depois do strip.
        assert_eq!(
            validar_senha("  PASSWORD123  ", "Maria", None),
            Err("senha_comum")
        );
    }

    #[test]
    fn senha_comum_so_recusa_a_entrada_inteira_nao_a_que_contem_a_comum() {
        // "123456" dentro de uma senha longa não é senha comum; só a senha inteira (depois do strip) conta.
        assert_eq!(
            validar_senha("123456-senha-propria-2026", "Maria", None),
            Ok(())
        );
    }

    #[test]
    fn senha_de_cpf_puro_ou_formatado_recusa_como_contexto() {
        let cpf = "52998224725";
        assert_eq!(
            validar_senha("minha-52998224725-senha", "Maria", Some(cpf)),
            Err("senha_contexto")
        );
        assert_eq!(
            validar_senha("minha-529.982.247-25-senha", "Maria", Some(cpf)),
            Err("senha_contexto")
        );
        // Com o CPF formatado de entrada, o termo puro também vale (o CPF da pessoa é um só).
        assert_eq!(
            validar_senha("minha-52998224725-senha", "Maria", Some("529.982.247-25")),
            Err("senha_contexto")
        );
    }

    #[test]
    fn cpf_fora_de_11_digitos_nao_vira_termo() {
        assert_eq!(termos_do_cpf("123"), Vec::<String>::new());
        assert_eq!(termos_do_cpf(""), Vec::<String>::new());
        assert_eq!(
            termos_do_cpf("529.982.247-25"),
            vec!["52998224725".to_owned(), "529.982.247-25".to_owned()]
        );
    }

    #[test]
    fn senha_forte_sem_contexto_passa_e_nome_sem_cpf_nao_recusa() {
        assert_eq!(
            validar_senha(
                "senha-nova-muito-segura-2026",
                "Maria Souza",
                Some("52998224725")
            ),
            Ok(())
        );
        assert_eq!(
            validar_senha("senha-nova-muito-segura-2026", "Maria", None),
            Ok(())
        );
    }

    #[test]
    fn erro_interno_nao_leva_texto_do_erro() {
        let erro = ErroConfirmacao::from(ErroRedefinicao::Hash);
        assert_eq!(erro, ErroConfirmacao::Interno("hash".to_owned()));
    }
}
