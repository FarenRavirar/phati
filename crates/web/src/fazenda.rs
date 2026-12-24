//! Página do mapa da fazenda (T5.9.7; T5.9.1 removeu o SSR Leptos e a ponte wasm). Depois da sessão e do acesso à
//! fazenda, o servidor entrega a casca do SvelteKit (`spa.html` do build) com a CSP do mapa. Estilo, camadas, ficha e
//! satélite saem das rotas JSON do catálogo, que conferem o acesso de novo.

use axum::{
    extract::{OriginalUri, Path, State},
    response::{IntoResponse, Response},
};
use serde_json::{Value, json};
use tower_sessions::Session;

use crate::{
    ConfiguracaoCspMapa, EstadoWeb,
    catalogo::{abrir_transacao, fazenda_tem_acesso, ids_validos, nao_encontrado, sessao_pessoa},
    estatico::PoliticaEstatica,
    marcar_resposta_mapa,
};

/// Casca do mapa: o build de rota única (`fallback` do kit). O SvelteKit lê os ids da URL no navegador.
const CASCA_MAPA: &str = "/spa.html";

pub async fn pagina(
    State(estado): State<EstadoWeb>,
    session: Session,
    OriginalUri(uri): OriginalUri,
    Path((empresa, fazenda)): Path<(String, String)>,
) -> Response {
    let pessoa = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) => return resposta,
    };
    let Some((empresa_id, fazenda_id)) = ids_validos(&empresa, &fazenda) else {
        return nao_encontrado();
    };
    let mut tx = match abrir_transacao(&estado, pessoa).await {
        Ok(tx) => tx,
        Err(_) => return indisponivel(),
    };
    match fazenda_tem_acesso(&mut tx, pessoa, empresa_id, fazenda_id).await {
        Ok(true) => {}
        Ok(false) => return nao_encontrado(),
        Err(_) => return indisponivel(),
    }
    if tx.commit().await.is_err() {
        return indisponivel();
    }
    casca_do_mapa(&estado).await
}

/// Entrega a casca do mapa do build com a CSP dele. Usada pela fazenda e pela sub-área, depois da conferência de acesso.
pub(crate) async fn casca_do_mapa(estado: &EstadoWeb) -> Response {
    let Some(estatico) = estado.estatico.as_ref() else {
        return indisponivel();
    };
    let (Some(politica), Some(mut resposta)) = (
        estatico.politica(CASCA_MAPA),
        estatico.html(CASCA_MAPA).await,
    ) else {
        return indisponivel();
    };
    let politica = politica_do_mapa(politica, &estado.configuracao_csp_mapa);
    resposta.extensions_mut().insert(PoliticaEstatica(politica));
    marcar_resposta_mapa(resposta)
}

/// CSP da casca do mapa: a base do cabeçalho (`estatico::politica_com_redes`) com a origem do satélite em `img-src` e
/// `connect-src`, quando ligado. Sem satélite (ou origem inválida), fica fechada em `'self'`.
pub fn politica_do_mapa(base: &str, configuracao: &ConfiguracaoCspMapa) -> String {
    let origem = configuracao
        .origem_tiles
        .as_deref()
        .filter(|_| configuracao.fundo_google_ativo);
    let (img, connect) = match origem {
        Some(origem) => (
            format!("img-src 'self' data: blob: {origem}"),
            format!("connect-src 'self' {origem}"),
        ),
        None => (
            crate::estatico::IMG_SRC_PADRAO.to_owned(),
            crate::estatico::CONNECT_SRC_PADRAO.to_owned(),
        ),
    };
    crate::estatico::politica_com_redes(base, &img, &connect)
}

/// Bloco `fundo_google` do catálogo: o satélite só vai ligado com chave e origem válida; sem isso, chave e origem vão vazias.
/// A origem vem do ambiente (validada em `ConfiguracaoCspMapa`), e o front não fixa host.
pub fn fundo_google_do_catalogo(configuracao: &ConfiguracaoCspMapa) -> Value {
    let origem = configuracao
        .origem_tiles
        .as_deref()
        .filter(|_| configuracao.fundo_google_ativo && !configuracao.chave_google.is_empty());
    json!({
        "ativo": origem.is_some(),
        "chave": origem.map_or("", |_| configuracao.chave_google.as_str()),
        "origem": origem.unwrap_or(""),
    })
}

pub(crate) fn indisponivel() -> Response {
    (axum::http::StatusCode::SERVICE_UNAVAILABLE, "indisponivel").into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    // Base como sai do build: a meta do mapa leva https: em img e connect (o cabeçalho é que fecha).
    const BASE: &str = "default-src 'self'; img-src 'self' data: blob: https:; connect-src 'self' https:; script-src 'self' 'sha256-x'; frame-ancestors 'none'";

    #[test]
    fn politica_sem_satelite_fecha_a_rede_em_self_sem_https_da_meta() {
        let configuracao = ConfiguracaoCspMapa::nova(false, Some("https://tile.googleapis.com"));
        let politica = politica_do_mapa(BASE, &configuracao);
        assert!(politica.contains("connect-src 'self'"), "{politica}");
        assert!(
            politica.contains("img-src 'self' data: blob:; connect-src 'self'"),
            "{politica}"
        );
        assert!(
            !politica.contains("https:"),
            "https: da meta vazou para o cabeçalho: {politica}"
        );
        assert_eq!(politica.matches("connect-src").count(), 1, "{politica}");
    }

    #[test]
    fn satelite_ligado_libera_so_a_origem_configurada() {
        let configuracao = ConfiguracaoCspMapa::nova(true, Some("https://tile.googleapis.com"));
        let politica = politica_do_mapa(BASE, &configuracao);
        assert!(
            politica.contains("img-src 'self' data: blob: https://tile.googleapis.com"),
            "{politica}"
        );
        assert!(
            politica.contains("connect-src 'self' https://tile.googleapis.com"),
            "{politica}"
        );
        assert!(
            !politica.contains("https:;") && !politica.contains("https: "),
            "{politica}"
        );
        assert_eq!(politica.matches("connect-src").count(), 1, "{politica}");
    }

    #[test]
    fn origem_invalida_nao_abre_a_rede() {
        let configuracao = ConfiguracaoCspMapa::nova(true, Some("http://tiles.exemplo.test"));
        let politica = politica_do_mapa(BASE, &configuracao);
        assert!(!politica.contains("tiles.exemplo"), "{politica}");
        assert!(!politica.contains("https:"), "{politica}");
    }

    #[test]
    fn catalogo_so_leva_a_chave_com_satelite_ligado() {
        let com_origem = ConfiguracaoCspMapa::nova_com_chave(
            true,
            Some("https://tile.googleapis.com"),
            "chave-fixture",
        );
        assert_eq!(
            fundo_google_do_catalogo(&com_origem),
            json!({"ativo": true, "chave": "chave-fixture", "origem": "https://tile.googleapis.com"})
        );
        let sem_chave =
            ConfiguracaoCspMapa::nova_com_chave(true, Some("https://tile.googleapis.com"), "  ");
        assert_eq!(
            fundo_google_do_catalogo(&sem_chave),
            json!({"ativo": false, "chave": "", "origem": ""})
        );
        let sem_origem = ConfiguracaoCspMapa::nova_com_chave(true, None, "chave-fixture");
        assert_eq!(
            fundo_google_do_catalogo(&sem_origem),
            json!({"ativo": false, "chave": "", "origem": ""})
        );
        let desligado = ConfiguracaoCspMapa::nova_com_chave(
            false,
            Some("https://tile.googleapis.com"),
            "chave-fixture",
        );
        assert_eq!(
            fundo_google_do_catalogo(&desligado),
            json!({"ativo": false, "chave": "", "origem": ""})
        );
    }
}
