// Spec 020 T5.5.2 (R21, R24, R25): leitura pontual de célula com estados distintos (valor, nodata, fora)
// e origem "Estimativa". Usa um GeoTIFF sintético 4x4 criado pelo GDAL do sistema; sem banco.

use banco::raster::{
    Amostragem, ErroRaster, MetadadoRaster, Origem, ResultadoCelula, consultar_celula,
};
use gdal::DriverManager;
use gdal::raster::Buffer;
use gdal::spatial_ref::SpatialRef;
use std::fs;
use std::path::{Path, PathBuf};

const NODATA: f64 = -9999.0;

fn diretorio(nome: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("phati020-consulta-{nome}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

// Origem (-45, -20), célula de 0,5 grau, EPSG:4326. Índice = linha * 4 + coluna.
// idx 9 (coluna 1, linha 2) = 7,5; idx 0 = nodata; idx 5 = 0,0 (zero é valor, não ausência).
fn criar_raster(caminho: &Path, rotacionado: bool) {
    let driver = DriverManager::get_driver_by_name("GTiff").unwrap();
    let mut ds = driver
        .create_with_band_type::<f64, _>(caminho, 4, 4, 1)
        .unwrap();
    let cisalhamento = if rotacionado { 0.1 } else { 0.0 };
    ds.set_geo_transform(&[-45.0, 0.5, cisalhamento, -20.0, 0.0, -0.5])
        .unwrap();
    ds.set_spatial_ref(&SpatialRef::from_epsg(4326).unwrap())
        .unwrap();
    let mut banda = ds.rasterband(1).unwrap();
    banda.set_no_data_value(Some(NODATA)).unwrap();
    let mut valores = vec![0.0_f64; 16];
    valores[0] = NODATA;
    valores[5] = 0.0;
    valores[9] = 7.5;
    banda
        .write((0, 0), (4, 4), &mut Buffer::new((4, 4), valores))
        .unwrap();
    drop(ds);
}

fn metadado_completo() -> MetadadoRaster {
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

const VIZINHO: Amostragem = Amostragem::VizinhoMaisProximo;

#[test]
fn caminho_feliz_le_a_celula_que_contem_o_ponto_com_origem_estimativa() {
    let raiz = diretorio("feliz");
    let caminho = raiz.join("mdt.tif");
    criar_raster(&caminho, false);

    // Centro da célula (coluna 1, linha 2): lon -44,25 e lat -21,25.
    let r = consultar_celula(
        &caminho,
        &metadado_completo(),
        4326,
        -44.25,
        -21.25,
        VIZINHO,
    )
    .unwrap();
    assert_eq!(
        r,
        ResultadoCelula::Valor {
            valor: 7.5,
            origem: Origem::Estimativa
        }
    );
    assert_eq!(Origem::Estimativa.rotulo(), "Estimativa");
}

#[test]
fn zero_e_valor_e_nodata_do_catalogo_e_estado_proprio() {
    let raiz = diretorio("zero");
    let caminho = raiz.join("mdt.tif");
    criar_raster(&caminho, false);

    // Célula com 0,0 vira Valor, nunca Nodata nem ausência.
    let zero = consultar_celula(
        &caminho,
        &metadado_completo(),
        4326,
        -44.25,
        -20.75,
        VIZINHO,
    )
    .unwrap();
    assert_eq!(
        zero,
        ResultadoCelula::Valor {
            valor: 0.0,
            origem: Origem::Estimativa
        }
    );

    // Célula com o valor de nodata do catálogo: estado Nodata.
    let nodata = consultar_celula(
        &caminho,
        &metadado_completo(),
        4326,
        -44.75,
        -20.25,
        VIZINHO,
    )
    .unwrap();
    assert_eq!(nodata, ResultadoCelula::Nodata);
}

#[test]
fn caminho_infeliz_fora_da_extensao_e_estado_proprio() {
    let raiz = diretorio("fora");
    let caminho = raiz.join("mdt.tif");
    criar_raster(&caminho, false);
    let m = metadado_completo();

    // Longe do raster, do lado oeste, sul e norte.
    assert_eq!(
        consultar_celula(&caminho, &m, 4326, -10.0, -21.0, VIZINHO),
        Ok(ResultadoCelula::ForaDaExtensao)
    );
    assert_eq!(
        consultar_celula(&caminho, &m, 4326, -44.0, -30.0, VIZINHO),
        Ok(ResultadoCelula::ForaDaExtensao)
    );
    assert_eq!(
        consultar_celula(&caminho, &m, 4326, -44.0, -10.0, VIZINHO),
        Ok(ResultadoCelula::ForaDaExtensao)
    );
    // Borda leste exata (-43,0) cai fora: a extensão é semiaberta.
    assert_eq!(
        consultar_celula(&caminho, &m, 4326, -43.0, -21.0, VIZINHO),
        Ok(ResultadoCelula::ForaDaExtensao)
    );
}

#[test]
fn caminho_infeliz_metadado_incompleto_nao_le_o_arquivo() {
    let raiz = diretorio("metadado");
    let caminho = raiz.join("mdt.tif");
    criar_raster(&caminho, false);
    let sem_nodata = MetadadoRaster {
        nodata: None,
        ..metadado_completo()
    };
    assert_eq!(
        consultar_celula(&caminho, &sem_nodata, 4326, -44.25, -21.25, VIZINHO),
        Err(ErroRaster::MetadadoIncompleto("nodata"))
    );
    let sem_metodo = MetadadoRaster {
        metodo: String::new(),
        ..metadado_completo()
    };
    assert_eq!(
        consultar_celula(&caminho, &sem_metodo, 4326, -44.25, -21.25, VIZINHO),
        Err(ErroRaster::MetadadoIncompleto("metodo"))
    );
}

#[test]
fn caminho_infeliz_srid_do_catalogo_diferente_do_arquivo_e_recusado() {
    let raiz = diretorio("srid");
    let caminho = raiz.join("mdt.tif");
    criar_raster(&caminho, false);
    let outro = MetadadoRaster {
        srid: 4674,
        ..metadado_completo()
    };
    assert_eq!(
        consultar_celula(&caminho, &outro, 4326, -44.25, -21.25, VIZINHO),
        Err(ErroRaster::SridDivergente)
    );
}

#[test]
fn caminho_infeliz_amostragem_fora_da_lista_e_recusada() {
    assert_eq!(
        "nearest".parse::<Amostragem>(),
        Ok(Amostragem::VizinhoMaisProximo)
    );
    for proibida in ["bilinear", "cubic", "average", "", "NEAREST"] {
        assert_eq!(
            proibida.parse::<Amostragem>(),
            Err(ErroRaster::AmostragemNaoPermitida),
            "amostragem {proibida:?} deveria ser recusada"
        );
    }
}

#[test]
fn caminho_infeliz_coordenada_nao_finita_nunca_chega_ao_gdal() {
    let raiz = diretorio("nao-finito");
    let caminho = raiz.join("mdt.tif");
    criar_raster(&caminho, false);
    for (lon, lat) in [(f64::NAN, -21.0), (-44.0, f64::INFINITY)] {
        assert_eq!(
            consultar_celula(&caminho, &metadado_completo(), 4326, lon, lat, VIZINHO),
            Err(ErroRaster::CoordenadaInvalida)
        );
    }
}

// Célula com +infinito (não é NaN nem o nodata): não é medição, vira Nodata; antes saía como Valor.
#[test]
fn caminho_infeliz_celula_infinita_vira_nodata_e_nao_valor() {
    let raiz = diretorio("infinita");
    let caminho = raiz.join("mdt.tif");
    criar_raster(&caminho, false);
    let driver = DriverManager::get_driver_by_name("GTiff").unwrap();
    let mut ds = driver
        .create_with_band_type::<f64, _>(&caminho, 4, 4, 1)
        .unwrap();
    ds.set_geo_transform(&[-45.0, 0.5, 0.0, -20.0, 0.0, -0.5])
        .unwrap();
    ds.set_spatial_ref(&SpatialRef::from_epsg(4326).unwrap())
        .unwrap();
    let mut banda = ds.rasterband(1).unwrap();
    banda.set_no_data_value(Some(NODATA)).unwrap();
    // Índice 10 = coluna 2, linha 2: centro em lon -43,75 e lat -21,25.
    let mut valores = vec![0.0_f64; 16];
    valores[10] = f64::INFINITY;
    banda
        .write((0, 0), (4, 4), &mut Buffer::new((4, 4), valores))
        .unwrap();
    drop(ds);
    assert_eq!(
        consultar_celula(
            &caminho,
            &metadado_completo(),
            4326,
            -43.75,
            -21.25,
            VIZINHO
        ),
        Ok(ResultadoCelula::Nodata)
    );
}

#[test]
fn caminho_infeliz_nodata_nao_finito_no_catalogo_e_metadado_incompleto() {
    let raiz = diretorio("nodata-nao-finito");
    let caminho = raiz.join("mdt.tif");
    criar_raster(&caminho, false);
    for nodata in [f64::NAN, f64::INFINITY] {
        let sem_nodata_valido = MetadadoRaster {
            nodata: Some(nodata),
            ..metadado_completo()
        };
        assert_eq!(
            consultar_celula(&caminho, &sem_nodata_valido, 4326, -44.25, -21.25, VIZINHO),
            Err(ErroRaster::MetadadoIncompleto("nodata"))
        );
    }
}

#[test]
fn caminho_infeliz_arquivo_que_nao_e_raster_e_recusado() {
    let raiz = diretorio("formato");
    let caminho = raiz.join("falso.tif");
    fs::write(&caminho, b"isto nao e um raster").unwrap();
    assert_eq!(
        consultar_celula(
            &caminho,
            &metadado_completo(),
            4326,
            -44.25,
            -21.25,
            VIZINHO
        ),
        Err(ErroRaster::FormatoNaoSuportado)
    );
}

#[test]
fn caminho_infeliz_transformacao_com_rotacao_nao_e_lida_como_celula() {
    let raiz = diretorio("rotacao");
    let caminho = raiz.join("girado.tif");
    criar_raster(&caminho, true);
    assert_eq!(
        consultar_celula(
            &caminho,
            &metadado_completo(),
            4326,
            -44.25,
            -21.25,
            VIZINHO
        ),
        Err(ErroRaster::GeoTransformNaoSuportado)
    );
}
