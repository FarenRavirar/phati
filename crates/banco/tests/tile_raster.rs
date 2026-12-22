// Spec 020 T5.5.3 (R21, R22, R26): tile PNG gerado no servidor a partir do raster catalogado.
// GeoTIFF sintético 4x4 criado pelo GDAL do sistema; sem banco (a autorização é testada no crate web).

use banco::raster::{ErroRaster, MetadadoRaster, ResultadoTile, renderizar_tile};
use gdal::DriverManager;
use gdal::raster::Buffer;
use gdal::spatial_ref::SpatialRef;
use std::fs;
use std::path::{Path, PathBuf};

const NODATA: f64 = -9999.0;
const ASSINATURA_PNG: [u8; 8] = [137, 80, 78, 71, 13, 10, 26, 10];
const UM_MIB: u64 = 1024 * 1024;

fn diretorio(nome: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("phati020-tile-{nome}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

// Origem (-45, -20), célula de 0,5 grau, EPSG:4326. Com `todo_nodata`, a banda inteira é nodata.
fn criar_raster(caminho: &Path, todo_nodata: bool) {
    let driver = DriverManager::get_driver_by_name("GTiff").unwrap();
    let mut ds = driver
        .create_with_band_type::<f64, _>(caminho, 4, 4, 1)
        .unwrap();
    ds.set_geo_transform(&[-45.0, 0.5, 0.0, -20.0, 0.0, -0.5])
        .unwrap();
    ds.set_spatial_ref(&SpatialRef::from_epsg(4326).unwrap())
        .unwrap();
    let mut banda = ds.rasterband(1).unwrap();
    banda.set_no_data_value(Some(NODATA)).unwrap();
    let valores: Vec<f64> = (0..16)
        .map(|i| {
            if todo_nodata || i == 0 {
                NODATA
            } else {
                f64::from(i)
            }
        })
        .collect();
    banda
        .write((0, 0), (4, 4), &mut Buffer::new((4, 4), valores))
        .unwrap();
    drop(ds);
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

// Coluna e linha do tile Web Mercator (slippy map) que contém a coordenada.
fn tile_de(lon: f64, lat: f64, z: u32) -> (u32, u32) {
    let n = f64::from(1_u32 << z);
    let x = ((lon + 180.0) / 360.0 * n).floor();
    let rad = lat.to_radians();
    let y = ((1.0 - (rad.tan() + 1.0 / rad.cos()).ln() / std::f64::consts::PI) / 2.0 * n).floor();
    (x as u32, y as u32)
}

// Decodifica o PNG pelo GDAL e conta pixels com alfa 0 e alfa 255 (faixa de transparência).
fn alfas_do_png(png: &[u8], nome: &str) -> (usize, usize) {
    let caminho = diretorio(nome).join("tile.png");
    fs::write(&caminho, png).unwrap();
    let ds = gdal::Dataset::open(&caminho).unwrap();
    assert_eq!(ds.raster_count(), 4, "PNG deve ter 4 bandas RGBA");
    let alfa = ds
        .rasterband(4)
        .unwrap()
        .read_as::<u8>((0, 0), (256, 256), (256, 256), None)
        .unwrap();
    let zero = alfa.data().iter().filter(|&&a| a == 0).count();
    let cheio = alfa.data().iter().filter(|&&a| a == 255).count();
    (zero, cheio)
}

#[test]
fn caminho_feliz_gera_png_rgba_com_pixels_do_raster_e_transparencia_fora() {
    let raiz = diretorio("feliz");
    let caminho = raiz.join("mdt.tif");
    criar_raster(&caminho, false);
    let (x, y) = tile_de(-44.0, -21.0, 6);

    let resultado = renderizar_tile(&caminho, &metadado(), 6, x, y).unwrap();
    let ResultadoTile::Desenhado { png, bytes_lidos } = resultado else {
        panic!("tile que cobre o raster deve ser desenhado");
    };
    assert_eq!(&png[..8], &ASSINATURA_PNG, "assinatura PNG");
    let (zero, cheio) = alfas_do_png(&png, "feliz");
    assert!(cheio > 0, "pixels do raster devem ser opacos");
    assert!(zero > 0, "pixels fora do raster devem ser transparentes");
    assert!(
        bytes_lidos <= UM_MIB,
        "janela lida acima de 1 MiB: {bytes_lidos}"
    );
}

#[test]
fn nodata_total_sai_como_png_transparente_e_nao_como_erro() {
    let raiz = diretorio("nodata");
    let caminho = raiz.join("vazio.tif");
    criar_raster(&caminho, true);
    let (x, y) = tile_de(-44.0, -21.0, 6);

    let ResultadoTile::Desenhado { png, .. } =
        renderizar_tile(&caminho, &metadado(), 6, x, y).unwrap()
    else {
        panic!("nodata total ainda é tile desenhado");
    };
    let (_, cheio) = alfas_do_png(&png, "nodata");
    assert_eq!(cheio, 0, "nodata total não pode ter pixel opaco");
}

#[test]
fn tile_fora_da_extensao_e_estado_proprio_e_nao_erro() {
    let raiz = diretorio("fora");
    let caminho = raiz.join("mdt.tif");
    criar_raster(&caminho, false);
    // Tile no canto oposto do mundo: nenhum centro cai dentro do raster.
    let resultado = renderizar_tile(&caminho, &metadado(), 6, 0, 0).unwrap();
    assert_eq!(resultado, ResultadoTile::ForaDaExtensao);
}

#[test]
fn caminho_infeliz_tile_inexistente_por_zoom_ou_indice_e_recusado() {
    let raiz = diretorio("invalido");
    let caminho = raiz.join("mdt.tif");
    criar_raster(&caminho, false);
    assert_eq!(
        renderizar_tile(&caminho, &metadado(), 6, 64, 0).unwrap_err(),
        ErroRaster::TileInvalido
    );
    assert_eq!(
        renderizar_tile(&caminho, &metadado(), 6, 0, 64).unwrap_err(),
        ErroRaster::TileInvalido
    );
    assert_eq!(
        renderizar_tile(&caminho, &metadado(), 23, 0, 0).unwrap_err(),
        ErroRaster::TileInvalido
    );
}

#[test]
fn caminho_infeliz_srid_divergente_e_metadado_incompleto_nao_desenham() {
    let raiz = diretorio("srid");
    let caminho = raiz.join("mdt.tif");
    criar_raster(&caminho, false);
    let (x, y) = tile_de(-44.0, -21.0, 6);
    let mut srid_errado = metadado();
    srid_errado.srid = 4674;
    assert_eq!(
        renderizar_tile(&caminho, &srid_errado, 6, x, y).unwrap_err(),
        ErroRaster::SridDivergente
    );
    let mut sem_nodata = metadado();
    sem_nodata.nodata = None;
    assert_eq!(
        renderizar_tile(&caminho, &sem_nodata, 6, x, y).unwrap_err(),
        ErroRaster::MetadadoIncompleto("nodata")
    );
}
