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

/// Redige CPF (11 dígitos ou formato pontuado) e pares `chave=valor` de campos sensíveis.
pub fn redigir_texto(texto: &str) -> String {
    let texto = redigir_cpfs(texto.as_bytes());
    let texto = String::from_utf8(texto).expect("redação preserva UTF-8");
    redigir_pares_sensiveis(&texto)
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

// Chave sensível (com ou sem aspas, como em JSON) seguida de `=` ou `:`: devolve onde o valor começa.
fn inicio_do_valor_sensivel(bytes: &[u8], i: usize) -> Option<usize> {
    let mut j = chave_sensivel_em(bytes, i)?;
    if bytes.get(j).is_some_and(|b| matches!(b, b'"' | b'\'')) {
        j += 1;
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

// Redige o valor a partir de `inicio` e devolve o índice logo depois dele. Esquema de autorização
// (`Bearer <token>`, `Basic <token>`) sai junto com o token, para não sobrar credencial em claro.
fn redigir_valor_apos_chave(bytes: &[u8], inicio: usize, saida: &mut Vec<u8>) -> usize {
    if let Some(&aspas) = bytes.get(inicio).filter(|b| matches!(b, b'"' | b'\'')) {
        saida.push(aspas);
        saida.extend_from_slice(MARCADOR.as_bytes());
        let fim = fim_do_valor_entre_aspas(bytes, inicio + 1, aspas);
        if fim < bytes.len() {
            saida.push(aspas);
            return fim + 1;
        }
        return bytes.len();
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
        let texto = redigir_texto("authorization: Bearer tok-sintetico-123");
        assert!(!texto.contains("tok-sintetico-123"), "vazou: {texto}");
        assert!(!texto.contains("Bearer"), "esquema preservado: {texto}");
    }

    #[test]
    fn campo_comum_e_cpf_continuam_como_antes() {
        assert_eq!(redigir_texto("resultado=falha"), "resultado=falha");
        let texto = redigir_texto("cpf 52998224725 recusado");
        assert!(!texto.contains("52998224725"), "CPF vazou: {texto}");
    }
}
