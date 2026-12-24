//! Rasters sintéticos para os testes de tile (spec 020 T5.5.3). Dado sintético: nada de fazenda real.

use axum::Router;
use gdal::{DriverManager, raster::Buffer, spatial_ref::SpatialRef};
use std::{
    fs,
    ops::Deref,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

use super::{banco_apoio, banco_catalogo_isolado, chave_teste};

/// Raster com dado na fazenda 20 da empresa 10 (acesso: pessoas 30 e 31, com perfil Administrador e Curador).
pub const RASTER_OK: i64 = 500;
/// Raster da fazenda 20 com a banda inteira em nodata (tile 200 transparente).
pub const RASTER_VAZIO: i64 = 501;
/// Linha no catálogo com arquivo ausente no disco (tile 500 distinto).
pub const RASTER_SEM_ARQUIVO: i64 = 502;
/// Raster da fazenda 21 da empresa 10 (só a pessoa 30 tem concessão nela).
pub const RASTER_FAZENDA_21: i64 = 503;
/// Raster da fazenda 22 da empresa 11 (pessoa 36).
pub const RASTER_OUTRA_EMPRESA: i64 = 504;

static CONTADOR: AtomicU64 = AtomicU64::new(0);

/// Guarda de diretório temporário: criado vazio e removido no Drop, inclusive em falha de asserção.
/// Deref para `Path`, então `raiz.join(..)` e `&raiz` (onde se espera `&Path`) funcionam. Para `Option<&Path>`, use `path()`.
pub struct DirTemp(PathBuf);

impl DirTemp {
    pub fn path(&self) -> &Path {
        &self.0
    }
}

impl Deref for DirTemp {
    type Target = Path;

    fn deref(&self) -> &Path {
        &self.0
    }
}

impl AsRef<Path> for DirTemp {
    fn as_ref(&self) -> &Path {
        &self.0
    }
}

impl Drop for DirTemp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// Diretório temporário único para os arquivos de raster do teste (removido quando a guarda sai do escopo).
pub fn diretorio(nome: &str) -> DirTemp {
    let dir = std::env::temp_dir().join(format!(
        "phati020-web-{nome}-{}-{}",
        std::process::id(),
        CONTADOR.fetch_add(1, Ordering::Relaxed)
    ));
    fs::create_dir_all(&dir).unwrap();
    DirTemp(dir)
}

/// GeoTIFF 4x4 EPSG:4326 com origem (-45, -20) e célula de 0,5 grau. Com `todo_nodata`, a banda inteira é nodata.
fn criar_geotiff(caminho: &Path, todo_nodata: bool) {
    fs::create_dir_all(caminho.parent().unwrap()).unwrap();
    let driver = DriverManager::get_driver_by_name("GTiff").unwrap();
    let mut ds = driver
        .create_with_band_type::<f64, _>(caminho, 4, 4, 1)
        .unwrap();
    ds.set_geo_transform(&[-45.0, 0.5, 0.0, -20.0, 0.0, -0.5])
        .unwrap();
    ds.set_spatial_ref(&SpatialRef::from_epsg(4326).unwrap())
        .unwrap();
    let mut banda = ds.rasterband(1).unwrap();
    banda.set_no_data_value(Some(-9999.0)).unwrap();
    let valores: Vec<f64> = (0..16)
        .map(|i| {
            if todo_nodata || i == 0 {
                -9999.0
            } else {
                f64::from(i)
            }
        })
        .collect();
    banda
        .write((0, 0), (4, 4), &mut Buffer::new((4, 4), valores))
        .unwrap();
}

/// Coluna e linha do tile Web Mercator (slippy map) que contém a coordenada.
pub fn tile_de(lon: f64, lat: f64, z: u32) -> (u32, u32) {
    let n = f64::from(1_u32 << z);
    let x = ((lon + 180.0) / 360.0 * n).floor();
    let rad = lat.to_radians();
    let y = ((1.0 - (rad.tan() + 1.0 / rad.cos()).ln() / std::f64::consts::PI) / 2.0 * n).floor();
    (x as u32, y as u32)
}

/// Tile zoom 6 que cobre o centro do raster sintético (lon -44, lat -21).
pub fn tile_do_centro() -> (u32, u32) {
    tile_de(-44.0, -21.0, 6)
}

const EXTENSAO: &str = "POLYGON((-45 -22,-43 -22,-43 -20,-45 -20,-45 -22))";

/// Raster da sub-área 101 da fazenda 20 (só a pessoa 38 tem concessão nela).
pub const RASTER_SUB_AREA: i64 = 505;
/// Raster da sub-área 105, irmã de 101 sob a mesma raiz 100 (a pessoa 38 não tem acesso).
pub const RASTER_SUB_AREA_IRMA: i64 = 506;
/// Pessoa com concessão só na sub-área 101 (cargo Técnico, com `ver`), sem concessão de fazenda.
pub const PESSOA_SUB_AREA: i64 = 38;

async fn inserir_fonte(
    pool: &sqlx::PgPool,
    id: i64,
    (empresa, fazenda): (i64, i64),
    sub_area: Option<i64>,
    caminho: &str,
) {
    sqlx::query(
        "INSERT INTO app.raster_fonte
            (id, empresa_id, fazenda_id, sub_area_id, nome, caminho_relativo, formato, srid, bandas,
             nodata, fonte, data_referencia, unidade, metodo, extensao)
         VALUES ($1, $2, $3, $4, 'MDT sintetico', $5, 'geotiff', 4326, 1, -9999,
                 'Levantamento sintetico', DATE '2026-01-15', 'mm', 'Interpolacao sintetica',
                 ST_GeomFromText($6, 4326))",
    )
    .bind(id)
    .bind(empresa)
    .bind(fazenda)
    .bind(sub_area)
    .bind(caminho)
    .bind(EXTENSAO)
    .execute(pool)
    .await
    .unwrap();
}

/// Sub-área irmã 105 (raiz 100) e pessoa 38 com concessão só na sub-área 101 da fazenda 20.
async fn inserir_sub_area_e_pessoa(pool: &sqlx::PgPool) {
    sqlx::query(
        "INSERT INTO app.sub_area (id, empresa_id, fazenda_id, pai_id, nome, nivel)
         VALUES (105, 10, 20, 100, 'Subarea Sintetica Irma', 2)",
    )
    .execute(pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO app.pessoa (id, cpf, senha_hash) VALUES (38, 'removido:38', 'hash')")
        .execute(pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id)
         VALUES (69, 38, 10, 20, 101, 42)",
    )
    .execute(pool)
    .await
    .unwrap();
}

/// Banco isolado com o catálogo sintético, os rasters acima e a raiz privada (`CAMADAS_DIR` do teste).
/// O caminho `ausente/mdt.tif` está no catálogo mas não existe no disco.
/// A guarda da raiz é devolvida junto: o teste a mantém viva até o fim (limpeza também em falha).
pub async fn banco_raster_isolado() -> (sqlx::PgPool, String, String, DirTemp) {
    let (pool, base, nome) = banco_catalogo_isolado().await;
    let raiz = diretorio("raiz");
    criar_geotiff(&raiz.join("ok/mdt.tif"), false);
    criar_geotiff(&raiz.join("vazio/mdt.tif"), true);
    criar_geotiff(&raiz.join("fazenda21/mdt.tif"), false);
    criar_geotiff(&raiz.join("outra/mdt.tif"), false);
    criar_geotiff(&raiz.join("subarea/mdt.tif"), false);
    inserir_sub_area_e_pessoa(&pool).await;
    inserir_fonte(&pool, RASTER_OK, (10, 20), None, "ok/mdt.tif").await;
    inserir_fonte(&pool, RASTER_VAZIO, (10, 20), None, "vazio/mdt.tif").await;
    inserir_fonte(&pool, RASTER_SEM_ARQUIVO, (10, 20), None, "ausente/mdt.tif").await;
    inserir_fonte(
        &pool,
        RASTER_FAZENDA_21,
        (10, 21),
        None,
        "fazenda21/mdt.tif",
    )
    .await;
    inserir_fonte(&pool, RASTER_OUTRA_EMPRESA, (11, 22), None, "outra/mdt.tif").await;
    inserir_fonte(
        &pool,
        RASTER_SUB_AREA,
        (10, 20),
        Some(101),
        "subarea/mdt.tif",
    )
    .await;
    inserir_fonte(
        &pool,
        RASTER_SUB_AREA_IRMA,
        (10, 20),
        Some(105),
        "subarea/mdt.tif",
    )
    .await;
    (pool, base, nome, raiz)
}

/// Eleva a versão de um raster do catálogo (para testar que a chave do tile muda com a versão).
pub async fn subir_versao(pool: &sqlx::PgPool, raster: i64, versao: i64) {
    sqlx::query("UPDATE app.raster_fonte SET versao = $2 WHERE id = $1")
        .bind(raster)
        .bind(versao)
        .execute(pool)
        .await
        .unwrap();
}

/// Aplicação com a raiz de rasters informada (`None` = `CAMADAS_DIR` não configurada).
pub async fn app_raster(pool: &sqlx::PgPool, raiz: Option<&Path>) -> Router {
    let segredo = banco_apoio::segredo(pool).await;
    web::roteador_com_camadas(
        pool.clone(),
        chave_teste(),
        "https://exemplo.test",
        false,
        segredo,
        raiz.map(Path::to_path_buf),
        None,
    )
}

/// Raster grande do teste de medição (2048×2048, mesma extensão dos demais), fazenda 20, sem sub-área.
pub const RASTER_GRANDE: i64 = 507;

/// Cria o GeoTIFF `lado`×`lado` com a mesma origem e extensão do raster sintético e o registra no catálogo.
pub async fn inserir_raster_grande(pool: &sqlx::PgPool, raiz: &Path, lado: usize) {
    let fonte = raiz.join("grande/fonte.tif");
    let caminho = raiz.join("grande/mdt.tif");
    fs::create_dir_all(caminho.parent().unwrap()).unwrap();
    let driver = DriverManager::get_driver_by_name("GTiff").unwrap();
    let mut ds = driver
        .create_with_band_type::<f64, _>(&fonte, lado, lado, 1)
        .unwrap();
    let passo = 2.0 / lado as f64;
    ds.set_geo_transform(&[-45.0, passo, 0.0, -20.0, 0.0, -passo])
        .unwrap();
    ds.set_spatial_ref(&SpatialRef::from_epsg(4326).unwrap())
        .unwrap();
    let mut banda = ds.rasterband(1).unwrap();
    banda.set_no_data_value(Some(-9999.0)).unwrap();
    let valores: Vec<f64> = (0..lado * lado).map(|i| (i % 251) as f64).collect();
    banda
        .write(
            (0, 0),
            (lado, lado),
            &mut Buffer::new((lado, lado), valores),
        )
        .unwrap();
    // COG com overviews e blocos de 64 px (R22): sem overview, o tile em zoom baixo é recusado.
    let cog = DriverManager::get_driver_by_name("COG").unwrap();
    let mut opcoes = gdal::cpl::CslStringList::new();
    opcoes.add_string("COMPRESS=NONE").unwrap();
    opcoes.add_string("BLOCKSIZE=64").unwrap();
    ds.create_copy(&cog, &caminho, &opcoes).unwrap();
    drop(ds);
    fs::remove_file(&fonte).unwrap();
    inserir_fonte(pool, RASTER_GRANDE, (10, 20), None, "grande/mdt.tif").await;
}

/// Aplicação com limite de leituras GDAL explícito (`0` = sem vaga: toda leitura raster responde 503).
pub async fn app_raster_com_leituras(
    pool: &sqlx::PgPool,
    raiz: Option<&Path>,
    limite: usize,
) -> Router {
    let segredo = banco_apoio::segredo(pool).await;
    web::roteador_com_leituras(
        pool.clone(),
        chave_teste(),
        "https://exemplo.test",
        false,
        segredo,
        raiz.map(Path::to_path_buf),
        limite,
        None,
    )
}

/// Raster GeoTIFF 2048×2048 sem overview, fazenda 20 (mesma extensão do sintético). No zoom 6 a janela passa de
/// 1 MiB e o tile é recusado com `SemVisaoGeral` (422 `zoom sem visao geral`).
pub const RASTER_SEM_OVERVIEW: i64 = 508;

/// Cria o GeoTIFF sem overview e o registra no catálogo (o COG de `inserir_raster_grande` tem overview).
pub async fn inserir_raster_sem_overview(pool: &sqlx::PgPool, raiz: &Path) {
    let caminho = raiz.join("sem_overview/mdt.tif");
    fs::create_dir_all(caminho.parent().unwrap()).unwrap();
    let lado = 2048_usize;
    let driver = DriverManager::get_driver_by_name("GTiff").unwrap();
    let mut ds = driver
        .create_with_band_type::<f32, _>(&caminho, lado, lado, 1)
        .unwrap();
    let passo = 2.0 / lado as f64;
    ds.set_geo_transform(&[-45.0, passo, 0.0, -20.0, 0.0, -passo])
        .unwrap();
    ds.set_spatial_ref(&SpatialRef::from_epsg(4326).unwrap())
        .unwrap();
    let mut banda = ds.rasterband(1).unwrap();
    banda.set_no_data_value(Some(-9999.0)).unwrap();
    let valores: Vec<f32> = (0..lado * lado).map(|i| (i % 251) as f32).collect();
    banda
        .write(
            (0, 0),
            (lado, lado),
            &mut Buffer::new((lado, lado), valores),
        )
        .unwrap();
    drop(ds);
    inserir_fonte(
        pool,
        RASTER_SEM_OVERVIEW,
        (10, 20),
        None,
        "sem_overview/mdt.tif",
    )
    .await;
}
