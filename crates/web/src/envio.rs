//! E-mail transacional do Rust (spec 020 T6.1; Django `identidade/email.py`). Só duas mensagens saem daqui: o link de
//! redefinição e o aviso de troca de senha. O texto e o assunto são os do Django (mesmo corpo, mesmo limite de
//! prazo). A configuração vem de `PHATI_EMAIL_*`; sem host, usuário, senha ou remetente o canal fica desligado e o
//! POST de esqueci a senha responde 503 (`ConfigEmail::de_variaveis` devolve `None`).
//!
//! Erros saem como `ErroEnvio` sem texto da biblioteca: a mensagem de erro do SMTP pode citar o endereço da pessoa,
//! e o link ou a senha nunca podem chegar ao log.

use lettre::{
    AsyncTransport, Message, Tokio1Executor,
    message::Mailbox,
    transport::smtp::{AsyncSmtpTransport, authentication::Credentials},
};
use std::time::Duration;

/// Prazo padrão do SMTP em segundos (Django `settings.py:302`: 10 s).
pub const PRAZO_PADRAO_SEGUNDOS: u64 = 10;
/// Porta padrão do envio com STARTTLS.
pub const PORTA_PADRAO: u16 = 587;
/// Teto do prazo informado pela variável: acima disso o pedido ficaria preso no processo.
const PRAZO_MAXIMO_SEGUNDOS: u64 = 60;

/// Configuração do canal de e-mail. Nenhum campo sai em log: a senha e o usuário ficam só em memória.
#[derive(Clone, PartialEq, Eq)]
pub struct ConfigEmail {
    pub host: String,
    pub porta: u16,
    pub usuario: String,
    pub senha: String,
    pub prazo: Duration,
    pub remetente: String,
    /// STARTTLS obrigatório. Só o ambiente de teste (`PHATI_AMBIENTE=teste`) envia em texto puro, ao SMTP local.
    pub tls_obrigatorio: bool,
}

impl std::fmt::Debug for ConfigEmail {
    fn fmt(&self, formatador: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatador
            .debug_struct("ConfigEmail")
            .field("host", &self.host)
            .field("porta", &self.porta)
            .field("tls_obrigatorio", &self.tls_obrigatorio)
            .finish_non_exhaustive()
    }
}

impl ConfigEmail {
    /// Lê `PHATI_EMAIL_HOST`, `_PORTA`, `_USUARIO`, `_SENHA`, `_PRAZO` (segundos), `_REMETENTE`. Falta de host, usuário,
    /// senha ou remetente, ou número inválido, devolve `None` (canal desligado, 503). Não é erro de subida.
    pub fn de_variaveis(
        ler: impl Fn(&str) -> Option<String>,
        ambiente: Option<&str>,
    ) -> Option<Self> {
        // Vazio ou só espaço é ausente. Usuário e senha SMTP saem como vieram: aparar mudaria a credencial.
        let bruto = |nome: &str| ler(nome).filter(|valor| !valor.trim().is_empty());
        let texto = |nome: &str| bruto(nome).map(|valor| valor.trim().to_owned());
        let host = texto("PHATI_EMAIL_HOST")?;
        let usuario = bruto("PHATI_EMAIL_USUARIO")?;
        let senha = bruto("PHATI_EMAIL_SENHA")?;
        let remetente = texto("PHATI_EMAIL_REMETENTE")?;
        let porta = match texto("PHATI_EMAIL_PORTA") {
            Some(valor) => valor.parse::<u16>().ok()?,
            None => PORTA_PADRAO,
        };
        let segundos = match texto("PHATI_EMAIL_PRAZO") {
            Some(valor) => valor.parse::<u64>().ok()?,
            None => PRAZO_PADRAO_SEGUNDOS,
        };
        if segundos == 0 || segundos > PRAZO_MAXIMO_SEGUNDOS {
            return None;
        }
        Some(Self {
            host,
            porta,
            usuario,
            senha,
            prazo: Duration::from_secs(segundos),
            remetente,
            tls_obrigatorio: ambiente != Some("teste"),
        })
    }

    /// Configuração do processo (variáveis do ambiente).
    pub fn do_ambiente() -> Option<Self> {
        Self::de_variaveis(
            |nome| std::env::var(nome).ok(),
            std::env::var("PHATI_AMBIENTE").ok().as_deref(),
        )
    }
}

/// Falha do envio sem detalhe de endereço ou de biblioteca.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErroEnvio {
    /// Remetente ou mensagem que a biblioteca não aceita.
    Configuracao,
    /// Endereço da pessoa que não é um e-mail válido.
    Endereco,
    /// Conexão, STARTTLS, autenticação ou entrega recusada pelo servidor.
    Transporte,
}

impl ErroEnvio {
    pub fn nome(self) -> &'static str {
        match self {
            Self::Configuracao => "configuracao",
            Self::Endereco => "endereco",
            Self::Transporte => "transporte",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mensagem {
    pub assunto: String,
    pub corpo: String,
}

/// Link de redefinição: mesmo assunto e corpo de `enviar_link_de_redefinicao` do Django.
pub fn mensagem_redefinicao(nome: &str, link: &str) -> Mensagem {
    Mensagem {
        assunto: "Redefinição de senha do AgriOn".to_owned(),
        corpo: format!(
            "Olá, {nome}.\n\nPara escolher uma senha nova, abra o link abaixo em até 10 minutos. Ele só funciona uma vez.\n\n{link}\n\n\
             Se você pediu mais de um link, use o mais recente. Se você não pediu isso, ignore esta mensagem; sua senha atual continua valendo."
        ),
    }
}

/// Aviso de troca: mesmo texto de `enviar_aviso_de_troca` do Django.
pub fn mensagem_aviso_de_troca(nome: &str) -> Mensagem {
    Mensagem {
        assunto: "Sua senha do AgriOn foi alterada".to_owned(),
        corpo: format!(
            "Olá, {nome}.\n\nA senha da sua conta foi alterada. Se não foi você, avise o administrador da sua empresa."
        ),
    }
}

/// Envia uma mensagem pelo SMTP configurado. Chamada só depois do commit da transação de quem pediu o envio.
pub async fn enviar(
    config: &ConfigEmail,
    destinatario: &str,
    mensagem: &Mensagem,
) -> Result<(), ErroEnvio> {
    let de: Mailbox = config
        .remetente
        .parse()
        .map_err(|_| ErroEnvio::Configuracao)?;
    let para: Mailbox = destinatario.parse().map_err(|_| ErroEnvio::Endereco)?;
    let email = Message::builder()
        .from(de)
        .to(para)
        .subject(mensagem.assunto.as_str())
        .body(mensagem.corpo.clone())
        .map_err(|_| ErroEnvio::Configuracao)?;
    let credenciais = Credentials::new(config.usuario.clone(), config.senha.clone());
    let base = if config.tls_obrigatorio {
        AsyncSmtpTransport::<Tokio1Executor>::starttls_relay(&config.host)
            .map_err(|_| ErroEnvio::Configuracao)?
    } else {
        AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous(&config.host)
    };
    let transporte = base
        .port(config.porta)
        .credentials(credenciais)
        .timeout(Some(config.prazo))
        .build();
    transporte
        .send(email)
        .await
        .map(|_| ())
        .map_err(|_| ErroEnvio::Transporte)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn ambiente(pares: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let mapa: HashMap<String, String> = pares
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        move |nome| mapa.get(nome).cloned()
    }

    const COMPLETO: [(&str, &str); 4] = [
        ("PHATI_EMAIL_HOST", "smtp.exemplo.test"),
        ("PHATI_EMAIL_USUARIO", "conta"),
        ("PHATI_EMAIL_SENHA", "segredo-de-teste"),
        (
            "PHATI_EMAIL_REMETENTE",
            "AgriOn <nao-responder@exemplo.test>",
        ),
    ];

    #[test]
    fn variaveis_completas_usam_porta_e_prazo_padrao_e_exigem_tls_fora_de_teste() {
        let config = ConfigEmail::de_variaveis(ambiente(&COMPLETO), None).expect("configurado");
        assert_eq!(config.porta, PORTA_PADRAO);
        assert_eq!(config.prazo, Duration::from_secs(PRAZO_PADRAO_SEGUNDOS));
        assert!(config.tls_obrigatorio);
    }

    #[test]
    fn ambiente_teste_aceita_envio_sem_tls_e_porta_explicita() {
        let mut pares = COMPLETO.to_vec();
        pares.push(("PHATI_EMAIL_PORTA", "2525"));
        pares.push(("PHATI_EMAIL_PRAZO", "3"));
        let config =
            ConfigEmail::de_variaveis(ambiente(&pares), Some("teste")).expect("configurado");
        assert_eq!(config.porta, 2525);
        assert_eq!(config.prazo, Duration::from_secs(3));
        assert!(!config.tls_obrigatorio);
    }

    #[test]
    fn sem_credencial_ou_sem_remetente_o_canal_fica_desligado() {
        for ausente in [
            "PHATI_EMAIL_HOST",
            "PHATI_EMAIL_USUARIO",
            "PHATI_EMAIL_SENHA",
            "PHATI_EMAIL_REMETENTE",
        ] {
            let pares: Vec<(&str, &str)> = COMPLETO
                .iter()
                .copied()
                .filter(|(k, _)| *k != ausente)
                .collect();
            assert_eq!(
                ConfigEmail::de_variaveis(ambiente(&pares), None),
                None,
                "sem {ausente}"
            );
        }
        let vazia: Vec<(&str, &str)> = COMPLETO
            .iter()
            .map(|(k, v)| (*k, if *k == "PHATI_EMAIL_SENHA" { "  " } else { *v }))
            .collect();
        assert_eq!(
            ConfigEmail::de_variaveis(ambiente(&vazia), None),
            None,
            "senha só com espaço"
        );
    }

    #[test]
    fn porta_ou_prazo_invalidos_desligam_o_canal_em_vez_de_adivinhar() {
        for (nome, valor) in [
            ("PHATI_EMAIL_PORTA", "abc"),
            ("PHATI_EMAIL_PORTA", "70000"),
            ("PHATI_EMAIL_PRAZO", "0"),
            ("PHATI_EMAIL_PRAZO", "61"),
            ("PHATI_EMAIL_PRAZO", "-1"),
        ] {
            let mut pares = COMPLETO.to_vec();
            pares.push((nome, valor));
            assert_eq!(
                ConfigEmail::de_variaveis(ambiente(&pares), None),
                None,
                "{nome}={valor}"
            );
        }
    }

    #[test]
    fn usuario_e_senha_smtp_nao_sao_aparados() {
        let mut pares = COMPLETO.to_vec();
        pares[1] = ("PHATI_EMAIL_USUARIO", " conta ");
        pares[2] = ("PHATI_EMAIL_SENHA", " segredo-de-teste ");
        let config = ConfigEmail::de_variaveis(ambiente(&pares), None).expect("configurado");
        assert_eq!(config.usuario, " conta ");
        assert_eq!(config.senha, " segredo-de-teste ");
    }

    #[test]
    fn usuario_ou_senha_so_com_espacos_desliga_o_canal() {
        let mut pares = COMPLETO.to_vec();
        pares[2] = ("PHATI_EMAIL_SENHA", "   ");
        assert!(ConfigEmail::de_variaveis(ambiente(&pares), None).is_none());
    }

    #[test]
    fn debug_da_config_nao_mostra_senha_nem_usuario() {
        let config = ConfigEmail::de_variaveis(ambiente(&COMPLETO), None).expect("configurado");
        let texto = format!("{config:?}");
        assert!(
            !texto.contains("segredo-de-teste") && !texto.contains("conta"),
            "{texto}"
        );
    }

    #[test]
    fn mensagem_de_redefinicao_segue_o_texto_do_django() {
        let mensagem =
            mensagem_redefinicao("Maria", "https://exemplo.test/redefinir-senha#segredo=abc");
        assert_eq!(mensagem.assunto, "Redefinição de senha do AgriOn");
        assert!(mensagem.corpo.starts_with(
            "Olá, Maria.\n\nPara escolher uma senha nova, abra o link abaixo em até 10 minutos."
        ));
        assert!(
            mensagem
                .corpo
                .contains("\n\nhttps://exemplo.test/redefinir-senha#segredo=abc\n\n")
        );
        assert!(
            mensagem
                .corpo
                .ends_with("sua senha atual continua valendo.")
        );
    }

    #[test]
    fn aviso_de_troca_segue_o_texto_do_django() {
        let mensagem = mensagem_aviso_de_troca("Maria");
        assert_eq!(mensagem.assunto, "Sua senha do AgriOn foi alterada");
        assert_eq!(
            mensagem.corpo,
            "Olá, Maria.\n\nA senha da sua conta foi alterada. Se não foi você, avise o administrador da sua empresa."
        );
    }

    #[tokio::test]
    async fn destinatario_invalido_falha_antes_de_abrir_conexao() {
        let config =
            ConfigEmail::de_variaveis(ambiente(&COMPLETO), Some("teste")).expect("configurado");
        let mensagem = mensagem_aviso_de_troca("Maria");
        assert_eq!(
            enviar(&config, "nao-e-email", &mensagem).await,
            Err(ErroEnvio::Endereco)
        );
    }

    #[tokio::test]
    async fn servidor_fora_do_ar_responde_transporte_sem_texto_da_biblioteca() {
        // Porta 1 local: nada escuta, a conexão recusa. O erro sai só como o tipo.
        let mut pares = COMPLETO.to_vec();
        pares.push(("PHATI_EMAIL_PORTA", "1"));
        pares.push(("PHATI_EMAIL_HOST", "127.0.0.1"));
        let config =
            ConfigEmail::de_variaveis(ambiente(&pares), Some("teste")).expect("configurado");
        let resultado = enviar(
            &config,
            "maria@exemplo.test",
            &mensagem_aviso_de_troca("Maria"),
        )
        .await;
        assert_eq!(resultado, Err(ErroEnvio::Transporte));
        assert_eq!(ErroEnvio::Transporte.nome(), "transporte");
    }
}
