//! Camada global de `tracing` (spec 020, R29/T2.13): redige CPF, senha, token, cookie e chave
//! antes de formatar e escrever o log. A decisão da Fase 0 está no `plan.md` §Decisão.

use std::fmt::{self, Write as _};
use std::io;
use std::sync::Mutex;
use tracing::{
    Event, Subscriber,
    field::{Field, Visit},
};
use tracing_subscriber::{
    EnvFilter, Registry,
    layer::{Context, Layer, SubscriberExt},
    util::{SubscriberInitExt, TryInitError},
};

pub const MARCADOR: &str = "[REDACTED]";

const PALAVRAS_SENSIVEIS: &[&str] = &[
    "cpf",
    "senha",
    "password",
    "token",
    "cookie",
    "chave",
    "secret",
    "authorization",
];

/// Campo com nome sensível nunca é formatado: o valor inteiro vira marcador.
pub fn campo_sensivel(campo: &str) -> bool {
    let normalizado = campo.to_ascii_lowercase();
    PALAVRAS_SENSIVEIS
        .iter()
        .any(|palavra| normalizado.contains(palavra))
}

/// Redige o valor de um campo pelo nome e também padrões sensíveis soltos no texto.
pub fn redigir_valor(campo: &str, valor: &str) -> String {
    if campo_sensivel(campo) {
        MARCADOR.to_owned()
    } else {
        redigir_texto(valor)
    }
}

/// Redige pares `chave=valor` de campos sensíveis primeiro e depois os CPFs restantes.
pub fn redigir_texto(texto: &str) -> String {
    let texto = redigir_pares_sensiveis(texto);
    let texto = redigir_cpfs(texto.as_bytes());
    String::from_utf8(texto).expect("redação preserva UTF-8")
}

fn redigir_cpfs(bytes: &[u8]) -> Vec<u8> {
    let mut saida = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            if cpf_pontuado_em(bytes, i) {
                saida.extend_from_slice(MARCADOR.as_bytes());
                i += 14;
                continue;
            }
            let inicio = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            let antes_digito = inicio > 0 && bytes[inicio - 1].is_ascii_digit();
            let depois_digito = i < bytes.len() && bytes[i].is_ascii_digit();
            if i - inicio == 11 && !antes_digito && !depois_digito {
                saida.extend_from_slice(MARCADOR.as_bytes());
            } else {
                saida.extend_from_slice(&bytes[inicio..i]);
            }
            continue;
        }
        saida.push(bytes[i]);
        i += 1;
    }
    saida
}

fn cpf_pontuado_em(bytes: &[u8], i: usize) -> bool {
    if i + 14 > bytes.len() {
        return false;
    }
    let antes_ok = i == 0 || !bytes[i - 1].is_ascii_digit();
    let depois_ok = i + 14 >= bytes.len() || !bytes[i + 14].is_ascii_digit();
    antes_ok
        && depois_ok
        && bytes[i..i + 3].iter().all(u8::is_ascii_digit)
        && bytes[i + 3] == b'.'
        && bytes[i + 4..i + 7].iter().all(u8::is_ascii_digit)
        && bytes[i + 7] == b'.'
        && bytes[i + 8..i + 11].iter().all(u8::is_ascii_digit)
        && bytes[i + 11] == b'-'
        && bytes[i + 12..i + 14].iter().all(u8::is_ascii_digit)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Aspas {
    Normal(u8),
    // Formato Debug de string JSON: aspas escapadas por barra invertida (`\"`).
    Escapada(u8),
}

// Reconhece aspas normais (`"`/`'`) ou escapadas (`\"`/`\'`) no início do token.
fn aspas_em(bytes: &[u8], j: usize) -> Option<(Aspas, usize)> {
    match bytes.get(j).copied() {
        Some(b'"') => Some((Aspas::Normal(b'"'), j + 1)),
        Some(b'\'') => Some((Aspas::Normal(b'\''), j + 1)),
        Some(b'\\') => match bytes.get(j + 1).copied() {
            Some(b'"') => Some((Aspas::Escapada(b'"'), j + 2)),
            Some(b'\'') => Some((Aspas::Escapada(b'\''), j + 2)),
            _ => None,
        },
        _ => None,
    }
}

// Chave sensível (com ou sem aspas, como em JSON) seguida de `=` ou `:`: devolve onde o valor começa.
fn inicio_do_valor_sensivel(bytes: &[u8], i: usize) -> Option<usize> {
    let mut j = chave_sensivel_em(bytes, i)?;
    if let Some((_, depois)) = aspas_em(bytes, j) {
        j = depois;
    }
    j = pular_espacos(bytes, j);
    if bytes.get(j).is_some_and(|b| matches!(b, b'=' | b':')) {
        Some(pular_espacos(bytes, j + 1))
    } else {
        None
    }
}

fn pular_espacos(bytes: &[u8], mut j: usize) -> usize {
    while j < bytes.len() && bytes[j].is_ascii_whitespace() {
        j += 1;
    }
    j
}

fn fim_de_token(bytes: &[u8], mut j: usize) -> usize {
    while j < bytes.len()
        && !matches!(
            bytes[j],
            b' ' | b'\t' | b'\n' | b'\r' | b',' | b';' | b'&' | b'}' | b']'
        )
    {
        j += 1;
    }
    j
}

// Valor entre aspas: `\` pula o próximo byte, então aspa escapada não encerra o valor cedo.
fn fim_do_valor_entre_aspas(bytes: &[u8], mut j: usize, aspas: u8) -> usize {
    while j < bytes.len() {
        if bytes[j] == b'\\' {
            j += 2;
            continue;
        }
        if bytes[j] == aspas {
            return j;
        }
        j += 1;
    }
    bytes.len()
}

// Valor entre aspas escapadas do Debug de string JSON: procura o `\"` de fechamento
// desescapando as sequências do Debug para respeitar aspas internas e barras pares.
fn fim_do_valor_entre_aspas_escapadas(bytes: &[u8], mut j: usize, aspas: u8) -> usize {
    let mut barras = 0usize;
    while j < bytes.len() {
        if bytes[j] == b'\\' {
            if j + 1 >= bytes.len() {
                return bytes.len();
            }
            let proximo = bytes[j + 1];
            if proximo == b'\\' {
                barras += 1;
                j += 2;
                continue;
            }
            if proximo == aspas {
                if barras.is_multiple_of(2) {
                    return j;
                }
                barras = 0;
                j += 2;
                continue;
            }
            barras = 0;
            j += 2;
            continue;
        }
        barras = 0;
        j += 1;
    }
    bytes.len()
}

// Redige o valor a partir de `inicio` e devolve o índice logo depois dele. Esquema de autorização
// (`Bearer <token>`, `Basic <token>`) sai junto com o token, para não sobrar credencial em claro.
fn redigir_valor_apos_chave(bytes: &[u8], inicio: usize, saida: &mut Vec<u8>) -> usize {
    if let Some((delimitador, depois)) = aspas_em(bytes, inicio) {
        match delimitador {
            Aspas::Normal(aspas) => {
                saida.push(aspas);
                saida.extend_from_slice(MARCADOR.as_bytes());
                let fim = fim_do_valor_entre_aspas(bytes, depois, aspas);
                if fim < bytes.len() {
                    saida.push(aspas);
                    return fim + 1;
                }
                return bytes.len();
            }
            Aspas::Escapada(aspas) => {
                saida.push(b'\\');
                saida.push(aspas);
                saida.extend_from_slice(MARCADOR.as_bytes());
                let fim = fim_do_valor_entre_aspas_escapadas(bytes, depois, aspas);
                if fim < bytes.len() {
                    saida.push(b'\\');
                    saida.push(aspas);
                    return fim + 2;
                }
                return bytes.len();
            }
        }
    }
    let mut fim = fim_de_token(bytes, inicio);
    if fim < bytes.len()
        && bytes[fim] == b' '
        && bytes[inicio..fim].iter().all(u8::is_ascii_alphabetic)
    {
        let fim_token = fim_de_token(bytes, fim + 1);
        if fim_token > fim + 1 {
            fim = fim_token;
        }
    }
    saida.extend_from_slice(MARCADOR.as_bytes());
    fim
}

fn redigir_pares_sensiveis(texto: &str) -> String {
    let bytes = texto.as_bytes();
    let mut saida = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match inicio_do_valor_sensivel(bytes, i) {
            Some(inicio_valor) => {
                saida.extend_from_slice(&bytes[i..inicio_valor]);
                i = redigir_valor_apos_chave(bytes, inicio_valor, &mut saida);
            }
            None => {
                saida.push(bytes[i]);
                i += 1;
            }
        }
    }
    String::from_utf8(saida).expect("redação preserva UTF-8")
}

fn chave_sensivel_em(bytes: &[u8], i: usize) -> Option<usize> {
    if i > 0 && (bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_') {
        return None;
    }
    if !(bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
        return None;
    }
    let mut fim = i;
    while fim < bytes.len() && (bytes[fim].is_ascii_alphanumeric() || bytes[fim] == b'_') {
        fim += 1;
    }
    let palavra = std::str::from_utf8(&bytes[i..fim])
        .ok()?
        .to_ascii_lowercase();
    PALAVRAS_SENSIVEIS
        .iter()
        .any(|chave| palavra.contains(chave))
        .then_some(fim)
}

#[derive(Default)]
struct CamposRedigidos {
    campos: Vec<(String, String)>,
}

impl Visit for CamposRedigidos {
    fn record_str(&mut self, field: &Field, value: &str) {
        self.campos
            .push((field.name().to_owned(), redigir_valor(field.name(), value)));
    }

    fn record_debug(&mut self, field: &Field, value: &dyn fmt::Debug) {
        let redigido = if campo_sensivel(field.name()) {
            MARCADOR.to_owned()
        } else {
            redigir_texto(&format!("{value:?}"))
        };
        self.campos.push((field.name().to_owned(), redigido));
    }
}

/// Camada de `tracing` que redige os campos antes de formatar a linha e escrever na saída.
pub struct CamadaRedacao<W: io::Write + Send + 'static> {
    saida: Mutex<W>,
}

impl<W: io::Write + Send + 'static> CamadaRedacao<W> {
    pub fn new(saida: W) -> Self {
        Self {
            saida: Mutex::new(saida),
        }
    }
}

impl<S, W> Layer<S> for CamadaRedacao<W>
where
    S: Subscriber,
    W: io::Write + Send + 'static,
{
    fn on_event(&self, event: &Event<'_>, _ctx: Context<'_, S>) {
        let mut visitante = CamposRedigidos::default();
        event.record(&mut visitante);
        let mut linha = String::new();
        let _ = write!(
            linha,
            "{} {}:",
            event.metadata().level(),
            event.metadata().target()
        );
        for (chave, valor) in visitante.campos {
            let _ = write!(linha, " {chave}={valor}");
        }
        linha.push('\n');
        if let Ok(mut saida) = self.saida.lock() {
            let _ = saida.write_all(linha.as_bytes());
        }
    }
}

/// Instala o filtro e a camada global no binário; em caso de erro de filtro usa `info`.
pub fn instalar_log_global() -> Result<(), TryInitError> {
    let filtro = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    Registry::default()
        .with(filtro)
        .with(CamadaRedacao::new(io::stdout()))
        .try_init()
}

/// Mesma instalação global apontando para uma saída capturável (usada nos testes do log real).
pub fn instalar_log_com_saida<W>(filtro: &str, saida: W) -> Result<(), TryInitError>
where
    W: io::Write + Send + 'static,
{
    Registry::default()
        .with(EnvFilter::new(filtro))
        .with(CamadaRedacao::new(saida))
        .try_init()
}

#[cfg(test)]
mod testes {
    use super::{MARCADOR, redigir_texto};

    #[test]
    fn chave_sensivel_entre_aspas_json_e_redigida() {
        let texto = redigir_texto(r#"{"password": "abc123-sintetico"}"#);
        assert!(!texto.contains("abc123-sintetico"), "vazou: {texto}");
        assert!(texto.contains(MARCADOR), "sem marcador: {texto}");
    }

    #[test]
    fn valor_entre_aspas_com_aspa_escapada_nao_vaza_a_cauda() {
        let texto = redigir_texto(r#"{"senha": "x\"y-cauda-sintetica"}"#);
        assert!(!texto.contains("cauda-sintetica"), "vazou: {texto}");
        assert!(!texto.contains("x\\\""), "valor parcial: {texto}");
    }

    #[test]
    fn authorization_bearer_remove_o_token_inteiro() {
        // O token sintético é montado em tempo de execução para não virar literal de segredo no código.
        let token = ["tok-sintetico", "-123"].concat();
        let texto = redigir_texto(&format!("authorization: Bearer {token}"));
        assert!(!texto.contains(&token), "vazou: {texto}");
        assert!(!texto.contains("Bearer"), "esquema preservado: {texto}");
    }

    #[test]
    fn campo_comum_e_cpf_continuam_como_antes() {
        assert_eq!(redigir_texto("resultado=falha"), "resultado=falha");
        let texto = redigir_texto("cpf 52998224725 recusado");
        assert!(!texto.contains("52998224725"), "CPF vazou: {texto}");
    }

    #[test]
    fn valor_entre_aspas_sem_fechamento_consome_ate_o_fim() {
        let texto = redigir_texto("senha=\"segredo-sintetico-sem-fim");
        assert!(
            !texto.contains("segredo-sintetico-sem-fim"),
            "vazou: {texto}"
        );
        assert!(texto.starts_with("senha=\"[REDACTED]"), "texto: {texto}");
    }

    #[test]
    fn esquema_sem_token_depois_nao_consome_alem_do_marcador() {
        let texto = redigir_texto("authorization: Bearer ");
        assert_eq!(texto, "authorization: [REDACTED] ");
    }

    fn coletar(evento: impl FnOnce()) -> String {
        use std::{
            io::Write,
            sync::{Arc, Mutex},
        };
        use tracing_subscriber::{Registry, layer::SubscriberExt};

        #[derive(Clone)]
        struct Coletor(Arc<Mutex<Vec<u8>>>);
        impl Write for Coletor {
            fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(bytes);
                Ok(bytes.len())
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let coletor = Coletor(Arc::new(Mutex::new(Vec::new())));
        let assinante = Registry::default().with(super::CamadaRedacao::new(coletor.clone()));
        tracing::subscriber::with_default(assinante, evento);
        coletor.clone().flush().unwrap();
        String::from_utf8(coletor.0.lock().unwrap().clone()).unwrap()
    }

    #[test]
    fn senha_com_cpf_e_cauda_e_redigida_inteira() {
        let sem_aspas = redigir_texto("senha=52998224725-cauda-sintetica");
        assert_eq!(sem_aspas, "senha=[REDACTED]", "texto: {sem_aspas}");
        let chave = "senha";
        let valor = "52998224725-cauda-sintetica";
        let com_aspas = redigir_texto(&format!("{chave}=\"{valor}\""));
        assert_eq!(
            com_aspas,
            format!("{chave}=\"{MARCADOR}\""),
            "texto: {com_aspas}"
        );
        let cpf_sem_chave = redigir_texto("cpf 52998224725 recusado");
        assert!(!cpf_sem_chave.contains("52998224725"));
    }

    #[test]
    fn debug_de_json_com_aspas_escapadas_oculta_o_valor_inteiro_com_espacos() {
        let json = r#"{"password": "senha sintetica com espacos", "cpf": "52998224725"}"#;
        let debug = format!("{json:?}");
        assert!(debug.contains(r#"\"password\""#), "formato: {debug}");
        let texto = redigir_texto(&debug);
        assert!(!texto.contains("senha sintetica"), "senha vazou: {texto}");
        assert!(!texto.contains("com espacos"), "cauda vazou: {texto}");
        assert!(!texto.contains("52998224725"), "CPF vazou: {texto}");
        assert!(
            texto.contains(r#"\"password\": \"[REDACTED]\""#),
            "texto: {texto}"
        );
    }

    #[test]
    fn debug_de_json_com_aspas_internas_escape_de_quebra_e_barra_e_redigido() {
        let json = r#"{"password": "antes\"meio\\fim com espacos"}"#;
        let debug = format!("{json:?}");
        let texto = redigir_texto(&debug);
        assert!(!texto.contains("antes"), "inicio vazou: {texto}");
        assert!(!texto.contains("meio"), "meio vazou: {texto}");
        assert!(!texto.contains("fim"), "fim vazou: {texto}");
        assert!(!texto.contains("com espacos"), "cauda vazou: {texto}");
        assert!(texto.contains(MARCADOR), "sem marcador: {texto}");

        let com_quebra = "{\"password\": \"linha1\nlinha2\"}";
        let debug_quebra = format!("{com_quebra:?}");
        let redigido = redigir_texto(&debug_quebra);
        assert!(!redigido.contains("linha1"), "quebra vazou: {redigido}");
        assert!(!redigido.contains("linha2"), "quebra vazou: {redigido}");
    }

    #[test]
    fn aspas_simples_e_valor_escapado_sem_fechamento_sao_tratados() {
        let chave = "senha";
        let valor = "segredo-sintetico";
        assert_eq!(
            redigir_texto(&format!("{chave}='{valor}'")),
            format!("{chave}='{MARCADOR}'")
        );
        assert_eq!(
            redigir_texto(r"senha=\'segredo-sintetico\'"),
            r"senha=\'[REDACTED]\'"
        );
        let sem_fechamento = redigir_texto(r#"\"password\": \"segredo-sem-fechar"#);
        assert!(!sem_fechamento.contains("segredo-sem-fechar"));
        let escapo_no_fim = redigir_texto(concat!(r#"\"password\": \"segredo"#, "\\"));
        assert!(!escapo_no_fim.contains("segredo"));
        assert_eq!(redigir_texto(r"senha\x=valor"), r"senha\x=valor");
    }

    #[test]
    fn campos_de_texto_e_debug_do_visitante_sao_redigidos() {
        let valor_sintetico = ["senha", "-sintetica"].concat();
        let log = coletar(|| {
            tracing::info!(
                mensagem = "cpf 52998224725",
                senha = valor_sintetico.as_str(),
                "evento de teste"
            );
        });
        assert!(!log.contains("52998224725"), "CPF vazou: {log}");
        assert!(!log.contains("senha-sintetica"), "senha vazou: {log}");
        assert!(log.contains(MARCADOR), "sem marcador: {log}");
        assert!(log.contains("evento de teste"), "evento ausente: {log}");
    }

    #[test]
    fn debug_de_json_no_visitante_nao_vaza_senha_com_aspas_escapadas() {
        let json = r#"{"password": "senha sintetica com espacos"}"#;
        let log = coletar(|| {
            tracing::info!(dados = ?json, "evento json");
        });
        assert!(!log.contains("senha sintetica"), "senha vazou: {log}");
        assert!(!log.contains("com espacos"), "cauda vazou: {log}");
        assert!(log.contains(MARCADOR), "sem marcador: {log}");
        assert!(
            log.contains(r#"\"password\": \"[REDACTED]\""#),
            "texto: {log}"
        );
    }

    #[test]
    fn instalar_log_global_usa_info_quando_filtro_ausente_e_recusa_segunda_instalacao() {
        assert!(super::instalar_log_global().is_ok());
        assert!(super::instalar_log_global().is_err());
    }
}
