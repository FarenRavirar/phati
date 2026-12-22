// Spec 020 T5.5.3 (R21, R22): tile de raster 2048×2048 como COG com overviews. Mede I/O real (rchar do
// processo, na chamada fria), p95 e memória de pico (VmHWM após zerar com /proc/self/clear_refs).
// Cada teste roda num processo próprio (nextest), então a medição de memória não herda picos de outro teste.

use banco::raster::{
    ErroRaster, LIMITE_BYTES_TILE, MetadadoRaster, ResultadoTile, renderizar_tile,
};
use gdal::DriverManager;
use gdal::cpl::CslStringList;
use gdal::raster::Buffer;
use gdal::spatial_ref::SpatialRef;
use std::fs;
use std::path::Path;
use std::time::{Duration, Instant};

#[path = "support/dir_temp.rs"]
mod dir_temp;
use dir_temp::DirTemp;

const LADO: usize = 2048;
const NODATA: f64 = -9999.0;
const REPETICOES: usize = 20;
const P95_MAXIMO: Duration = Duration::from_millis(1000);
const MEMORIA_MAXIMA_KIB: u64 = 256 * 1024;

fn diretorio(nome: &str) -> DirTemp {
    DirTemp::novo(&format!("io-{nome}"))
}

/// GeoTIFF 2048×2048 sem overview, origem (-45, -20) e 2 graus, EPSG:4326 (mesma extensão do catálogo sintético).
fn criar_tiff(caminho: &Path) {
    criar_tiff_de_lado(caminho, LADO);
}

/// GeoTIFF f32 quadrado de `lado` células sobre a mesma extensão (2 graus); o lado muda só o número de blocos.
fn criar_tiff_de_lado(caminho: &Path, lado: usize) {
    let driver = DriverManager::get_driver_by_name("GTiff").unwrap();
    let mut ds = driver
        .create_with_band_type::<f32, _>(caminho, lado, lado, 1)
        .unwrap();
    let passo = 2.0 / lado as f64;
    ds.set_geo_transform(&[-45.0, passo, 0.0, -20.0, 0.0, -passo])
        .unwrap();
    ds.set_spatial_ref(&SpatialRef::from_epsg(4326).unwrap())
        .unwrap();
    let mut banda = ds.rasterband(1).unwrap();
    banda.set_no_data_value(Some(NODATA)).unwrap();
    let valores: Vec<f32> = (0..lado * lado).map(|i| (i % 251) as f32).collect();
    banda
        .write(
            (0, 0),
            (lado, lado),
            &mut Buffer::new((lado, lado), valores),
        )
        .unwrap();
}

/// Copia o GeoTIFF para COG (driver COG do GDAL: gera overviews automaticamente, sem compressão).
fn criar_cog(origem: &Path, destino: &Path, bloco: u32) {
    let ds = gdal::Dataset::open(origem).unwrap();
    let cog = DriverManager::get_driver_by_name("COG").unwrap();
    let mut opcoes = CslStringList::new();
    opcoes.add_string("COMPRESS=NONE").unwrap();
    opcoes.add_string(&format!("BLOCKSIZE={bloco}")).unwrap();
    ds.create_copy(&cog, destino, &opcoes).unwrap();
}

fn metadado() -> MetadadoRaster {
    MetadadoRaster {
        srid: 4326,
        bandas: 1,
        nodata: Some(NODATA),
        fonte: "Levantamento sintetico".into(),
        data_referencia: Some("2026-01-15".into()),
        unidade: "mm".into(),
        metodo: "Interpolacao sintetica".into(),
    }
}

/// Coluna e linha do tile Web Mercator que contém (lon, lat) no zoom `z`.
fn tile_de(lon: f64, lat: f64, z: u32) -> (u32, u32) {
    let n = f64::from(1_u32 << z);
    let x = ((lon + 180.0) / 360.0 * n).floor();
    let rad = lat.to_radians();
    let y = ((1.0 - (rad.tan() + 1.0 / rad.cos()).ln() / std::f64::consts::PI) / 2.0 * n).floor();
    (x as u32, y as u32)
}

/// Bytes lidos pelo processo (syscalls de leitura, `rchar` de /proc/self/io).
fn rchar() -> u64 {
    fs::read_to_string("/proc/self/io")
        .unwrap()
        .lines()
        .find_map(|linha| linha.strip_prefix("rchar:"))
        .and_then(|valor| valor.trim().parse().ok())
        .expect("rchar em /proc/self/io")
}

fn zerar_pico_de_memoria() {
    fs::write("/proc/self/clear_refs", "5").expect("zerar VmHWM em /proc/self/clear_refs");
}

/// Pico de memória do processo desde o último zeramento (VmHWM), em KiB.
fn pico_de_memoria_kib() -> u64 {
    fs::read_to_string("/proc/self/status")
        .unwrap()
        .lines()
        .find_map(|linha| linha.strip_prefix("VmHWM:"))
        .and_then(|valor| valor.trim().trim_end_matches("kB").trim().parse().ok())
        .expect("VmHWM em /proc/self/status")
}

fn medir_cog(nome: &str, z: u32) {
    let dir = diretorio(nome);
    let tiff = dir.join("mdt.tif");
    let cog = dir.join("mdt-cog.tif");
    criar_tiff(&tiff);
    criar_cog(&tiff, &cog, 64);
    fs::remove_file(&tiff).unwrap();
    let (x, y) = tile_de(-44.0, -21.0, z);

    // Chamada fria: a leitura de I/O do processo para este tile, sem cache do GDAL.
    zerar_pico_de_memoria();
    let antes = rchar();
    let primeiro = renderizar_tile(&cog, &metadado(), z, x, y).unwrap();
    let io_frio = rchar() - antes;
    assert!(matches!(primeiro, ResultadoTile::Desenhado { .. }));

    // Chamadas quentes: p95 e pico de memória.
    let mut tempos = Vec::with_capacity(REPETICOES);
    for _ in 0..REPETICOES {
        let inicio = Instant::now();
        renderizar_tile(&cog, &metadado(), z, x, y).unwrap();
        tempos.push(inicio.elapsed());
    }
    let memoria = pico_de_memoria_kib();
    tempos.sort();
    let p95 = tempos[(REPETICOES * 95).div_ceil(100) - 1];
    eprintln!(
        "medido COG 2048 z={z}: io_frio_bytes={io_frio} (limite {LIMITE_BYTES_TILE}) p95={p95:?} (limite {P95_MAXIMO:?}) pico_memoria_kib={memoria} (limite {MEMORIA_MAXIMA_KIB})"
    );
    assert!(
        io_frio <= LIMITE_BYTES_TILE,
        "I/O frio {io_frio} acima de 1 MiB no zoom {z}"
    );
    assert!(
        p95 <= P95_MAXIMO,
        "p95 acima do limite no zoom {z}: {p95:?}"
    );
    assert!(
        memoria <= MEMORIA_MAXIMA_KIB,
        "pico de memória {memoria} KiB no zoom {z}"
    );
}

#[test]
fn cog_2048_com_overview_lê_até_1_mib_no_zoom_6() {
    medir_cog("cog-z6", 6);
}

#[test]
fn cog_2048_com_overview_lê_até_1_mib_no_zoom_10() {
    medir_cog("cog-z10", 10);
}

#[test]
fn tiff_2048_sem_overview_no_zoom_6_e_recusado_e_nao_le_a_janela_inteira() {
    let dir = diretorio("tiff-z6");
    let tiff = dir.join("mdt.tif");
    criar_tiff(&tiff);
    let (x, y) = tile_de(-44.0, -21.0, 6);
    let antes = rchar();
    let resultado = renderizar_tile(&tiff, &metadado(), 6, x, y);
    let io = rchar() - antes;
    assert_eq!(resultado.unwrap_err(), ErroRaster::SemVisaoGeral);
    // Recusa antes do buffer: o processo não lê a janela de ~32 MB.
    assert!(io < 1024 * 1024, "recusa sem overview leu {io} bytes");
}

#[test]
fn tiff_2048_sem_overview_no_zoom_10_passa_pela_janela_pequena() {
    let dir = diretorio("tiff-z10");
    let tiff = dir.join("mdt.tif");
    criar_tiff(&tiff);
    let (x, y) = tile_de(-44.0, -21.0, 10);
    let resultado = renderizar_tile(&tiff, &metadado(), 10, x, y).unwrap();
    assert!(matches!(resultado, ResultadoTile::Desenhado { .. }));
}

/// Consulta pontual (uma célula, R21/R24) em COG de bloco 64 e 512×512: I/O frio ≤ 64 KiB e p95 ≤ 500 ms por consulta.
/// Por que 512 e não 2048: o GDAL lê as tabelas de offset/tamanho de cada bloco ao abrir, e o número de blocos cresce
/// com o lado. No CI, GDAL 3.8.4 (Ubuntu 24.04, runner do job rust) leu 73712 bytes com o 2048 de bloco 32 (4096 blocos),
/// medido antes da troca para bloco 64; 512 tem 64 blocos de 64×64. Medição de bloco 64 registrada em 2026-12-22: 28 794
/// bytes a frio com o PROJ já carregado (rc 0). A exigência de gerar COG de bloco ≤ 64 px é da ingestão (backlog da 023).
#[test]
fn consulta_pontual_no_cog_512_bloco_64_le_ate_64_kib_e_p95_ate_500_ms() {
    use banco::raster::{Amostragem, Origem, ResultadoCelula, consultar_celula};
    let dir = diretorio("consulta");
    let tiff = dir.join("mdt.tif");
    let cog = dir.join("mdt-cog.tif");
    criar_tiff_de_lado(&tiff, 512);
    criar_cog(&tiff, &cog, 64);
    // Processo aquecido: a primeira consulta de um processo carrega o PROJ (proj.db) para resolver o SRS, uma vez
    // por processo. Medido em processo novo, sem o aquecimento: 558957 bytes na primeira consulta e 16498 na
    // segunda (GDAL 3.12.2, local). No CI (GDAL 3.8.4) a primeira leu 51323. Esse custo é do processo, não da
    // consulta; R21 mede o I/O por consulta com o processo quente e o arquivo frio. O aquecimento lê o TIFF de
    // origem, não o COG medido.
    assert!(
        consultar_celula(
            &tiff,
            &metadado(),
            4326,
            -44.25,
            -21.25,
            Amostragem::VizinhoMaisProximo
        )
        .is_ok()
    );
    fs::remove_file(&tiff).unwrap();
    zerar_pico_de_memoria();
    let antes = rchar();
    let primeira = consultar_celula(
        &cog,
        &metadado(),
        4326,
        -44.25,
        -21.25,
        Amostragem::VizinhoMaisProximo,
    );
    let io_frio = rchar() - antes;
    // Coluna 192 e linha 320 do COG 512 (origem -45, passo 2/512): índice 320×512+192 = 164032, 164032 % 251 = 129.
    let esperado = ResultadoCelula::Valor {
        valor: 129.0,
        origem: Origem::Estimativa,
    };
    assert_eq!(primeira.unwrap(), esperado);
    let mut tempos = Vec::with_capacity(REPETICOES);
    for _ in 0..REPETICOES {
        let inicio = Instant::now();
        let repeticao = consultar_celula(
            &cog,
            &metadado(),
            4326,
            -44.25,
            -21.25,
            Amostragem::VizinhoMaisProximo,
        )
        .unwrap();
        assert_eq!(repeticao, esperado);
        tempos.push(inicio.elapsed());
    }
    tempos.sort();
    let p95 = tempos[(REPETICOES * 95).div_ceil(100) - 1];
    eprintln!(
        "medido consulta pontual COG 512: io_frio_bytes={io_frio} (limite 65536) p95={p95:?} (limite 500ms)"
    );
    assert!(io_frio <= 64 * 1024, "consulta pontual leu {io_frio} bytes");
    assert!(
        p95 <= Duration::from_millis(500),
        "p95 da consulta: {p95:?}"
    );
}

/// CRS da coordenada diferente do raster (4674 sobre raster 4326): o caminho com transformação continua, o valor
/// é o mesmo do caminho sem conversão e o processo carrega o PROJ (leitura acima de 32 KiB a frio).
#[test]
fn crs_diferente_do_raster_transforma_e_da_o_mesmo_valor() {
    use banco::raster::{Amostragem, consultar_celula};
    let dir = diretorio("crs-diferente");
    let tiff = dir.join("mdt.tif");
    let cog = dir.join("mdt-cog.tif");
    criar_tiff(&tiff);
    criar_cog(&tiff, &cog, 32);
    fs::remove_file(&tiff).unwrap();
    let mesmo = consultar_celula(
        &cog,
        &metadado(),
        4326,
        -44.25,
        -21.25,
        Amostragem::VizinhoMaisProximo,
    )
    .unwrap();
    let antes = rchar();
    let diferente = consultar_celula(
        &cog,
        &metadado(),
        4674,
        -44.25,
        -21.25,
        Amostragem::VizinhoMaisProximo,
    )
    .unwrap();
    let io = rchar() - antes;
    assert_eq!(mesmo, diferente);
    assert!(
        io > 32 * 1024,
        "CRS diferente não carregou a transformação: {io} bytes"
    );
}

// Spec 020: escala do geotransform não finita ou zero não é raster georreferenciado. Antes, NaN passava pela
// faixa e o cast para índice lia a célula 0,0; zero dava divisão por zero. Origem NaN também lia a célula 0,0.
// Todos têm de recusar com GeoTransformNaoSuportado.
#[test]
fn consulta_recusa_geotransform_com_escala_nan_ou_zero() {
    use banco::raster::{Amostragem, ErroRaster, consultar_celula};
    for (nome, gt) in [
        ("nan", [-45.0, f64::NAN, 0.0, -20.0, 0.0, -0.5]),
        ("zero", [-45.0, 0.5, 0.0, -20.0, 0.0, 0.0]),
        ("origem-nan", [f64::NAN, 0.5, 0.0, -20.0, 0.0, -0.5]),
    ] {
        let dir = diretorio(&format!("gt-{nome}"));
        let tiff = dir.join("sem-escala.tif");
        let driver = DriverManager::get_driver_by_name("GTiff").unwrap();
        let mut ds = driver
            .create_with_band_type::<f32, _>(&tiff, 4, 4, 1)
            .unwrap();
        ds.set_geo_transform(&gt).unwrap();
        ds.set_spatial_ref(&SpatialRef::from_epsg(4326).unwrap())
            .unwrap();
        drop(ds);
        let resultado = consultar_celula(
            &tiff,
            &metadado(),
            4326,
            -44.5,
            -20.5,
            Amostragem::VizinhoMaisProximo,
        );
        assert!(
            matches!(resultado, Err(ErroRaster::GeoTransformNaoSuportado)),
            "escala {nome}: {resultado:?}"
        );
    }
}

// Spec 020: `bytes_lidos` reporta a janela efetivamente lida. No overview, é a janela do overview, não a nativa.
#[test]
fn tile_com_overview_reporta_bytes_da_janela_lida() {
    let dir = diretorio("bytes-lidos");
    let tiff = dir.join("mdt.tif");
    let cog = dir.join("mdt-cog.tif");
    criar_tiff(&tiff);
    criar_cog(&tiff, &cog, 64);
    let (x, y) = tile_de(-44.0, -21.0, 6);
    let ResultadoTile::Desenhado { bytes_lidos, .. } =
        renderizar_tile(&cog, &metadado(), 6, x, y).unwrap()
    else {
        panic!("tile esperado desenhado");
    };
    // Janela do overview 248×255 (medida), 8 bytes por célula. A nativa daria 32266080 (janela 2000×2000 aprox., medida).
    assert_eq!(bytes_lidos, (248 * 255 * 8) as u64);
}
