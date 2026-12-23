//! Contrato de tipos Rust → TypeScript (T5.9.3, ts-rs 12.0.1). Os tipos de resposta da API que o front
//! consome saem daqui para `web/src/lib/tipos-gerados/contrato.ts`. O teste `tests/contrato_ts.rs` gera
//! o TypeScript a partir destes tipos e compara com o arquivo versionado: tipo alterado sem regenerar reprova.
//! Regenerar: `PHATI_REGERAR_TIPOS=1 cargo nextest run -p web --test contrato_ts`.

use serde::{Deserialize, Serialize};
use ts_rs::{Config, TS};

/// Resposta de `POST /entrar` com `Accept: application/json` (sucesso).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct RespostaLogin {
    pub autenticado: bool,
    pub destino: String,
}

/// Resposta de `GET /entrar` com `Accept: application/json`: token CSRF da sessão para a mutação de login.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct TokenCsrf {
    pub csrf_token: String,
}

/// TypeScript dos tipos acima, na ordem fixa do arquivo versionado. Sem `#[ts(export)]`: nada é escrito
/// fora do teste de drift.
pub fn contrato_typescript() -> String {
    let cfg = Config::new();
    let partes = [
        RespostaLogin::export_to_string(&cfg).expect("ts-rs gera RespostaLogin"),
        TokenCsrf::export_to_string(&cfg).expect("ts-rs gera TokenCsrf"),
    ];
    partes.join("\n")
}
