// Spec 020 T5.5.3 (R21, R22, R26): acesso negativo ao tile raster e medições (p95, memória, bytes).
// Pessoas do catálogo sintético: 30 e 31 com acesso à fazenda 20; 30 também à 21; 35 sem concessão;
// 36 na empresa 11 (fazenda 22); 37 com cargo sem o perfil `ver`.
mod common;

use std::time::{Duration, Instant};

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
    response::Response,
};
use common::raster::{
    PESSOA_SUB_AREA, RASTER_FAZENDA_21, RASTER_GRANDE, RASTER_OK, RASTER_OUTRA_EMPRESA,
    RASTER_SUB_AREA, RASTER_SUB_AREA_IRMA, app_raster, banco_raster_isolado, inserir_raster_grande,
    tile_de, tile_do_centro,
};
use tower::ServiceExt;

const P95_MAXIMO: Duration = Duration::from_millis(1000);
const MEMORIA_MAXIMA_KIB: u64 = 256 * 1024;
const BYTES_MAXIMOS: u64 = 1024 * 1024;
const REPETICOES: usize = 40;

async fn get(app: &Router, uri: &str, cookie: Option<&str>, extra: &[(&str, &str)]) -> Response {
    let mut pedido = Request::builder().uri(uri);
    if let Some(cookie) = cookie {
        pedido = pedido.header(header::COOKIE, cookie);
    }
    for (nome, valor) in extra {
        pedido = pedido.header(*nome, *valor);
    }
    app.clone()
        .oneshot(pedido.body(Body::empty()).unwrap())
        .await
        .unwrap()
}

async fn status_e_corpo(resposta: Response) -> (StatusCode, Vec<u8>) {
    let status = resposta.status();
    let bytes = to_bytes(resposta.into_body(), 4 * 1024 * 1024)
        .await
        .unwrap()
        .to_vec();
    (status, bytes)
}

fn rota(empresa: i64, fazenda: i64, raster: i64) -> String {
    let (x, y) = tile_do_centro();
    format!("/empresa/{empresa}/fazenda/{fazenda}/raster/{raster}/tile/6/{x}/{y}")
}

/// Resposta de inexistente: é o padrão que qualquer negação precisa reproduzir sem diferença.
async fn referencia_inexistente(app: &Router, cookie: Option<&str>) -> (StatusCode, Vec<u8>) {
    status_e_corpo(get(app, &rota(10, 20, 999_999), cookie, &[]).await).await
}

#[tokio::test]
async fn outra_empresa_e_fazenda_sem_concessao_recebem_a_mesma_negacao_do_inexistente() {
    let (pool, base, nome, raiz) = banco_raster_isolado().await;
    let app = app_raster(&pool, Some(&raiz)).await;

    // Pessoa 36 existe e tem acesso só à empresa 11: a fazenda 20 da empresa 10 é de outra empresa.
    let cookie_outra = common::sessao_para(&pool, 36).await;
    let negado_outra =
        status_e_corpo(get(&app, &rota(10, 20, RASTER_OK), Some(&cookie_outra), &[]).await).await;
    let inexistente = referencia_inexistente(&app, Some(&cookie_outra)).await;
    assert_eq!(negado_outra, inexistente, "outra empresa = inexistente");
    assert_eq!(negado_outra.0, StatusCode::NOT_FOUND);

    // Pessoa 35 não tem concessão nenhuma; pessoa 37 tem concessão sem o perfil `ver`.
    for pessoa in [35, 37] {
        let cookie = common::sessao_para(&pool, pessoa).await;
        let negado =
            status_e_corpo(get(&app, &rota(10, 20, RASTER_OK), Some(&cookie), &[]).await).await;
        assert_eq!(
            negado, inexistente,
            "pessoa {pessoa} sem `ver` = inexistente"
        );
    }

    // Controle positivo: a própria empresa da pessoa 36 vê o próprio raster (senão o 404 acima seria só erro).
    let positivo = get(
        &app,
        &rota(11, 22, RASTER_OUTRA_EMPRESA),
        Some(&cookie_outra),
        &[],
    )
    .await;
    assert_eq!(positivo.status(), StatusCode::OK);

    drop(app);
    common::limpar(&base, &nome).await;
    let _ = std::fs::remove_dir_all(&raiz);
}

#[tokio::test]
async fn raster_de_outra_fazenda_pela_url_de_fazenda_sem_concessao_e_404() {
    let (pool, base, nome, raiz) = banco_raster_isolado().await;
    let app = app_raster(&pool, Some(&raiz)).await;
    let cookie_31 = common::sessao_para(&pool, 31).await;
    let cookie_30 = common::sessao_para(&pool, 30).await;

    // Pessoa 31 só tem a fazenda 20: a fazenda 21 não pode ser lida nem pela própria URL.
    let negado = status_e_corpo(
        get(
            &app,
            &rota(10, 21, RASTER_FAZENDA_21),
            Some(&cookie_31),
            &[],
        )
        .await,
    )
    .await;
    let inexistente = referencia_inexistente(&app, Some(&cookie_31)).await;
    assert_eq!(negado, inexistente, "fazenda sem concessão = inexistente");

    // Raster da fazenda 21 pela URL da fazenda 20 (que a pessoa 31 tem): o raster não pertence à 20.
    let trocado = status_e_corpo(
        get(
            &app,
            &rota(10, 20, RASTER_FAZENDA_21),
            Some(&cookie_31),
            &[],
        )
        .await,
    )
    .await;
    assert_eq!(
        trocado, inexistente,
        "raster de outra fazenda = inexistente"
    );

    // Controle positivo: pessoa 30 tem a fazenda 21 e lê o raster dela.
    let positivo = get(
        &app,
        &rota(10, 21, RASTER_FAZENDA_21),
        Some(&cookie_30),
        &[],
    )
    .await;
    assert_eq!(positivo.status(), StatusCode::OK);

    drop(app);
    common::limpar(&base, &nome).await;
    let _ = std::fs::remove_dir_all(&raiz);
}

#[tokio::test]
async fn etag_de_quem_tem_acesso_nao_vira_304_para_quem_nao_tem() {
    let (pool, base, nome, raiz) = banco_raster_isolado().await;
    let app = app_raster(&pool, Some(&raiz)).await;
    let cookie_30 = common::sessao_para(&pool, 30).await;
    let cookie_35 = common::sessao_para(&pool, 35).await;

    let autorizado = get(&app, &rota(10, 20, RASTER_OK), Some(&cookie_30), &[]).await;
    let etag = autorizado.headers()[header::ETAG]
        .to_str()
        .unwrap()
        .to_owned();

    // Sem acesso, o mesmo ETag não pode devolver 304: a autorização vem antes da comparação.
    let negado = get(
        &app,
        &rota(10, 20, RASTER_OK),
        Some(&cookie_35),
        &[("if-none-match", &etag)],
    )
    .await;
    assert_eq!(negado.status(), StatusCode::NOT_FOUND);

    drop(app);
    common::limpar(&base, &nome).await;
    let _ = std::fs::remove_dir_all(&raiz);
}

#[tokio::test]
async fn tile_de_raster_sem_acesso_e_negado_mesmo_sem_sessao_valida() {
    let (pool, base, nome, raiz) = banco_raster_isolado().await;
    let app = app_raster(&pool, Some(&raiz)).await;
    // Sessão de pessoa inexistente no catálogo (id 999): a rota não deve ler nada e não deve dar 500.
    let cookie_inexistente = common::sessao_para(&pool, 999).await;
    let negado = status_e_corpo(
        get(
            &app,
            &rota(10, 20, RASTER_OK),
            Some(&cookie_inexistente),
            &[],
        )
        .await,
    )
    .await;
    // Negação igual à do inexistente (404 e mesmo corpo), não só "diferente de 200".
    let inexistente = referencia_inexistente(&app, Some(&cookie_inexistente)).await;
    assert_eq!(
        negado.0,
        StatusCode::NOT_FOUND,
        "pessoa inexistente não lê tile"
    );
    assert_eq!(
        negado, inexistente,
        "pessoa inexistente = raster inexistente"
    );

    drop(app);
    common::limpar(&base, &nome).await;
    let _ = std::fs::remove_dir_all(&raiz);
}

/// Zera o pico de memória do processo (VmHWM) para medir só a janela que vem depois. Premissa: cada teste roda no
/// próprio processo (cargo nextest); com `cargo test` no mesmo processo, o pico seria o de todos os testes.
fn zerar_pico_de_memoria() {
    std::fs::write("/proc/self/clear_refs", "5").expect("zerar VmHWM em /proc/self/clear_refs");
}

/// Memória de pico do processo (VmHWM, Linux), em KiB.
fn pico_de_memoria_kib() -> u64 {
    std::fs::read_to_string("/proc/self/status")
        .unwrap()
        .lines()
        .find_map(|linha| linha.strip_prefix("VmHWM:"))
        .and_then(|valor| valor.trim().trim_end_matches("kB").trim().parse().ok())
        .expect("VmHWM disponível em /proc/self/status")
}

#[tokio::test]
async fn tile_medido_p95_memoria_e_bytes_dentro_dos_limites_do_contrato() {
    let (pool, base, nome, raiz) = banco_raster_isolado().await;
    let app = app_raster(&pool, Some(&raiz)).await;
    let cookie = common::sessao_para(&pool, 30).await;
    let uri = rota(10, 20, RASTER_OK);

    zerar_pico_de_memoria();
    let mut tempos = Vec::with_capacity(REPETICOES);
    for _ in 0..REPETICOES {
        let inicio = Instant::now();
        let resposta = get(&app, &uri, Some(&cookie), &[]).await;
        let (status, _) = status_e_corpo(resposta).await;
        tempos.push(inicio.elapsed());
        assert_eq!(status, StatusCode::OK);
    }
    let pico_kib = pico_de_memoria_kib();
    tempos.sort();
    let p95 = tempos[(REPETICOES * 95).div_ceil(100) - 1];
    eprintln!(
        "medido: tile p95={p95:?} (limite {P95_MAXIMO:?}); pico de memória={pico_kib} KiB (limite {MEMORIA_MAXIMA_KIB} KiB) em {REPETICOES} requisições"
    );
    assert!(p95 <= P95_MAXIMO, "p95 do tile acima do limite: {p95:?}");
    assert!(
        pico_kib <= MEMORIA_MAXIMA_KIB,
        "pico de memória {pico_kib} KiB acima do limite"
    );

    // Bytes lidos da janela do raster (pixels × 8), medidos pela própria função de renderização.
    let caminho = raiz.join("ok/mdt.tif");
    let metadado = banco::raster::MetadadoRaster {
        srid: 4326,
        bandas: 1,
        nodata: Some(-9999.0),
        fonte: "Levantamento sintetico".into(),
        data_referencia: Some("2026-01-15".into()),
        unidade: "mm".into(),
        metodo: "Interpolacao sintetica".into(),
    };
    let (x, y) = tile_de(-44.0, -21.0, 6);
    let banco::raster::ResultadoTile::Desenhado { bytes_lidos, .. } =
        banco::raster::renderizar_tile(&caminho, &metadado, 6, x, y).unwrap()
    else {
        panic!("tile do centro deve ser desenhado");
    };
    eprintln!("medido: bytes lidos da janela={bytes_lidos} (limite {BYTES_MAXIMOS})");
    assert!(bytes_lidos <= BYTES_MAXIMOS);

    drop(app);
    common::limpar(&base, &nome).await;
    let _ = std::fs::remove_dir_all(&raiz);
}

#[tokio::test]
async fn sub_area_irma_e_negada_e_a_propria_sub_area_e_lida() {
    let (pool, base, nome, raiz) = banco_raster_isolado().await;
    let app = app_raster(&pool, Some(&raiz)).await;
    let cookie = common::sessao_para(&pool, PESSOA_SUB_AREA).await;

    let propria = get(&app, &rota(10, 20, RASTER_SUB_AREA), Some(&cookie), &[]).await;
    assert_eq!(
        propria.status(),
        StatusCode::OK,
        "sub-área concedida é lida"
    );

    let irma = status_e_corpo(
        get(
            &app,
            &rota(10, 20, RASTER_SUB_AREA_IRMA),
            Some(&cookie),
            &[],
        )
        .await,
    )
    .await;
    let inexistente = referencia_inexistente(&app, Some(&cookie)).await;
    assert_eq!(
        irma, inexistente,
        "sub-área irmã não concedida = inexistente"
    );

    // Raster da fazenda inteira (sem sub-área) para quem só tem uma sub-área: negado.
    let fazenda_toda =
        status_e_corpo(get(&app, &rota(10, 20, RASTER_OK), Some(&cookie), &[]).await).await;
    assert_eq!(
        fazenda_toda, inexistente,
        "raster da fazenda inteira não vale para sub-área"
    );

    drop(app);
    common::limpar(&base, &nome).await;
    let _ = std::fs::remove_dir_all(&raiz);
}

/// Medição do tile em raster 2048×2048: p95, memória do processo e bytes da janela, em dois zooms.
#[tokio::test]
async fn tile_de_raster_2048_medido_em_dois_zooms() {
    let (pool, base, nome, raiz) = banco_raster_isolado().await;
    inserir_raster_grande(&pool, &raiz, 2048).await;
    let app = app_raster(&pool, Some(&raiz)).await;
    let cookie = common::sessao_para(&pool, 30).await;
    let metadado = banco::raster::MetadadoRaster {
        srid: 4326,
        bandas: 1,
        nodata: Some(-9999.0),
        fonte: "Levantamento sintetico".into(),
        data_referencia: Some("2026-01-15".into()),
        unidade: "mm".into(),
        metodo: "Interpolacao sintetica".into(),
    };
    for z in [6_u32, 10] {
        let (x, y) = tile_de(-44.0, -21.0, z);
        let uri = format!("/empresa/10/fazenda/20/raster/{RASTER_GRANDE}/tile/{z}/{x}/{y}");
        zerar_pico_de_memoria();
        let mut tempos = Vec::new();
        for _ in 0..REPETICOES {
            let inicio = Instant::now();
            let (status, _) = status_e_corpo(get(&app, &uri, Some(&cookie), &[]).await).await;
            tempos.push(inicio.elapsed());
            assert_eq!(status, StatusCode::OK);
        }
        let pico_kib = pico_de_memoria_kib();
        tempos.sort();
        let p95 = tempos[(REPETICOES * 95).div_ceil(100) - 1];
        let caminho = raiz.join("grande/mdt.tif");
        let banco::raster::ResultadoTile::Desenhado { bytes_lidos, .. } =
            banco::raster::renderizar_tile(&caminho, &metadado, z, x, y).unwrap()
        else {
            panic!("tile do centro deve ser desenhado");
        };
        eprintln!(
            "medido 2048 z={z}: p95={p95:?} pico_memoria_kib={pico_kib} bytes_janela={bytes_lidos}"
        );
        assert!(
            p95 <= P95_MAXIMO,
            "p95 acima do limite no zoom {z}: {p95:?}"
        );
        assert!(
            pico_kib <= MEMORIA_MAXIMA_KIB,
            "pico de memória {pico_kib} KiB no zoom {z}"
        );
    }
    drop(app);
    common::limpar(&base, &nome).await;
    let _ = std::fs::remove_dir_all(&raiz);
}
