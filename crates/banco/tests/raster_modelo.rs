// Spec 020 T5.5.1 (R21, R25, R26): caminho privado, formato GDAL e metadado obrigatório do raster.
// Sem banco: o teste cria um GeoTIFF sintético pequeno com o GDAL do sistema (crate `gdal`).

use banco::raster::{
    ErroRaster, Formato, MetadadoRaster, ler_formato, resolver_caminho_privado,
    validar_caminho_relativo, validar_metadado,
};
use gdal::DriverManager;
use gdal::spatial_ref::SpatialRef;
use std::fs;
use std::path::Path;

#[path = "support/dir_temp.rs"]
mod dir_temp;
use dir_temp::DirTemp;

// Diretório próprio por teste, removido no Drop (inclusive em falha de asserção).
fn diretorio(nome: &str) -> DirTemp {
    DirTemp::novo(&format!("raster-{nome}"))
}

// GeoTIFF sintético 4x4, 1 banda, nodata explícito e EPSG:4326.
fn criar_geotiff(caminho: &Path) {
    let driver = DriverManager::get_driver_by_name("GTiff").unwrap();
    let mut ds = driver
        .create_with_band_type::<u8, _>(caminho, 4, 4, 1)
        .unwrap();
    ds.set_geo_transform(&[-45.0, 0.5, 0.0, -20.0, 0.0, -0.5])
        .unwrap();
    ds.set_spatial_ref(&SpatialRef::from_epsg(4326).unwrap())
        .unwrap();
    let mut banda = ds.rasterband(1).unwrap();
    banda.set_no_data_value(Some(255.0)).unwrap();
    drop(ds);
}

fn metadado_completo() -> MetadadoRaster {
    MetadadoRaster {
        srid: 4326,
        bandas: 1,
        nodata: Some(255.0),
        fonte: "Levantamento sintetico".into(),
        data_referencia: Some("2026-01-15".into()),
        unidade: "m".into(),
        metodo: "Interpolacao sintetica".into(),
    }
}

#[test]
fn caminho_feliz_resolve_geotiff_dentro_da_raiz_e_le_formato() {
    let raiz = diretorio("feliz");
    fs::create_dir_all(raiz.join("fazenda")).unwrap();
    criar_geotiff(&raiz.join("fazenda/mdt.tif"));

    validar_caminho_relativo("fazenda/mdt.tif").unwrap();
    let caminho = resolver_caminho_privado(&raiz, "fazenda/mdt.tif").unwrap();
    assert!(caminho.starts_with(fs::canonicalize(&raiz).unwrap()));
    assert_eq!(ler_formato(&caminho).unwrap(), Formato::GeoTiff);
    assert_eq!(Formato::GeoTiff.como_texto(), "geotiff");
    validar_metadado(&metadado_completo()).unwrap();
}

#[test]
fn caminho_relativo_hostil_e_recusado_sem_tocar_no_disco() {
    for hostil in [
        "../fora.tif",
        "a/../../fora.tif",
        "/etc/passwd.tif",
        "",
        "a\0b.tif",
        "arquivo.txt",
        "sem-extensao",
    ] {
        assert_eq!(
            validar_caminho_relativo(hostil),
            Err(ErroRaster::CaminhoInvalido),
            "deveria recusar {hostil:?}"
        );
    }
}

#[test]
fn ausente_symlink_e_saida_da_raiz_sao_recusados() {
    let raiz = diretorio("infeliz");
    let fora = diretorio("infeliz-fora");
    criar_geotiff(&fora.join("externo.tif"));

    // Ausente: nenhum arquivo com esse nome na raiz.
    assert_eq!(
        resolver_caminho_privado(&raiz, "nao-existe.tif"),
        Err(ErroRaster::Ausente)
    );

    // Symlink do próprio arquivo apontando para fora: recusado antes de seguir o alvo.
    std::os::unix::fs::symlink(fora.join("externo.tif"), raiz.join("link.tif")).unwrap();
    assert_eq!(
        resolver_caminho_privado(&raiz, "link.tif"),
        Err(ErroRaster::Symlink)
    );

    // Diretório intermediário é symlink para fora: o arquivo real canonizado sai da raiz.
    std::os::unix::fs::symlink(&fora, raiz.join("dir_link")).unwrap();
    assert_eq!(
        resolver_caminho_privado(&raiz, "dir_link/externo.tif"),
        Err(ErroRaster::CaminhoFora)
    );
}

#[test]
fn diretorio_intermediario_symlink_para_dentro_da_raiz_e_recusado() {
    let raiz = diretorio("symlink-interno");
    fs::create_dir_all(raiz.join("real")).unwrap();
    criar_geotiff(&raiz.join("real").join("mdt.tif"));
    // Symlink de diretório apontando para dentro da raiz: o alvo fica na raiz, mas o caminho passa por link.
    std::os::unix::fs::symlink(raiz.join("real"), raiz.join("atalho")).unwrap();
    assert_eq!(
        resolver_caminho_privado(&raiz, "atalho/mdt.tif"),
        Err(ErroRaster::Symlink)
    );
    // Caminho direto ao mesmo arquivo, sem link no meio, segue aceito.
    assert!(resolver_caminho_privado(&raiz, "real/mdt.tif").is_ok());
}

#[test]
fn formato_que_nao_e_geotiff_e_recusado() {
    let raiz = diretorio("formato");
    // Texto com extensão .tif: o GDAL não abre como raster.
    fs::write(raiz.join("falso.tif"), b"isto nao e um raster").unwrap();
    let caminho = resolver_caminho_privado(&raiz, "falso.tif").unwrap();
    assert_eq!(ler_formato(&caminho), Err(ErroRaster::FormatoNaoSuportado));
}

#[test]
fn metadado_incompleto_falha_em_cada_campo_obrigatorio() {
    let casos: [(MetadadoRaster, &str); 7] = [
        (
            MetadadoRaster {
                srid: 0,
                ..metadado_completo()
            },
            "srid",
        ),
        (
            MetadadoRaster {
                bandas: 0,
                ..metadado_completo()
            },
            "bandas",
        ),
        (
            MetadadoRaster {
                nodata: None,
                ..metadado_completo()
            },
            "nodata",
        ),
        (
            MetadadoRaster {
                fonte: "  ".into(),
                ..metadado_completo()
            },
            "fonte",
        ),
        (
            MetadadoRaster {
                data_referencia: None,
                ..metadado_completo()
            },
            "data_referencia",
        ),
        (
            MetadadoRaster {
                unidade: String::new(),
                ..metadado_completo()
            },
            "unidade",
        ),
        (
            MetadadoRaster {
                metodo: String::new(),
                ..metadado_completo()
            },
            "metodo",
        ),
    ];
    for (metadado, campo) in casos {
        assert_eq!(
            validar_metadado(&metadado),
            Err(ErroRaster::MetadadoIncompleto(campo)),
            "campo {campo} deveria recusar"
        );
    }
}
