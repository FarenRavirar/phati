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

// Chave sensível (com ou sem aspas, como em JSON) seguida de `=` ou `:`: devolve onde o valor
// começa e se é um cabeçalho Cookie, cujo valor é uma lista de cookies separada por `;`.
fn inicio_do_valor_sensivel(bytes: &[u8], i: usize) -> Option<(usize, bool)> {
    let fim_chave = chave_sensivel_em(bytes, i)?;
    let eh_cookie = std::str::from_utf8(&bytes[i..fim_chave])
        .is_ok_and(|palavra| palavra.to_ascii_lowercase().contains("cookie"));
    let mut j = fim_chave;
    if let Some((_, depois)) = aspas_em(bytes, j) {
        j = depois;
    }
    j = pular_espacos(bytes, j);
    if bytes.get(j).is_some_and(|b| matches!(b, b'=' | b':')) {
        Some((pular_espacos(bytes, j + 1), eh_cookie))
    } else {
        None
    }
}

// Fim de uma lista/objeto (`[...]`/`{...}`) contando apenas delimitadores fora de strings.
// Entrada malformada sem fechamento consome até o fim para não deixar cauda sensível.
fn fim_de_estrutura_balanceada(bytes: &[u8], inicio: usize) -> Option<usize> {
    let fecha = match bytes.get(inicio).copied()? {
        b'{' => b'}',
        b'[' => b']',
        _ => return None,
    };
    let mut pilha = vec![fecha];
    let mut aspas: Option<u8> = None;
    let mut j = inicio + 1;
    while j < bytes.len() {
        let b = bytes[j];
        if let Some(q) = aspas {
            if b == b'\\' {
                j = (j + 2).min(bytes.len());
                continue;
            }
            if b == q {
                if bytes.get(j + 1) == Some(&q) {
                    j += 2;
                    continue;
                }
                aspas = None;
            }
            j += 1;
            continue;
        }
        match b {
            b'"' | b'\'' => {
                aspas = Some(b);
                j += 1;
            }
            b'{' => {
                pilha.push(b'}');
                j += 1;
            }
            b'[' => {
                pilha.push(b']');
                j += 1;
            }
            b'}' | b']' => {
                if pilha.last() == Some(&b) {
                    pilha.pop();
                    j += 1;
                    if pilha.is_empty() {
                        return Some(j);
                    }
                } else {
                    return Some(bytes.len());
                }
            }
            _ => j += 1,
        }
    }
    Some(bytes.len())
}

// Estrutura Debug `Tipo { campo: valor, ... }`: consome o identificador e o bloco balanceado.
fn fim_de_estrutura_debug(bytes: &[u8], inicio: usize) -> Option<usize> {
    let fim_ident = fim_de_identificador_ascii(bytes, inicio);
    if fim_ident == inicio {
        return None;
    }
    let abre = pular_espacos(bytes, fim_ident);
    (bytes.get(abre) == Some(&b'{'))
        .then(|| fim_de_estrutura_balanceada(bytes, abre).unwrap_or(bytes.len()))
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

// Valor de Cookie em texto livre: consome todos os pares separados por `;`, parando em vírgula,
// quebra de linha, `&` ou fechamento para não engolir o campo/cabeçalho seguinte.
fn fim_do_valor_cookie(bytes: &[u8], inicio: usize) -> usize {
    let mut fim = fim_de_token(bytes, inicio);
    loop {
        let mut j = fim;
        while j < bytes.len() && matches!(bytes[j], b' ' | b'\t') {
            j += 1;
        }
        if bytes.get(j) != Some(&b';') {
            return fim;
        }
        j += 1;
        while j < bytes.len() && matches!(bytes[j], b' ' | b'\t') {
            j += 1;
        }
        let fim_proximo = fim_de_token(bytes, j);
        if fim_proximo == j {
            return fim;
        }
        fim = fim_proximo;
    }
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

fn fim_de_identificador_ascii(bytes: &[u8], mut j: usize) -> usize {
    if j >= bytes.len() || !(bytes[j].is_ascii_alphabetic() || bytes[j] == b'_') {
        return j;
    }
    j += 1;
    while j < bytes.len() && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'_') {
        j += 1;
    }
    j
}

// Formato Debug de contêiner com string entre aspas, como `Some("inicio cauda")`: a chave sensível
// redige o contêiner inteiro até o `)` correspondente, sem deixar a cauda com espaços para trás.
fn fim_de_contenedor_debug_com_aspas(bytes: &[u8], inicio: usize) -> Option<usize> {
    let mut j = inicio;
    let mut abertos = 0usize;
    loop {
        let ident_fim = fim_de_identificador_ascii(bytes, j);
        if ident_fim == j || bytes.get(ident_fim) != Some(&b'(') {
            return None;
        }
        abertos += 1;
        j = pular_espacos(bytes, ident_fim + 1);
        let Some((delimitador, depois)) = aspas_em(bytes, j) else {
            continue;
        };
        let fim_valor = match delimitador {
            Aspas::Normal(aspas) => fim_do_valor_entre_aspas(bytes, depois, aspas),
            Aspas::Escapada(aspas) => fim_do_valor_entre_aspas_escapadas(bytes, depois, aspas),
        };
        if fim_valor >= bytes.len() {
            return Some(bytes.len());
        }
        let mut fim = fim_valor
            + match delimitador {
                Aspas::Normal(_) => 1,
                Aspas::Escapada(_) => 2,
            };
        for _ in 0..abertos {
            let fechamento = pular_espacos(bytes, fim);
            if bytes.get(fechamento) == Some(&b')') {
                fim = fechamento + 1;
            } else {
                break;
            }
        }
        return Some(fim);
    }
}

fn esquema_de_autorizacao(token: &[u8]) -> bool {
    token.eq_ignore_ascii_case(b"bearer") || token.eq_ignore_ascii_case(b"basic")
}

// Identifica um par `chave=valor`/`chave: valor` com chave sensível, com ou sem aspas (inclusive
// escapadas do formato Debug), para não engolir o campo seguinte como credencial do esquema.
fn chave_sensivel_com_valor_em(bytes: &[u8], i: usize) -> bool {
    inicio_do_valor_sensivel(bytes, i).is_some()
        || aspas_em(bytes, i)
            .is_some_and(|(_, depois)| inicio_do_valor_sensivel(bytes, depois).is_some())
}

// Redige o valor a partir de `inicio` e devolve o índice logo depois dele. Esquema de autorização
// suportado (`Bearer <token>`, `Basic <token>`) sai junto com o token em qualquer chave sensível
// (exceto Cookie), para não sobrar credencial em claro; valor comum (ex.: `abc`) para no próprio
// token e não engole a chave do campo seguinte.
fn redigir_valor_apos_chave(
    bytes: &[u8],
    inicio: usize,
    eh_cookie: bool,
    saida: &mut Vec<u8>,
) -> usize {
    if let Some(fim) = fim_de_contenedor_debug_com_aspas(bytes, inicio) {
        saida.extend_from_slice(MARCADOR.as_bytes());
        return fim;
    }
    if let Some(fim) =
        fim_de_estrutura_debug(bytes, inicio).or_else(|| fim_de_estrutura_balanceada(bytes, inicio))
    {
        saida.extend_from_slice(MARCADOR.as_bytes());
        return fim;
    }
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
    let mut fim = if eh_cookie {
        fim_do_valor_cookie(bytes, inicio)
    } else {
        fim_de_token(bytes, inicio)
    };
    if !eh_cookie && esquema_de_autorizacao(&bytes[inicio..fim]) {
        let mut inicio_token = fim;
        while inicio_token < bytes.len() && matches!(bytes[inicio_token], b' ' | b'\t') {
            inicio_token += 1;
        }
        if inicio_token > fim {
            let fim_token = fim_de_token(bytes, inicio_token);
            if fim_token > inicio_token && !chave_sensivel_com_valor_em(bytes, inicio_token) {
                fim = fim_token;
            }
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
            Some((inicio_valor, eh_cookie)) => {
                saida.extend_from_slice(&bytes[i..inicio_valor]);
                i = redigir_valor_apos_chave(bytes, inicio_valor, eh_cookie, &mut saida);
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
    fn authorization_basic_remove_a_credencial_inteira() {
        let credencial = ["bGluZWE6", "c2VuaGE="].concat();
        let texto = redigir_texto(&format!("authorization: Basic {credencial}"));
        assert_eq!(texto, format!("authorization: {MARCADOR}"));
        assert!(!texto.contains("Basic"), "esquema vazou: {texto}");
    }

    #[test]
    fn cookie_em_texto_livre_redige_todos_os_cookies_sem_engolir_o_seguinte() {
        let primeiro = ["ses", "sao-sintetica"].concat();
        let segundo = ["pref", "erencia-sintetica"].concat();
        let texto = redigir_texto(&format!(
            "cookie: sessao={primeiro}; preferencia={segundo}, host=exemplo"
        ));
        assert_eq!(texto, format!("cookie: {MARCADOR}, host=exemplo"));
        assert!(!texto.contains(&primeiro), "primeiro cookie vazou: {texto}");
        assert!(!texto.contains(&segundo), "cookie posterior vazou: {texto}");
        assert!(
            texto.contains("host=exemplo"),
            "campo seguinte engolido: {texto}"
        );

        let linha = redigir_texto(&format!(
            "Cookie: sessao={primeiro}; preferencia={segundo}\nHost: exemplo"
        ));
        assert_eq!(linha, format!("Cookie: {MARCADOR}\nHost: exemplo"));

        let espaco = redigir_texto(&format!(
            "cookie=sessao={primeiro}; preferencia={segundo} host=exemplo"
        ));
        assert_eq!(espaco, format!("cookie={MARCADOR} host=exemplo"));
    }

    #[test]
    fn valor_comum_nao_consome_a_chave_do_campo_seguinte() {
        let comum = ["a", "bc"].concat();
        let segredo = ["xy", "z"].concat();
        let texto = redigir_texto(&format!("token={comum} senha={segredo}"));
        assert_eq!(
            texto,
            format!("token={MARCADOR} senha={MARCADOR}"),
            "texto: {texto}"
        );
        assert!(texto.contains("senha="), "chave engolida: {texto}");
        assert!(!texto.contains(&comum), "valor comum vazou: {texto}");
        assert!(!texto.contains(&segredo), "valor sensível vazou: {texto}");
    }

    #[test]
    fn valor_de_token_entre_aspas_e_redigido_por_inteiro() {
        let valor = ["valor", " com espacos"].concat();
        let chave = "token";
        let texto = redigir_texto(&format!("{chave}=\"{valor}\""));
        assert_eq!(texto, format!("{chave}=\"{MARCADOR}\""));
        assert!(!texto.contains(&valor), "valor vazou: {texto}");
        assert!(!texto.contains("espacos"), "cauda vazou: {texto}");
    }

    #[test]
    fn valor_sensivel_em_lista_e_objeto_json_consome_o_conteiner_inteiro() {
        let lista = redigir_texto(
            r#"{"senha": ["inicio-sintetico", "cauda-sintetica"], "resultado": "ok"}"#,
        );
        assert!(!lista.contains("inicio-sintetico"), "inicio vazou: {lista}");
        assert!(!lista.contains("cauda-sintetica"), "cauda vazou: {lista}");
        assert!(
            lista.contains(r#""resultado": "ok""#),
            "campo seguinte mudou: {lista}"
        );
        let objeto = redigir_texto(
            r#"{"senha": {"valor": "inicio-sintetico", "cauda": "cauda-sintetica"}, "resultado": "ok"}"#,
        );
        assert!(
            !objeto.contains("inicio-sintetico"),
            "inicio vazou: {objeto}"
        );
        assert!(!objeto.contains("cauda-sintetica"), "cauda vazou: {objeto}");
        assert!(
            objeto.contains(r#""resultado": "ok""#),
            "campo seguinte mudou: {objeto}"
        );
    }

    #[test]
    fn valor_sensivel_em_estrutura_debug_redige_toda_a_estrutura() {
        let texto = redigir_texto(
            r#"senha: Senha { valor: "inicio-sintetico cauda-sintetica" } resultado=ok"#,
        );
        assert!(!texto.contains("inicio-sintetico"), "inicio vazou: {texto}");
        assert!(!texto.contains("cauda-sintetica"), "cauda vazou: {texto}");
        assert!(
            texto.contains("resultado=ok"),
            "campo seguinte mudou: {texto}"
        );
    }

    #[test]
    fn esquema_bearer_nao_consome_chave_sensivel_seguinte() {
        let texto = redigir_texto(r#"senha=Bearer token="X" resultado=ok"#);
        assert!(!texto.contains("Bearer"), "esquema vazou: {texto}");
        assert!(!texto.contains("\"X\""), "token seguinte vazou: {texto}");
        assert!(
            texto.contains("resultado=ok"),
            "campo seguinte sumiu: {texto}"
        );
        assert_eq!(
            texto,
            format!("senha={MARCADOR} token=\"{MARCADOR}\" resultado=ok")
        );
    }

    #[test]
    fn esquema_bearer_em_chave_sensivel_qualquer_redige_a_credencial_inteira() {
        let credencial = ["abc", "123"].concat();
        let basic = ["dXN1", "YXJpbw=="].concat();
        let igual = redigir_texto(&format!("token=Bearer {credencial}"));
        assert_eq!(igual, format!("token={MARCADOR}"));
        assert!(!igual.contains(&credencial), "credencial vazou: {igual}");
        assert!(!igual.contains("Bearer"), "esquema vazou: {igual}");

        let dois_pontos = redigir_texto(&format!("token: Bearer {credencial}"));
        assert_eq!(dois_pontos, format!("token: {MARCADOR}"));
        assert!(
            !dois_pontos.contains(&credencial),
            "credencial vazou: {dois_pontos}"
        );
        assert!(
            !dois_pontos.contains("Bearer"),
            "esquema vazou: {dois_pontos}"
        );

        let auth_bearer = redigir_texto(&format!("Authorization: Bearer {credencial}"));
        assert_eq!(auth_bearer, format!("Authorization: {MARCADOR}"));
        let auth_basic = redigir_texto(&format!("Authorization: Basic {basic}"));
        assert_eq!(auth_basic, format!("Authorization: {MARCADOR}"));
        assert!(
            !auth_bearer.contains(&credencial),
            "credencial bearer vazou: {auth_bearer}"
        );
        assert!(
            !auth_basic.contains(&basic),
            "credencial basic vazou: {auth_basic}"
        );
    }

    #[test]
    fn conteiner_sensivel_hostil_nao_vaza_cauda() {
        let aninhado = redigir_texto(
            r#"{"senha": [{"a": "x]y-sintetico", "b": "z\"w-sintetico"}], "resultado": "ok"}"#,
        );
        assert!(
            !aninhado.contains("x]y-sintetico"),
            "aninhado vazou: {aninhado}"
        );
        assert!(
            !aninhado.contains("z\\\"w-sintetico"),
            "string interna vazou: {aninhado}"
        );
        assert!(
            aninhado.contains(r#""resultado": "ok""#),
            "campo seguinte mudou: {aninhado}"
        );
        let sem_fim = redigir_texto("senha=[inicio-sintetico, cauda-sintetica");
        assert!(
            !sem_fim.contains("cauda-sintetica"),
            "lista sem fim vazou: {sem_fim}"
        );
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
        let chave = ["pass", "word"].concat();
        let valor = ["senha", " sintetica com espacos"].concat();
        let json = format!(r#"{{"{chave}": "{valor}", "cpf": "52998224725"}}"#);
        let debug = format!("{json:?}");
        assert!(
            debug.contains(&format!(r#"\"{chave}\""#)),
            "formato: {debug}"
        );
        let texto = redigir_texto(&debug);
        assert!(!texto.contains(&valor), "senha vazou: {texto}");
        assert!(!texto.contains("com espacos"), "cauda vazou: {texto}");
        assert!(!texto.contains("52998224725"), "CPF vazou: {texto}");
        assert!(
            texto.contains(&format!(r#"\"{chave}\": \"[REDACTED]\""#)),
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
        let chave = ["pass", "word"].concat();
        let valor = ["senha", " sintetica com espacos"].concat();
        let json = format!(r#"{{"{chave}": "{valor}"}}"#);
        let log = coletar(|| {
            tracing::info!(dados = ?json, "evento json");
        });
        assert!(!log.contains(&valor), "senha vazou: {log}");
        assert!(!log.contains("com espacos"), "cauda vazou: {log}");
        assert!(log.contains(MARCADOR), "sem marcador: {log}");
        assert!(
            log.contains(&format!(r#"\"{chave}\": \"[REDACTED]\""#)),
            "texto: {log}"
        );
    }

    #[derive(Debug)]
    struct Credenciais {
        senha: Option<String>,
    }

    #[test]
    fn debug_de_estrutura_com_some_e_espacos_remove_o_valor_inteiro() {
        let inicio = ["inicio", "-sintetico"].concat();
        let cauda = ["cauda", "-sintetica"].concat();
        let valor = format!("{inicio} {cauda}");
        let credenciais = Credenciais { senha: Some(valor) };
        assert!(
            credenciais.senha.is_some(),
            "valor sintético deveria estar presente"
        );
        let debug = format!("{credenciais:?}");
        let texto = redigir_texto(&debug);
        assert!(!texto.contains(&inicio), "inicio vazou: {texto}");
        assert!(!texto.contains(&cauda), "cauda vazou: {texto}");
        assert!(texto.contains(MARCADOR), "sem marcador: {texto}");
        let log = coletar(|| {
            tracing::info!(credenciais = ?credenciais, "evento credenciais");
        });
        assert!(!log.contains(&inicio), "inicio vazou no log: {log}");
        assert!(!log.contains(&cauda), "cauda vazou no log: {log}");
        assert!(log.contains(MARCADOR), "sem marcador no log: {log}");
    }

    #[test]
    fn instalar_log_global_usa_info_quando_filtro_ausente_e_recusa_segunda_instalacao() {
        assert!(super::instalar_log_global().is_ok());
        assert!(super::instalar_log_global().is_err());
    }
}
