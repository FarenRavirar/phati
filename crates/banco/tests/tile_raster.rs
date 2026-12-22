// Spec 020 T5.5.3 (R21, R22, R26): tile PNG gerado no servidor a partir do raster catalogado.
// GeoTIFF sintético 4x4 criado pelo GDAL do sistema; sem banco (a autorização é testada no crate web).

use banco::raster::{ErroRaster, MetadadoRaster, ResultadoTile, renderizar_tile};
use gdal::DriverManager;
use gdal::raster::Buffer;
use gdal::spatial_ref::SpatialRef;
use std::fs;
use std::path::Path;

#[path = "support/dir_temp.rs"]
mod dir_temp;
use dir_temp::DirTemp;

const NODATA: f64 = -9999.0;
const ASSINATURA_PNG: [u8; 8] = [137, 80, 78, 71, 13, 10, 26, 10];
const UM_MIB: u64 = 1024 * 1024;

fn diretorio(nome: &str) -> DirTemp {
    DirTemp::novo(&format!("tile-{nome}"))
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
// Grava no diretório do próprio teste (dono do guard), que não pode ser apagado aqui.
fn alfas_do_png(png: &[u8], dir: &Path) -> (usize, usize) {
    let caminho = dir.join("tile.png");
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
    let (zero, cheio) = alfas_do_png(&png, &raiz);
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
    let (zero, _) = alfas_do_png(&png, &raiz);
    assert_eq!(
        zero,
        256 * 256,
        "nodata total exige alfa zero em todos os pixels"
    );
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

const RAIO_MERCATOR: f64 = 20_037_508.342_789_244;

// GeoTIFF quadrado em EPSG:3857 cobrindo o mundo inteiro: o tile 0/0/0 cobre o raster todo, sem recorte.
fn criar_mundo_3857(caminho: &Path, lado: usize, valores: Vec<f64>, overviews: &[i32]) {
    let driver = DriverManager::get_driver_by_name("GTiff").unwrap();
    let mut ds = driver
        .create_with_band_type::<f64, _>(caminho, lado, lado, 1)
        .unwrap();
    let passo = 2.0 * RAIO_MERCATOR / lado as f64;
    ds.set_geo_transform(&[-RAIO_MERCATOR, passo, 0.0, RAIO_MERCATOR, 0.0, -passo])
        .unwrap();
    ds.set_spatial_ref(&SpatialRef::from_epsg(3857).unwrap())
        .unwrap();
    {
        let mut banda = ds.rasterband(1).unwrap();
        banda.set_no_data_value(Some(NODATA)).unwrap();
        banda
            .write(
                (0, 0),
                (lado, lado),
                &mut Buffer::new((lado, lado), valores),
            )
            .unwrap();
    }
    if !overviews.is_empty() {
        ds.build_overviews("NEAREST", overviews, &[]).unwrap();
    }
}

fn metadado_3857() -> MetadadoRaster {
    MetadadoRaster {
        srid: 3857,
        ..metadado()
    }
}

// Decodifica o PNG pelo GDAL e devolve os tons de cinza da banda 1 (256×256, linha a linha).
fn cinza_do_png(png: &[u8], nome: &str) -> Vec<u8> {
    let dir = diretorio(nome);
    let caminho = dir.join("tile.png");
    fs::write(&caminho, png).unwrap();
    let ds = gdal::Dataset::open(&caminho).unwrap();
    ds.rasterband(1)
        .unwrap()
        .read_as::<u8>((0, 0), (256, 256), (256, 256), None)
        .unwrap()
        .data()
        .to_vec()
}

// Raster 3×3 com valores 10..90 (linha a linha). Cada célula ocupa uma faixa de tile; o centro dela no
// tile 256 é o pixel (2k+1)·256/6. Tons esperados: (valor − 10) / 80 × 255, arredondado.
#[test]
fn tile_grava_o_tom_de_cada_celula_do_raster_3x3_no_centro_da_sua_faixa() {
    let raiz = diretorio("mosaico");
    let caminho = raiz.join("mosaico.tif");
    let valores: Vec<f64> = (1..=9).map(|i| f64::from(i) * 10.0).collect();
    criar_mundo_3857(&caminho, 3, valores, &[]);

    let ResultadoTile::Desenhado { png, .. } =
        renderizar_tile(&caminho, &metadado_3857(), 0, 0, 0).unwrap()
    else {
        panic!("tile que cobre o raster deve ser desenhado");
    };
    let cinza = cinza_do_png(&png, "mosaico-png");
    const ESPERADO: [u8; 9] = [0, 32, 64, 96, 128, 159, 191, 223, 255];
    for linha in 0..3 {
        for coluna in 0..3 {
            let pixel_linha = (2 * linha + 1) * 256 / 6;
            let pixel_coluna = (2 * coluna + 1) * 256 / 6;
            assert_eq!(
                cinza[pixel_linha * 256 + pixel_coluna],
                ESPERADO[linha * 3 + coluna],
                "tom da célula ({linha},{coluna})"
            );
        }
    }
}

// Pirâmide incompleta (só fator 2) não libera tile de 2048 px: a janela no nível 2 tem 1024×1024 f64 (8 MiB).
// Com fator 8 (o nível que o buffer 256 pede), a janela é 256×256 e cabe no limite.
#[test]
fn tile_com_pirâmide_incompleta_e_recusado_e_pirâmide_que_cabe_e_desenhada() {
    let valores = || {
        (0..2048 * 2048)
            .map(|i| (i % 251) as f64)
            .collect::<Vec<f64>>()
    };
    let raiz = diretorio("piramide");
    let incompleta = raiz.join("so_fator_2.tif");
    criar_mundo_3857(&incompleta, 2048, valores(), &[2]);
    assert_eq!(
        renderizar_tile(&incompleta, &metadado_3857(), 0, 0, 0).unwrap_err(),
        ErroRaster::SemVisaoGeral
    );

    let completa = raiz.join("fatores_2_4_8.tif");
    criar_mundo_3857(&completa, 2048, valores(), &[2, 4, 8]);
    assert!(matches!(
        renderizar_tile(&completa, &metadado_3857(), 0, 0, 0).unwrap(),
        ResultadoTile::Desenhado { .. }
    ));
}

// GeoTIFF retangular em EPSG:3857 cobrindo o mundo inteiro (pixel de largura e altura diferentes). Com `largura` e
// `altura`, o tile 0/0/0 lê a janela inteira: 2048×256 dá janela retangular de 8:1 nos eixos.
fn criar_mundo_3857_retangular(
    caminho: &Path,
    largura: usize,
    altura: usize,
    valores: Vec<f64>,
    overviews: &[i32],
) {
    let driver = DriverManager::get_driver_by_name("GTiff").unwrap();
    let mut ds = driver
        .create_with_band_type::<f64, _>(caminho, largura, altura, 1)
        .unwrap();
    let passo_x = 2.0 * RAIO_MERCATOR / largura as f64;
    let passo_y = 2.0 * RAIO_MERCATOR / altura as f64;
    ds.set_geo_transform(&[-RAIO_MERCATOR, passo_x, 0.0, RAIO_MERCATOR, 0.0, -passo_y])
        .unwrap();
    ds.set_spatial_ref(&SpatialRef::from_epsg(3857).unwrap())
        .unwrap();
    {
        let mut banda = ds.rasterband(1).unwrap();
        banda.set_no_data_value(Some(NODATA)).unwrap();
        banda
            .write(
                (0, 0),
                (largura, altura),
                &mut Buffer::new((largura, altura), valores),
            )
            .unwrap();
    }
    if !overviews.is_empty() {
        ds.build_overviews("NEAREST", overviews, &[]).unwrap();
    }
}

// Janela 2048×256 (8:1): o GDAL lê o nível nativo (o eixo mais fino pede fator 1), 4 MiB de f64, acima de 1 MiB.
// Medido na sonda com pirâmide 2/4/8: 4805658 bytes lidos. A checagem que usava o eixo mais reduzido (fator 8)
// aprovava com 64 KiB estimados, e o tile lia 4,8 MB.
#[test]
fn janela_retangular_2048_por_256_com_piramide_2_4_8_e_recusada() {
    let raiz = diretorio("retangular-2048x256");
    let caminho = raiz.join("faixa.tif");
    let valores = (0..2048 * 256)
        .map(|i| (i % 251) as f64)
        .collect::<Vec<f64>>();
    criar_mundo_3857_retangular(&caminho, 2048, 256, valores, &[2, 4, 8]);
    assert_eq!(
        renderizar_tile(&caminho, &metadado_3857(), 0, 0, 0).unwrap_err(),
        ErroRaster::SemVisaoGeral
    );
}

// Regressão (revisão, raster.rs ~707): raster 1024×426 com overview 2× e tile 0/0/0. A razão 2 / (426/256) = 1,2019
// ficava de fora com limiar 1,2 e o tile era recusado. Agora o overview é lido explicitamente: o tile cobre o mundo
// todo, então os 256×256 pixels saem opacos. Antes da correção a chamada devolvia SemVisaoGeral.
#[test]
fn janela_retangular_1024_por_426_com_overview_2_e_desenhada_pelo_overview() {
    let raiz = diretorio("retangular-1024x426");
    let caminho = raiz.join("faixa.tif");
    let valores = (0..1024 * 426)
        .map(|i| (i % 251) as f64)
        .collect::<Vec<f64>>();
    criar_mundo_3857_retangular(&caminho, 1024, 426, valores, &[2]);
    let ResultadoTile::Desenhado { png, .. } =
        renderizar_tile(&caminho, &metadado_3857(), 0, 0, 0).unwrap()
    else {
        panic!("overview 2× de raster 1024×426 cabe no limite e deve desenhar");
    };
    let (_, cheio) = alfas_do_png(&png, &raiz);
    assert_eq!(cheio, 256 * 256, "raster cobre o mundo: todo pixel opaco");
}
