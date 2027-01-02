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

/// Modelo fechado de e-mail (021 R15, A10): só estes quatro existem. `nome` é o que sai no log, igual ao de antes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Modelo {
    Redefinicao,
    AvisoDeTroca,
    CriacaoDeSenha,
    Convite,
}

impl Modelo {
    pub fn nome(self) -> &'static str {
        match self {
            Self::Redefinicao => "redefinicao",
            Self::AvisoDeTroca => "aviso_de_troca",
            Self::CriacaoDeSenha => "criacao",
            Self::Convite => "convite",
        }
    }
}

/// Mensagem pronta para envio. Os campos são privados: só os quatro construtores abaixo a montam.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mensagem {
    modelo: Modelo,
    assunto: String,
    corpo: String,
}

impl Mensagem {
    pub fn modelo(&self) -> Modelo {
        self.modelo
    }

    pub fn assunto(&self) -> &str {
        &self.assunto
    }

    pub fn corpo(&self) -> &str {
        &self.corpo
    }
}

/// Link de redefinição: mesmo assunto e corpo de `enviar_link_de_redefinicao` do Django.
pub fn mensagem_redefinicao(nome: &str, link: &str) -> Mensagem {
    Mensagem {
        modelo: Modelo::Redefinicao,
        assunto: "Redefinição de senha do AgriOn".to_owned(),
        corpo: format!(
            "Olá, {nome}.\n\nPara escolher uma senha nova, abra o link abaixo em até 10 minutos. Ele só funciona uma vez.\n\n{link}\n\n\
             Se você pediu mais de um link, use o mais recente. Se você não pediu isso, ignore esta mensagem; sua senha atual continua valendo."
        ),
    }
}

/// Link de criar a senha da conta nova (convite por CPF novo e titular de empresa): 24 h, uso único. Substitui a senha
/// temporária do Django (`enviar_senha_temporaria`, `identidade/email.py:60-67`); quem convida não vê mais a senha.
pub fn mensagem_criacao_de_senha(nome: &str, link: &str) -> Mensagem {
    Mensagem {
        modelo: Modelo::CriacaoDeSenha,
        assunto: "Seu acesso ao AgriOn".to_owned(),
        corpo: format!(
            "Olá, {nome}.\n\nVocê tem acesso ao AgriOn. Para criar sua senha, abra o link abaixo em até 24 horas. Ele só funciona uma vez.\n\n{link}\n\nSe você não esperava este acesso, ignore esta mensagem."
        ),
    }
}

/// Endereço de e-mail aceito: até 254 caracteres, forma de `Address` (parte local) e domínio como o `validate_email` do
/// Django 6.1 (`django/core/validators.py`, `domain_regex`): ao menos dois rótulos, e o último (TLD) com 2 a 63 caracteres,
/// letras, dígitos ou hífen, sem hífen no fim. Medido com `validate_email` do Django 6.1.3: `a@b` e `a@b.c` recusados.
pub fn endereco_valido(texto: &str) -> bool {
    texto.chars().count() <= 254
        && texto.parse::<lettre::Address>().is_ok()
        && dominio_como_django(texto)
}

fn dominio_como_django(texto: &str) -> bool {
    let Some((_, dominio)) = texto.rsplit_once('@') else {
        return false;
    };
    let Some((rotulos, tld)) = dominio.rsplit_once('.') else {
        return false;
    };
    let tld_ok = (2..=63).contains(&tld.len())
        && !tld.ends_with('-')
        && tld.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
    tld_ok
        && rotulos.split('.').all(|rotulo| {
            let bytes = rotulo.as_bytes();
            !bytes.is_empty()
                && bytes.len() <= 63
                && bytes[0] != b'-'
                && bytes[bytes.len() - 1] != b'-'
                && bytes
                    .iter()
                    .all(|b| b.is_ascii_alphanumeric() || *b == b'-')
        })
}

/// Aviso de troca: mesmo texto de `enviar_aviso_de_troca` do Django.
pub fn mensagem_aviso_de_troca(nome: &str) -> Mensagem {
    Mensagem {
        modelo: Modelo::AvisoDeTroca,
        assunto: "Sua senha do AgriOn foi alterada".to_owned(),
        corpo: format!(
            "Olá, {nome}.\n\nA senha da sua conta foi alterada. Se não foi você, avise o administrador da sua empresa."
        ),
    }
}

/// Convite de CPF que já existe (Django `enviar_aviso_de_convite`, `identidade/email.py:90-100`): sem segredo e sem link de
/// ação, porque o aceite é dentro do sistema, com a conta autenticada. A validade vem formatada pelo banco (`DD/MM/AAAA`).
pub fn mensagem_convite(
    nome: &str,
    empresa: &str,
    cargo: &str,
    url_base: &str,
    validade: &str,
) -> Mensagem {
    Mensagem {
        modelo: Modelo::Convite,
        assunto: "Você recebeu um convite no AgriOn".to_owned(),
        corpo: format!(
            "Olá, {nome}.\n\nA empresa {empresa} convidou você para participar com o cargo {cargo}. Entre no AgriOn em {url_base} para aceitar ou recusar. O convite vale até {validade}. Se você não conhece essa empresa, recuse o convite."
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
        .subject(mensagem.assunto())
        .body(mensagem.corpo().to_owned())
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

/// Par (configuração, destinatário) para enviar, ou o motivo de não enviar. Função pura, para o teste.
fn destino_do_envio<'a>(
    config: Option<&'a ConfigEmail>,
    destinatario: Option<&str>,
) -> Result<(&'a ConfigEmail, String), &'static str> {
    let destinatario = destinatario.ok_or("sem_email")?;
    let config = config.ok_or("envio_nao_configurado")?;
    Ok((config, destinatario.to_owned()))
}

/// E-mail depois do commit e fora da resposta (criar empresa e convidar). Sem destinatário ou sem configuração só vai
/// para o log, com o motivo; falha do envio também só vai para o log, com o tipo do erro (sem endereço nem link).
/// `pessoa` é sempre o destinatário, nunca quem pediu. O modelo vem da própria mensagem (`Mensagem::modelo`).
pub fn enviar_depois_do_commit(
    config: Option<&ConfigEmail>,
    destinatario: Option<&str>,
    mensagem: Mensagem,
    pessoa: i64,
) {
    let modelo = mensagem.modelo().nome();
    let (config, destinatario) = match destino_do_envio(config, destinatario) {
        Ok(par) => par,
        Err(motivo) => {
            tracing::warn!(
                evento = "email_nao_enviado",
                modelo = modelo,
                motivo = motivo
            );
            return;
        }
    };
    let config = config.clone();
    tokio::spawn(async move {
        if let Err(erro) = enviar(&config, &destinatario, &mensagem).await {
            tracing::warn!(
                evento = "email_falhou",
                modelo = modelo,
                motivo = erro.nome(),
                pessoa = pessoa
            );
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn config_de_teste() -> ConfigEmail {
        ConfigEmail {
            host: "smtp.exemplo.test".to_owned(),
            porta: PORTA_PADRAO,
            usuario: "usuario-sintetico".to_owned(),
            senha: "teste".to_owned(),
            prazo: Duration::from_secs(PRAZO_PADRAO_SEGUNDOS),
            remetente: "remetente@exemplo.test".to_owned(),
            tls_obrigatorio: true,
        }
    }

    #[test]
    fn sem_destinatario_ou_sem_configuracao_nao_envia_e_diz_o_motivo() {
        let config = config_de_teste();
        assert_eq!(
            destino_do_envio(Some(&config), None).map(|(_, d)| d),
            Err("sem_email")
        );
        assert_eq!(
            destino_do_envio(None, Some("pessoa@exemplo.test")).map(|(_, d)| d),
            Err("envio_nao_configurado")
        );
        // Sem os dois, o destinatário ausente vence (ordem de `convidar`).
        assert_eq!(
            destino_do_envio(None, None).map(|(_, d)| d),
            Err("sem_email")
        );
    }

    #[test]
    fn com_destinatario_e_configuracao_envia_para_o_destinatario() {
        let config = config_de_teste();
        let (_, destino) =
            destino_do_envio(Some(&config), Some("pessoa@exemplo.test")).expect("envia");
        assert_eq!(destino, "pessoa@exemplo.test");
    }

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

    #[test]
    fn mensagem_de_convite_segue_o_texto_do_django() {
        let mensagem = mensagem_convite(
            "Maria",
            "Empresa Sintetica",
            "Técnico",
            "https://exemplo.test",
            "10/01/2027",
        );
        assert_eq!(mensagem.assunto, "Você recebeu um convite no AgriOn");
        assert_eq!(
            mensagem.corpo,
            "Olá, Maria.\n\nA empresa Empresa Sintetica convidou você para participar com o cargo Técnico. Entre no AgriOn em https://exemplo.test para aceitar ou recusar. O convite vale até 10/01/2027. Se você não conhece essa empresa, recuse o convite."
        );
    }

    // Link de criar senha: 24 h, uso único, sem senha no texto (quem convida não a vê, e ela nunca sai por e-mail).
    #[test]
    fn mensagem_de_criacao_de_senha_leva_o_link_por_24_horas_e_nenhuma_senha() {
        let mensagem =
            mensagem_criacao_de_senha("Maria", "https://exemplo.test/redefinir-senha#segredo=abc");
        assert_eq!(mensagem.assunto, "Seu acesso ao AgriOn");
        assert!(mensagem.corpo.starts_with(
            "Olá, Maria.\n\nVocê tem acesso ao AgriOn. Para criar sua senha, abra o link abaixo em até 24 horas."
        ));
        assert!(
            mensagem
                .corpo
                .contains("\n\nhttps://exemplo.test/redefinir-senha#segredo=abc\n\n")
        );
        assert!(!mensagem.corpo.contains("senha temporária"));
    }

    #[test]
    fn endereco_como_o_validate_email_do_django() {
        // Casos medidos com `django.core.validators.validate_email` (Django 6.1.3).
        for (texto, esperado) in [
            ("maria@exemplo.test", true),
            ("a@b", false),
            ("a@b.c", false),
            (" admin@exemplo.test ", false),
            ("a@-b.com", false),
            ("a@b..com", false),
            ("a@b.com.", false),
        ] {
            assert_eq!(endereco_valido(texto), esperado, "{texto:?}");
        }
    }

    #[test]
    fn endereco_aceita_forma_comum_e_recusa_malformado() {
        assert!(endereco_valido("maria@exemplo.test"));
        assert!(!endereco_valido("nao-e-email"));
        assert!(!endereco_valido(""));
        assert!(!endereco_valido("a b@exemplo.test"));
    }

    #[test]
    fn endereco_no_limite_de_254_passa_e_255_e_recusado() {
        // 64 + "@" + 189 = 254 caracteres; 255 com um caractere a mais no domínio.
        let local = "u".repeat(64);
        let dominio_254 = format!("{}.{}.{}", "a".repeat(63), "b".repeat(63), "c".repeat(61));
        let no_limite = format!("{local}@{dominio_254}");
        assert_eq!(no_limite.chars().count(), 254);
        assert!(endereco_valido(&no_limite));
        let acima = format!("{no_limite}c");
        assert_eq!(acima.chars().count(), 255);
        assert!(!endereco_valido(&acima));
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

    // Modelos fechados (021 R15, A10): o `match` sem `_` faz um quinto modelo quebrar a compilação deste teste e o de `nome`.
    #[test]
    fn modelos_de_email_sao_quatro_e_cada_construtor_leva_o_seu() {
        fn nome_esperado(modelo: Modelo) -> &'static str {
            match modelo {
                Modelo::Redefinicao => "redefinicao",
                Modelo::AvisoDeTroca => "aviso_de_troca",
                Modelo::CriacaoDeSenha => "criacao",
                Modelo::Convite => "convite",
            }
        }
        let todos = [
            (
                mensagem_redefinicao("Maria", "https://exemplo.test"),
                Modelo::Redefinicao,
            ),
            (mensagem_aviso_de_troca("Maria"), Modelo::AvisoDeTroca),
            (
                mensagem_criacao_de_senha("Maria", "https://exemplo.test"),
                Modelo::CriacaoDeSenha,
            ),
            (
                mensagem_convite(
                    "Maria",
                    "Empresa",
                    "Técnico",
                    "https://exemplo.test",
                    "10/01/2027",
                ),
                Modelo::Convite,
            ),
        ];
        assert_eq!(todos.len(), 4);
        for (mensagem, esperado) in todos {
            assert_eq!(mensagem.modelo(), esperado);
            assert_eq!(mensagem.modelo().nome(), nome_esperado(esperado));
        }
    }
}
