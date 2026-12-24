//! Tile de raster online (spec 020 T5.5.3, R21, R22, R26). A ordem é fixa: sessão, escopo (pode/RLS),
//! catálogo sob RLS, depois caminho, leitura, ETag e cache. Nada de arquivo ou ETag antes da autorização.

use axum::{
    extract::{OriginalUri, Path, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::Arc;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tower_sessions::Session;

use crate::{
    EstadoWeb,
    catalogo::{abrir_transacao, ids_validos, nao_encontrado, sessao_pessoa},
    pede_json,
};
use banco::raster::{ErroRaster, ResultadoTile};

/// Leituras GDAL simultâneas do processo (tile e consulta pontual compartilham este teto). GDAL é síncrono e
/// custa CPU e I/O: roda fora do runtime e, sem vaga, responde 503 na hora em vez de enfileirar.
pub const LIMITE_LEITURA_RASTER: usize = 4;

/// Falha de `ler_com_limite`: sem vaga no semáforo (503 `ocupado`) ou tarefa bloqueante que caiu (500).
#[derive(Debug)]
pub enum ErroLeitura {
    Ocupado,
    Tarefa(tokio::task::JoinError),
}

/// Roda a leitura GDAL em `spawn_blocking` com uma vaga do semáforo. A vaga segue com a tarefa, então um cliente
/// que desiste não libera capacidade antes de a leitura terminar.
pub async fn ler_com_limite<T, F>(semaforo: &Arc<Semaphore>, tarefa: F) -> Result<T, ErroLeitura>
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    let permit = semaforo
        .clone()
        .try_acquire_owned()
        .map_err(|_| ErroLeitura::Ocupado)?;
    tokio::task::spawn_blocking(move || {
        let _vaga: OwnedSemaphorePermit = permit;
        tarefa()
    })
    .await
    .map_err(ErroLeitura::Tarefa)
}

#[allow(clippy::too_many_lines)]
pub async fn tile(
    State(estado): State<EstadoWeb>,
    session: Session,
    OriginalUri(uri): OriginalUri,
    headers: HeaderMap,
    Path((empresa, fazenda, raster, z, x, y)): Path<(
        String,
        String,
        String,
        String,
        String,
        String,
    )>,
) -> Response {
    let pessoa = match sessao_pessoa(&session, &uri).await {
        Ok(pessoa) => pessoa,
        Err(resposta) if pede_json(&headers) => {
            drop(resposta);
            return StatusCode::UNAUTHORIZED.into_response();
        }
        Err(resposta) => return resposta,
    };
    let (Some((empresa_id, fazenda_id)), Some(raster_id)) = (
        ids_validos(&empresa, &fazenda),
        crate::id_url_valido(&raster),
    ) else {
        return nao_encontrado();
    };
    let Ok(mut tx) = abrir_transacao(&estado, pessoa).await else {
        return indisponivel();
    };
    // Fazenda inteira (pode) ou, para raster de sub-área, a sub-área concedida (D121): a leitura do catálogo já
    // passa pela RLS com a mesma regra; o `pode` da sub-área confere de novo antes de qualquer arquivo.
    // Só a fazenda inteira libera o raster da fazenda (Django: ortofoto não aparece para quem tem só sub-área).
    let fazenda_liberada =
        match banco::pode_na_transacao(&mut tx, pessoa, empresa_id, fazenda_id, true).await {
            Ok(liberada) => liberada,
            Err(_) => return indisponivel(),
        };
    let Ok(fonte) = banco::raster::buscar_fonte(&mut tx, empresa_id, fazenda_id, raster_id).await
    else {
        return indisponivel();
    };
    let Some(fonte) = fonte else {
        return nao_encontrado();
    };
    if !fazenda_liberada {
        match sub_area_permitida(&mut tx, pessoa, empresa_id, fazenda_id, fonte.sub_area_id).await {
            Ok(true) => {}
            Ok(false) => return nao_encontrado(),
            Err(_) => return indisponivel(),
        }
    }
    if tx.commit().await.is_err() {
        return indisponivel();
    }

    let (Ok(z), Ok(x), Ok(y)) = (z.parse::<u32>(), x.parse::<u32>(), y.parse::<u32>()) else {
        return nao_encontrado();
    };
    let Some(raiz) = estado.camadas_dir.as_deref() else {
        return erro_interno();
    };
    let Ok(caminho) = banco::raster::resolver_caminho_privado(raiz, &fonte.caminho_relativo) else {
        return erro_interno();
    };
    let metadado = fonte.metadado.clone();
    let resultado = ler_com_limite(&estado.leitura_raster, move || {
        banco::raster::renderizar_tile(&caminho, &metadado, z, x, y)
    })
    .await;
    let png = match resultado {
        Ok(Ok(ResultadoTile::Desenhado { png, .. })) => png,
        Ok(Ok(ResultadoTile::ForaDaExtensao)) => return nao_encontrado(),
        Ok(Err(erro)) => return resposta_erro_tile(&erro),
        Err(ErroLeitura::Ocupado) => return ocupado(),
        Err(ErroLeitura::Tarefa(_)) => return erro_interno(),
    };
    let chave = ChaveTile {
        empresa: empresa_id,
        fazenda: fazenda_id,
        sub_area: fonte.sub_area_id,
        raster: raster_id,
        versao: fonte.versao,
        z,
        x,
        y,
    };
    resposta_png(png, &chave, &headers)
}

/// Sub-área do raster concedida à pessoa (`pode` com a sub-área, D121). Raster sem sub-área não vale só pela sub-área.
async fn sub_area_permitida(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    pessoa: i64,
    empresa_id: i64,
    fazenda_id: i64,
    sub_area: Option<i64>,
) -> Result<bool, banco::ErroBanco> {
    let Some(sub_area) = sub_area else {
        return Ok(false);
    };
    banco::pode_na_transacao_com_regra(
        tx,
        pessoa,
        dominio::Acao::Ver,
        empresa_id,
        fazenda_id,
        Some(sub_area),
        0,
    )
    .await
}

/// Chave do tile: escopo efetivo, versão do raster e posição do tile. Entra no ETag, então mudar a versão
/// ou o escopo muda a chave mesmo com o mesmo conteúdo.
#[derive(Hash)]
struct ChaveTile {
    empresa: i64,
    fazenda: i64,
    sub_area: Option<i64>,
    raster: i64,
    versao: i64,
    z: u32,
    x: u32,
    y: u32,
}

// ETag pela chave (versão+escopo+posição) e pelo conteúdo, calculado só depois da autorização. Cache privado:
// o navegador revalida (`no-cache`) e o `Vary: Cookie` impede cache compartilhado.
// shortcut: o 304 exige renderizar o tile antes (leitura GDAL), porque o ETag leva o hash do PNG. Só dá para
// comparar `If-None-Match` com a chave (sem ler o arquivo) se todo troca do arquivo incrementar `versao`; hoje
// não há essa garantia: nenhum caminho de escrita em `app.raster_fonte` no código e nenhum trigger nas migrações
// 0006/0007. Upgrade: garantir o incremento de `versao` na troca do arquivo e, então, ETag só pela `ChaveTile`.
fn resposta_png(png: Vec<u8>, chave: &ChaveTile, headers: &HeaderMap) -> Response {
    let mut hasher = DefaultHasher::new();
    chave.hash(&mut hasher);
    png.hash(&mut hasher);
    let etag = format!("\"{:016x}\"", hasher.finish());
    let cabecalhos = [
        (
            header::CACHE_CONTROL,
            HeaderValue::from_static("private, no-cache"),
        ),
        (header::VARY, HeaderValue::from_static("Cookie")),
        (
            header::ETAG,
            HeaderValue::from_str(&etag).expect("ETag hexadecimal é ASCII"),
        ),
    ];
    if headers
        .get_all(header::IF_NONE_MATCH)
        .iter()
        .filter_map(|valor| valor.to_str().ok())
        .any(|valor| if_none_match_casa(valor, &etag))
    {
        return (StatusCode::NOT_MODIFIED, cabecalhos).into_response();
    }
    (
        cabecalhos,
        [(header::CONTENT_TYPE, HeaderValue::from_static("image/png"))],
        png,
    )
        .into_response()
}

/// `If-None-Match` com comparação fraca (RFC 9110, §13.1.2): lista de etags separadas por vírgula, `W/` ignorado
/// dos dois lados, e `*` casa com qualquer etag atual.
fn if_none_match_casa(valor: &str, etag: &str) -> bool {
    let opaco = |tag: &str| tag.trim().trim_start_matches("W/").to_owned();
    let atual = opaco(etag);
    valor
        .split(',')
        .map(str::trim)
        .any(|tag| tag == "*" || opaco(tag) == atual)
}

fn indisponivel() -> Response {
    (StatusCode::SERVICE_UNAVAILABLE, "indisponivel").into_response()
}

/// Saturação do limite de leitura: 503 com `Retry-After`, corpo distinto de `indisponivel` (falha do banco).
pub fn ocupado() -> Response {
    (
        StatusCode::SERVICE_UNAVAILABLE,
        [(header::RETRY_AFTER, HeaderValue::from_static("1"))],
        "ocupado",
    )
        .into_response()
}

fn erro_interno() -> Response {
    (StatusCode::INTERNAL_SERVER_ERROR, "erro interno").into_response()
}

/// Erro de leitura do tile. `SemVisaoGeral` depende do zoom pedido (entrada do cliente): 422 genérico, não 500.
pub fn resposta_erro_tile(erro: &ErroRaster) -> Response {
    match erro {
        ErroRaster::TileInvalido => nao_encontrado(),
        ErroRaster::SemVisaoGeral => {
            (StatusCode::UNPROCESSABLE_ENTITY, "zoom sem visao geral").into_response()
        }
        _ => erro_interno(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::time::Duration;

    #[test]
    fn if_none_match_aceita_lista_weak_e_asterisco() {
        let etag = "\"abc\"";
        assert!(if_none_match_casa("\"abc\"", etag));
        assert!(if_none_match_casa("W/\"abc\"", etag));
        assert!(if_none_match_casa("\"x\", \"abc\"", etag));
        assert!(if_none_match_casa("\"x\" ,  W/\"abc\"", etag));
        assert!(if_none_match_casa("*", etag));
    }

    #[test]
    fn if_none_match_recusa_etag_diferente_e_vazio() {
        let etag = "\"abc\"";
        assert!(!if_none_match_casa("\"velho\"", etag));
        assert!(!if_none_match_casa("\"abcd\"", etag));
        assert!(!if_none_match_casa("", etag));
        assert!(!if_none_match_casa("\"x\", \"y\"", etag));
    }

    // Leitura que bloqueia a thread, como o GDAL faz: `sleep` em laço até `liberar`. Fica numa fn síncrona fora do
    // corpo `async` dos testes de propósito: o bloqueio só existe dentro de `spawn_blocking` (ver `ler_com_limite`).
    fn leitura_que_bloqueia(
        iniciadas: Arc<AtomicUsize>,
        liberar: Arc<AtomicBool>,
    ) -> impl FnOnce() + Send + 'static {
        move || {
            iniciadas.fetch_add(1, Ordering::SeqCst);
            while !liberar.load(Ordering::SeqCst) {
                std::thread::sleep(Duration::from_millis(5));
            }
        }
    }

    // Leitura lenta de duração fixa, mesmo papel: só roda dentro de `spawn_blocking`.
    fn leitura_lenta(duracao: Duration) -> impl FnOnce() + Send + 'static {
        move || std::thread::sleep(duracao)
    }

    #[tokio::test]
    async fn leitura_com_vaga_devolve_o_resultado() {
        let semaforo = Arc::new(Semaphore::new(2));
        let valor = ler_com_limite(&semaforo, || 7).await.unwrap();
        assert_eq!(valor, 7);
        assert_eq!(
            semaforo.available_permits(),
            2,
            "a vaga volta ao fim da leitura"
        );
    }

    // Caminho infeliz: sem vaga, a leitura não espera nem roda; responde `Ocupado` (503) na hora.
    #[tokio::test]
    async fn leitura_sem_vaga_recusa_na_hora_e_libera_quando_a_vaga_volta() {
        let semaforo = Arc::new(Semaphore::new(1));
        let segurando = semaforo.clone().acquire_owned().await.unwrap();
        let recusada = ler_com_limite(&semaforo, || 1).await;
        assert!(
            matches!(recusada, Err(ErroLeitura::Ocupado)),
            "{recusada:?}"
        );
        drop(segurando);
        let depois = ler_com_limite(&semaforo, || 1).await.unwrap();
        assert_eq!(depois, 1);
    }

    // Limite de concorrência: com 2 vagas ocupadas por leituras em curso, a terceira é recusada.
    #[tokio::test]
    async fn no_maximo_duas_leituras_simultaneas_com_limite_dois() {
        let semaforo = Arc::new(Semaphore::new(2));
        let iniciadas = Arc::new(AtomicUsize::new(0));
        let liberar = Arc::new(AtomicBool::new(false));
        let mut em_curso = Vec::new();
        for _ in 0..2 {
            let semaforo = semaforo.clone();
            let iniciadas = iniciadas.clone();
            let liberar = liberar.clone();
            em_curso.push(tokio::spawn(async move {
                ler_com_limite(&semaforo, leitura_que_bloqueia(iniciadas, liberar)).await
            }));
        }
        while iniciadas.load(Ordering::SeqCst) < 2 {
            tokio::task::yield_now().await;
        }
        let terceira = ler_com_limite(&semaforo, || ()).await;
        // Libera as duas leituras antes de afirmar: uma asserção falha não pode deixar thread bloqueante pendurada.
        liberar.store(true, Ordering::SeqCst);
        for tarefa in em_curso {
            tarefa.await.unwrap().unwrap();
        }
        assert!(
            matches!(terceira, Err(ErroLeitura::Ocupado)),
            "{terceira:?}"
        );
        assert_eq!(semaforo.available_permits(), 2);
    }

    // Leitura bloqueante fora do runtime: enquanto a leitura dorme, a outra tarefa do runtime avança.
    // Com a leitura inline (sem spawn_blocking) o contador ficaria em zero.
    #[tokio::test(flavor = "current_thread")]
    async fn leitura_bloqueante_nao_trava_o_runtime() {
        let semaforo = Arc::new(Semaphore::new(1));
        let parar = Arc::new(AtomicBool::new(false));
        let batidas = Arc::new(AtomicUsize::new(0));
        let (p, b) = (parar.clone(), batidas.clone());
        let vizinha = tokio::spawn(async move {
            while !p.load(Ordering::SeqCst) {
                b.fetch_add(1, Ordering::SeqCst);
                tokio::task::yield_now().await;
            }
        });
        ler_com_limite(&semaforo, leitura_lenta(Duration::from_millis(100)))
            .await
            .unwrap();
        parar.store(true, Ordering::SeqCst);
        vizinha.await.unwrap();
        assert!(
            batidas.load(Ordering::SeqCst) > 0,
            "o runtime ficou preso na leitura"
        );
    }

    // Caminho infeliz: pânico na leitura vira erro de tarefa (500), não derruba o servidor.
    #[tokio::test]
    async fn panico_na_leitura_vira_erro_de_tarefa() {
        let semaforo = Arc::new(Semaphore::new(1));
        let resultado: Result<(), ErroLeitura> =
            ler_com_limite(&semaforo, || panic!("falha sintética")).await;
        assert!(
            matches!(resultado, Err(ErroLeitura::Tarefa(_))),
            "{resultado:?}"
        );
        assert_eq!(
            semaforo.available_permits(),
            1,
            "a vaga volta mesmo com pânico"
        );
    }

    #[test]
    fn saturacao_responde_503_com_retry_after_e_corpo_proprio() {
        let resposta = ocupado();
        assert_eq!(resposta.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(resposta.headers()[header::RETRY_AFTER], "1");
    }

    // Zoom sem visão geral é entrada do cliente: 422 genérico; erro de arquivo continua 500.
    #[test]
    fn erro_de_tile_mapeia_zoom_sem_visao_para_422_e_o_resto_para_500() {
        assert_eq!(
            resposta_erro_tile(&ErroRaster::SemVisaoGeral).status(),
            StatusCode::UNPROCESSABLE_ENTITY
        );
        assert_eq!(
            resposta_erro_tile(&ErroRaster::TileInvalido).status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            resposta_erro_tile(&ErroRaster::CaminhoInvalido).status(),
            StatusCode::INTERNAL_SERVER_ERROR
        );
    }
}
