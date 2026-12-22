//! Raster COG/GeoTIFF catalogado (spec 020 T5.5.1, R21, R25, R26).
//!
//! Regras de caminho e de formato ficam aqui, sem SQL. O arquivo mora sob uma raiz privada
//! (`CAMADAS_DIR`); a resolução recusa `..`, caminho absoluto, symlink e qualquer arquivo que
//! saia da raiz depois de canonizado. O formato é lido pelo GDAL: só GeoTIFF e COG (driver `GTiff`).

use gdal::DriverManager;
use gdal::Metadata;
use gdal::cpl::CslStringList;
use gdal::raster::Buffer;
use gdal::spatial_ref::{AxisMappingStrategy, CoordTransform, SpatialRef};
use sqlx::{Postgres, Transaction};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::str::FromStr;
use std::sync::atomic::{AtomicU64, Ordering};

/// Motivo de recusa de um raster. Cada variante é um estado distinto para o teste e para o log.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ErroRaster {
    /// Caminho relativo com `..`, absoluto, vazio, com NUL ou fora da extensão `.tif`/`.tiff`.
    CaminhoInvalido,
    /// Caminho existe mas é symlink (recusado antes de seguir o alvo).
    Symlink,
    /// Caminho canonizado sai da raiz privada.
    CaminhoFora,
    /// Arquivo não existe na raiz.
    Ausente,
    /// O GDAL não abre o arquivo como GeoTIFF/COG.
    FormatoNaoSuportado,
    /// Metadado obrigatório vazio ou ausente (R25); o nome do campo vai junto.
    MetadadoIncompleto(&'static str),
    /// SRID do arquivo diferente do catalogado, ou arquivo sem SRS.
    SridDivergente,
    /// Transformação afim com rotação ou cisalhamento: a leitura por célula não cobre esse caso.
    GeoTransformNaoSuportado,
    /// Amostragem fora da lista aceita (só `nearest`).
    AmostragemNaoPermitida,
    /// Coordenada não finita: nunca chega ao GDAL.
    CoordenadaInvalida,
    /// Falha do GDAL na leitura ou na transformação (erro interno, não é ausência).
    LeituraFalhou,
    /// Tile com z/x/y fora do intervalo do zoom (inexistente): o chamador responde 404 genérico.
    TileInvalido,
    /// Raster sem overview cuja janela do tile passa de `LIMITE_BYTES_TILE`: a leitura seria a janela nativa inteira.
    SemVisaoGeral,
}

/// Origem do valor exibido (R25): o rótulo da tela sai daqui, nunca de texto digitado.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Origem {
    MedicaoCampo,
    Estimativa,
}

impl Origem {
    pub fn rotulo(self) -> &'static str {
        match self {
            Origem::MedicaoCampo => "Medição de campo",
            Origem::Estimativa => "Estimativa",
        }
    }
}

/// Todo valor lido de raster catalogado é derivado (interpolação ou sensoriamento): estimativa, nunca medição de campo.
/// Decisão em plan.md (§“Decisão: raster, tiles e disco privado”): o catálogo 0006 não tem coluna de origem.
pub const ORIGEM_DO_RASTER: Origem = Origem::Estimativa;

/// Amostragem aceita. Só o vizinho mais próximo: determinístico e sem mistura de células.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Amostragem {
    VizinhoMaisProximo,
}

impl FromStr for Amostragem {
    type Err = ErroRaster;

    fn from_str(texto: &str) -> Result<Self, ErroRaster> {
        match texto {
            "nearest" => Ok(Amostragem::VizinhoMaisProximo),
            _ => Err(ErroRaster::AmostragemNaoPermitida),
        }
    }
}

/// Estado da leitura pontual. `Valor` e `Nodata` são distintos: zero é valor, não ausência.
#[derive(Debug, Clone, PartialEq)]
pub enum ResultadoCelula {
    Valor { valor: f64, origem: Origem },
    Nodata,
    ForaDaExtensao,
}

/// Formato catalogado: COG (layout COG declarado) ou GeoTIFF comum.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Formato {
    Cog,
    GeoTiff,
}

impl Formato {
    /// Valor gravado na coluna `formato` (CHECK da migração 0006).
    pub fn como_texto(self) -> &'static str {
        match self {
            Formato::Cog => "cog",
            Formato::GeoTiff => "geotiff",
        }
    }
}

/// Metadados que o catálogo exige antes de gravar a linha (R25). `nodata` é `Option` para que a
/// ausência apareça como `MetadadoIncompleto("nodata")` e nunca vire zero.
#[derive(Debug, Clone, PartialEq)]
pub struct MetadadoRaster {
    pub srid: i32,
    pub bandas: i32,
    pub nodata: Option<f64>,
    pub fonte: String,
    pub data_referencia: Option<String>,
    pub unidade: String,
    pub metodo: String,
}

/// Valida o caminho relativo guardado no banco, sem tocar no disco.
pub fn validar_caminho_relativo(relativo: &str) -> Result<(), ErroRaster> {
    if relativo.is_empty() || relativo.contains('\0') || relativo.starts_with('/') {
        return Err(ErroRaster::CaminhoInvalido);
    }
    let extensao_ok = relativo.ends_with(".tif") || relativo.ends_with(".tiff");
    let componentes_ok = Path::new(relativo)
        .components()
        .all(|c| matches!(c, Component::Normal(_)));
    if !extensao_ok || !componentes_ok {
        return Err(ErroRaster::CaminhoInvalido);
    }
    Ok(())
}

/// Resolve o caminho dentro da raiz privada. Symlink e saída da raiz são recusados.
pub fn resolver_caminho_privado(raiz: &Path, relativo: &str) -> Result<PathBuf, ErroRaster> {
    validar_caminho_relativo(relativo)?;
    let alvo = raiz.join(relativo);
    let meta = match fs::symlink_metadata(&alvo) {
        Ok(meta) => meta,
        Err(_) => return Err(ErroRaster::Ausente),
    };
    if meta.file_type().is_symlink() {
        return Err(ErroRaster::Symlink);
    }
    let raiz_real = fs::canonicalize(raiz).map_err(|_| ErroRaster::CaminhoFora)?;
    let real = fs::canonicalize(&alvo).map_err(|_| ErroRaster::Ausente)?;
    if !real.starts_with(&raiz_real) {
        return Err(ErroRaster::CaminhoFora);
    }
    Ok(real)
}

/// Abre o arquivo pelo GDAL e diz se é COG ou GeoTIFF. Qualquer outro driver, ou falha de leitura, recusa.
pub fn ler_formato(caminho: &Path) -> Result<Formato, ErroRaster> {
    let ds = gdal::Dataset::open(caminho).map_err(|_| ErroRaster::FormatoNaoSuportado)?;
    if ds.driver().short_name() != "GTiff" {
        return Err(ErroRaster::FormatoNaoSuportado);
    }
    let layout = ds.metadata_item("LAYOUT", "IMAGE_STRUCTURE");
    Ok(if layout.as_deref() == Some("COG") {
        Formato::Cog
    } else {
        Formato::GeoTiff
    })
}

/// Confere os metadados obrigatórios (R25): nada vazio, nodata explícito, SRID e bandas positivos.
pub fn validar_metadado(m: &MetadadoRaster) -> Result<(), ErroRaster> {
    if m.srid <= 0 {
        return Err(ErroRaster::MetadadoIncompleto("srid"));
    }
    if m.bandas < 1 {
        return Err(ErroRaster::MetadadoIncompleto("bandas"));
    }
    // Nodata precisa ser um número finito: NaN ou infinito não é sentinela de catálogo (R25).
    if m.nodata.is_none_or(|n| !n.is_finite()) {
        return Err(ErroRaster::MetadadoIncompleto("nodata"));
    }
    if m.fonte.trim().is_empty() {
        return Err(ErroRaster::MetadadoIncompleto("fonte"));
    }
    if m.data_referencia
        .as_deref()
        .is_none_or(|d| d.trim().is_empty())
    {
        return Err(ErroRaster::MetadadoIncompleto("data_referencia"));
    }
    if m.unidade.trim().is_empty() {
        return Err(ErroRaster::MetadadoIncompleto("unidade"));
    }
    if m.metodo.trim().is_empty() {
        return Err(ErroRaster::MetadadoIncompleto("metodo"));
    }
    Ok(())
}

/// Leitura pontual de uma célula (R21, R24, R25). `crs_epsg` é o CRS da coordenada (4326 ou 4674, já validado
/// pelo módulo `coordenada`); a coordenada vai para o SRS do arquivo com ordem lon/lat, a célula é a que contém
/// o ponto (vizinho mais próximo, janela de uma célula) e o nodata é o do catálogo, não o do arquivo.
pub fn consultar_celula(
    caminho: &Path,
    metadado: &MetadadoRaster,
    crs_epsg: u32,
    lon: f64,
    lat: f64,
    _amostragem: Amostragem,
) -> Result<ResultadoCelula, ErroRaster> {
    validar_metadado(metadado)?;
    let nodata = metadado
        .nodata
        .ok_or(ErroRaster::MetadadoIncompleto("nodata"))?;
    if !lon.is_finite() || !lat.is_finite() {
        return Err(ErroRaster::CoordenadaInvalida);
    }
    let ds = gdal::Dataset::open(caminho).map_err(|_| ErroRaster::FormatoNaoSuportado)?;
    if ds.driver().short_name() != "GTiff" {
        return Err(ErroRaster::FormatoNaoSuportado);
    }
    let mut destino = ds.spatial_ref().map_err(|_| ErroRaster::SridDivergente)?;
    if destino.auth_code().ok() != Some(metadado.srid) {
        return Err(ErroRaster::SridDivergente);
    }
    // Mesmo CRS da coordenada e do raster: nenhuma conversão. Evita carregar o PROJ (41 KB medidos a frio,
    // Portão T5.5.3 em plan.md). CRS diferente segue pela transformação, com a mesma ordem lon/lat.
    let (x, y) = if i64::from(crs_epsg) == i64::from(metadado.srid) {
        (lon, lat)
    } else {
        let mut origem = SpatialRef::from_epsg(crs_epsg).map_err(|_| ErroRaster::LeituraFalhou)?;
        origem.set_axis_mapping_strategy(AxisMappingStrategy::TraditionalGisOrder);
        destino.set_axis_mapping_strategy(AxisMappingStrategy::TraditionalGisOrder);
        let transformacao =
            CoordTransform::new(&origem, &destino).map_err(|_| ErroRaster::LeituraFalhou)?;
        let (mut xs, mut ys, mut zs) = (vec![lon], vec![lat], vec![0.0]);
        transformacao
            .transform_coords(&mut xs, &mut ys, &mut zs)
            .map_err(|_| ErroRaster::LeituraFalhou)?;
        (xs[0], ys[0])
    };
    if !x.is_finite() || !y.is_finite() {
        return Ok(ResultadoCelula::ForaDaExtensao);
    }

    let gt = ds.geo_transform().map_err(|_| ErroRaster::LeituraFalhou)?;
    if gt[2] != 0.0 || gt[4] != 0.0 {
        return Err(ErroRaster::GeoTransformNaoSuportado);
    }
    let coluna = ((x - gt[0]) / gt[1]).floor();
    let linha = ((y - gt[3]) / gt[5]).floor();
    let (largura, altura) = ds.raster_size();
    if coluna < 0.0 || linha < 0.0 || coluna >= largura as f64 || linha >= altura as f64 {
        return Ok(ResultadoCelula::ForaDaExtensao);
    }

    let banda = ds.rasterband(1).map_err(|_| ErroRaster::LeituraFalhou)?;
    let celula = banda
        .read_as::<f64>((coluna as isize, linha as isize), (1, 1), (1, 1), None)
        .map_err(|_| ErroRaster::LeituraFalhou)?;
    let valor = *celula.data().first().ok_or(ErroRaster::LeituraFalhou)?;
    // Não finito (NaN ou ±infinito) não é medição: vira Nodata, como em `faixa_dos_validos` e `pintar_tile`.
    if !valor.is_finite() || valor == nodata {
        return Ok(ResultadoCelula::Nodata);
    }
    Ok(ResultadoCelula::Valor {
        valor,
        origem: ORIGEM_DO_RASTER,
    })
}

/// Lado do tile servido (Web Mercator, 256 px, como o padrão dos mapas de tiles).
pub const LADO_TILE: usize = 256;
/// Zoom máximo aceito: 2^22 tiles por eixo é mais que a resolução que o catálogo registra.
pub const ZOOM_MAXIMO: u32 = 22;
/// Limite de bytes lidos por tile (contrato R22, 1 MiB). Acima dele, só com overview.
pub const LIMITE_BYTES_TILE: u64 = 1024 * 1024;
const RAIO_WEB_MERCATOR: f64 = 20_037_508.342_789_244;
static CONTADOR_VSI: AtomicU64 = AtomicU64::new(0);

/// Fonte de raster lida do catálogo (linha de `app.raster_fonte`) com o caminho relativo do disco privado.
#[derive(Debug, Clone, PartialEq)]
pub struct FonteRaster {
    pub id: i64,
    /// Nome do raster no catálogo: é a "camada" do raster no contrato de consulta (T5.5.5).
    pub nome: String,
    pub caminho_relativo: String,
    /// Sub-área do raster (D121); `None` = fazenda inteira.
    pub sub_area_id: Option<i64>,
    /// Versão do raster (migração 0007): entra na chave de ETag e cache.
    pub versao: i64,
    pub metadado: MetadadoRaster,
}

/// Lê a fonte pelo id dentro da transação com contexto (RLS valendo). Id de outra empresa ou fazenda
/// não aparece: devolve `None`, igual a inexistente.
pub async fn buscar_fonte(
    tx: &mut Transaction<'_, Postgres>,
    empresa_id: i64,
    fazenda_id: i64,
    raster_id: i64,
) -> Result<Option<FonteRaster>, sqlx::Error> {
    type Linha = (
        i64,
        String,
        Option<i64>,
        i64,
        i32,
        i32,
        f64,
        String,
        String,
        String,
        String,
        String,
    );
    let linha: Option<Linha> = sqlx::query_as(
        "SELECT id, caminho_relativo, sub_area_id, versao, srid, bandas, nodata, fonte,
                data_referencia::text, unidade, metodo, nome
         FROM app.raster_fonte
         WHERE id = $1 AND empresa_id = $2 AND fazenda_id = $3",
    )
    .bind(raster_id)
    .bind(empresa_id)
    .bind(fazenda_id)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(linha.map(
        |(
            id,
            caminho_relativo,
            sub_area_id,
            versao,
            srid,
            bandas,
            nodata,
            fonte,
            data,
            unidade,
            metodo,
            nome,
        )| {
            FonteRaster {
                id,
                nome,
                caminho_relativo,
                sub_area_id,
                versao,
                metadado: MetadadoRaster {
                    srid,
                    bandas,
                    nodata: Some(nodata),
                    fonte,
                    data_referencia: Some(data),
                    unidade,
                    metodo,
                },
            }
        },
    ))
}

/// Resultado do tile: PNG 256x256 RGBA e a quantidade de bytes da janela de leitura (pixels × 8 bytes f64).
/// Nodata total sai como PNG transparente (200), distinto de erro (500) e de fora da extensão (404).
#[derive(Debug, Clone, PartialEq)]
pub enum ResultadoTile {
    Desenhado { png: Vec<u8>, bytes_lidos: u64 },
    ForaDaExtensao,
}

/// Gera o tile `z/x/y` (EPSG:3857) a partir do raster catalogado. Lê uma só janela da banda 1 (reamostrada
/// para 256x256 pelo GDAL), mapeia cada pixel do tile por transformação de coordenadas e codifica PNG.
/// Paleta: tons de cinza pelo mínimo e máximo válidos da janela (shortcut: a faixa vem do catálogo em T5.5.5/T5.9).
pub fn renderizar_tile(
    caminho: &Path,
    metadado: &MetadadoRaster,
    z: u32,
    x: u32,
    y: u32,
) -> Result<ResultadoTile, ErroRaster> {
    validar_metadado(metadado)?;
    if z > ZOOM_MAXIMO {
        return Err(ErroRaster::TileInvalido);
    }
    let n = 1_u64 << z;
    if u64::from(x) >= n || u64::from(y) >= n {
        return Err(ErroRaster::TileInvalido);
    }
    let nodata = metadado
        .nodata
        .ok_or(ErroRaster::MetadadoIncompleto("nodata"))?;
    let ds = gdal::Dataset::open(caminho).map_err(|_| ErroRaster::FormatoNaoSuportado)?;
    if ds.driver().short_name() != "GTiff" {
        return Err(ErroRaster::FormatoNaoSuportado);
    }
    let mut destino = ds.spatial_ref().map_err(|_| ErroRaster::SridDivergente)?;
    if destino.auth_code().ok() != Some(metadado.srid) {
        return Err(ErroRaster::SridDivergente);
    }
    let mut mercator = SpatialRef::from_epsg(3857).map_err(|_| ErroRaster::LeituraFalhou)?;
    mercator.set_axis_mapping_strategy(AxisMappingStrategy::TraditionalGisOrder);
    destino.set_axis_mapping_strategy(AxisMappingStrategy::TraditionalGisOrder);
    let transformacao =
        CoordTransform::new(&mercator, &destino).map_err(|_| ErroRaster::LeituraFalhou)?;

    let gt = ds.geo_transform().map_err(|_| ErroRaster::LeituraFalhou)?;
    if gt[2] != 0.0 || gt[4] != 0.0 {
        return Err(ErroRaster::GeoTransformNaoSuportado);
    }
    let (largura, altura) = ds.raster_size();
    // Pré-filtro com os 4 cantos: tile claramente fora não transforma os 65.536 centros.
    let (mut cantos_x, mut cantos_y) = cantos_do_tile(n, x, y);
    let mut zs_cantos = vec![0.0; 4];
    if transformacao
        .transform_coords(&mut cantos_x, &mut cantos_y, &mut zs_cantos)
        .is_ok()
        && fora_com_margem(&pixels_do_tile(&cantos_x, &cantos_y, &gt), largura, altura)
    {
        return Ok(ResultadoTile::ForaDaExtensao);
    }

    let total = LADO_TILE * LADO_TILE;
    let (mut xs, mut ys) = centros_do_tile(n, x, y);
    let mut zs = vec![0.0; total];
    transformacao
        .transform_coords(&mut xs, &mut ys, &mut zs)
        .map_err(|_| ErroRaster::LeituraFalhou)?;

    let pixels = pixels_do_tile(&xs, &ys, &gt);
    let Some(janela) = janela_do_tile(&pixels, largura, altura) else {
        return Ok(ResultadoTile::ForaDaExtensao);
    };

    recusar_sem_overview(&ds, janela)?;
    let buffer = ler_janela(&ds, janela)?;
    let celulas = buffer.data();
    let faixa = faixa_dos_validos(celulas, nodata);
    let rgba = pintar_tile(&pixels, celulas, janela, faixa, largura, altura);
    let png = codificar_png(&rgba)?;
    Ok(ResultadoTile::Desenhado {
        png,
        bytes_lidos: (janela.largura * janela.altura * std::mem::size_of::<f64>()) as u64,
    })
}

/// Lê a janela da banda 1 já reamostrada para 256x256 (vizinho mais próximo, padrão do GDAL no RasterIO).
fn ler_janela(ds: &gdal::Dataset, janela: Janela) -> Result<Buffer<f64>, ErroRaster> {
    let banda = ds.rasterband(1).map_err(|_| ErroRaster::LeituraFalhou)?;
    let buffer = banda
        .read_as::<f64>(
            (janela.c0, janela.r0),
            (janela.largura, janela.altura),
            (LADO_TILE, LADO_TILE),
            None,
        )
        .map_err(|_| ErroRaster::LeituraFalhou)?;
    if buffer.data().len() != LADO_TILE * LADO_TILE {
        return Err(ErroRaster::LeituraFalhou);
    }
    Ok(buffer)
}

/// Mínimo e máximo dos valores válidos (finitos e diferentes do nodata) da janela.
fn faixa_dos_validos(celulas: &[f64], nodata: f64) -> Faixa {
    let validos = celulas
        .iter()
        .copied()
        .filter(|v| v.is_finite() && *v != nodata);
    let (minimo, maximo) = validos.fold((f64::MAX, f64::MIN), |(a, b), v| (a.min(v), b.max(v)));
    Faixa {
        minimo,
        maximo,
        nodata,
    }
}

/// Coordenadas de pixel (fracionárias) de cada centro finito; centro não finito fica `None` (fora da projeção).
fn pixels_do_tile(xs: &[f64], ys: &[f64], gt: &[f64; 6]) -> Vec<Option<(f64, f64)>> {
    xs.iter()
        .zip(ys.iter())
        .map(|(&px, &py)| {
            (px.is_finite() && py.is_finite()).then(|| ((px - gt[0]) / gt[1], (py - gt[3]) / gt[5]))
        })
        .collect()
}

/// Janela mínima que cobre os centros dentro do raster; `None` quando nenhum centro cai dentro dele.
fn janela_do_tile(pixels: &[Option<(f64, f64)>], largura: usize, altura: usize) -> Option<Janela> {
    let dentro = |c: f64, r: f64| c >= 0.0 && r >= 0.0 && c < largura as f64 && r < altura as f64;
    if !pixels.iter().flatten().any(|&(c, r)| dentro(c, r)) {
        return None;
    }
    let (mut c_min, mut c_max, mut r_min, mut r_max) = (f64::MAX, f64::MIN, f64::MAX, f64::MIN);
    for &(c, r) in pixels.iter().flatten() {
        c_min = c_min.min(c);
        c_max = c_max.max(c);
        r_min = r_min.min(r);
        r_max = r_max.max(r);
    }
    let c0 = c_min.floor().max(0.0) as isize;
    let r0 = r_min.floor().max(0.0) as isize;
    // Limite exclusivo: a célula que contém o maior centro entra (floor + 1), inclusive quando o centro cai
    // exatamente na borda de uma célula (valor inteiro). Pelo menos uma célula: um centro dentro da extensão
    // garante c0 < largura e r0 < altura.
    let c1 = (c_max.floor() as isize + 1)
        .max(c0 + 1)
        .min(largura as isize);
    let r1 = (r_max.floor() as isize + 1)
        .max(r0 + 1)
        .min(altura as isize);
    Some(Janela {
        c0,
        r0,
        largura: (c1 - c0) as usize,
        altura: (r1 - r0) as usize,
    })
}

/// Centros dos pixels do tile `z/x/y` em Web Mercator, linha a linha (norte para sul).
fn centros_do_tile(n: u64, x: u32, y: u32) -> (Vec<f64>, Vec<f64>) {
    let lado_mundo = 2.0 * RAIO_WEB_MERCATOR / n as f64;
    let oeste = -RAIO_WEB_MERCATOR + f64::from(x) * lado_mundo;
    let norte = RAIO_WEB_MERCATOR - f64::from(y) * lado_mundo;
    let passo = lado_mundo / LADO_TILE as f64;
    let total = LADO_TILE * LADO_TILE;
    let mut xs = Vec::with_capacity(total);
    let mut ys = Vec::with_capacity(total);
    for linha in 0..LADO_TILE {
        for coluna in 0..LADO_TILE {
            xs.push(oeste + (coluna as f64 + 0.5) * passo);
            ys.push(norte - (linha as f64 + 0.5) * passo);
        }
    }
    (xs, ys)
}

/// Cantos (noroeste, nordeste, sudeste, sudoeste) do tile `z/x/y` em Web Mercator.
fn cantos_do_tile(n: u64, x: u32, y: u32) -> (Vec<f64>, Vec<f64>) {
    let lado_mundo = 2.0 * RAIO_WEB_MERCATOR / n as f64;
    let oeste = -RAIO_WEB_MERCATOR + f64::from(x) * lado_mundo;
    let norte = RAIO_WEB_MERCATOR - f64::from(y) * lado_mundo;
    let leste = oeste + lado_mundo;
    let sul = norte - lado_mundo;
    (
        vec![oeste, leste, leste, oeste],
        vec![norte, norte, sul, sul],
    )
}

/// Verdadeiro só quando a caixa dos cantos (em pixels) fica longe do raster pela margem: metade da caixa mais um
/// pixel, para não recusar tile de borda (a transformação curva as bordas). Canto não finito ou sem coordenada
/// nunca recusa: a decisão fica para o cálculo completo.
fn fora_com_margem(cantos: &[Option<(f64, f64)>], largura: usize, altura: usize) -> bool {
    let Some(pontos) = cantos.iter().copied().collect::<Option<Vec<(f64, f64)>>>() else {
        return false;
    };
    if !pontos.iter().all(|&(c, r)| c.is_finite() && r.is_finite()) {
        return false;
    }
    let (mut c_min, mut c_max, mut r_min, mut r_max) = (f64::MAX, f64::MIN, f64::MAX, f64::MIN);
    for &(c, r) in &pontos {
        c_min = c_min.min(c);
        c_max = c_max.max(c);
        r_min = r_min.min(r);
        r_max = r_max.max(r);
    }
    let margem_c = (c_max - c_min) * 0.5 + 1.0;
    let margem_r = (r_max - r_min) * 0.5 + 1.0;
    c_max + margem_c < 0.0
        || c_min - margem_c > largura as f64
        || r_max + margem_r < 0.0
        || r_min - margem_r > altura as f64
}

/// Janela nativa lida da banda: canto superior esquerdo (coluna, linha) e tamanho em pixels.
#[derive(Clone, Copy)]
struct Janela {
    c0: isize,
    r0: isize,
    largura: usize,
    altura: usize,
}

/// Faixa de cinza: mínimo e máximo válidos da janela e o nodata do catálogo.
#[derive(Clone, Copy)]
struct Faixa {
    minimo: f64,
    maximo: f64,
    nodata: f64,
}

/// Pinta o tile em RGBA. Pixel sem coordenada finita, fora do raster, nodata ou não finito fica transparente.
fn pintar_tile(
    pixels: &[Option<(f64, f64)>],
    celulas: &[f64],
    janela: Janela,
    faixa: Faixa,
    largura: usize,
    altura: usize,
) -> Vec<u8> {
    let mut rgba = vec![0_u8; LADO_TILE * LADO_TILE * 4];
    for (indice, pixel) in pixels.iter().enumerate() {
        let Some(&(c, r)) = pixel.as_ref() else {
            continue;
        };
        if c < 0.0 || r < 0.0 || c >= largura as f64 || r >= altura as f64 {
            continue;
        }
        let bc = indice_no_buffer(c, janela.c0, janela.largura);
        let br = indice_no_buffer(r, janela.r0, janela.altura);
        let valor = celulas[br * LADO_TILE + bc];
        if !valor.is_finite() || valor == faixa.nodata {
            continue;
        }
        let proporcao = if faixa.maximo > faixa.minimo {
            (valor - faixa.minimo) / (faixa.maximo - faixa.minimo)
        } else {
            0.5
        };
        let cinza = (proporcao * 255.0).round() as u8;
        let base = indice * 4;
        rgba[base..base + 4].copy_from_slice(&[cinza, cinza, cinza, 255]);
    }
    rgba
}

/// Índice (0..LADO_TILE) do pixel do buffer 256x256 que amostra a célula nativa que contém `coord`. O buffer
/// reamostrado cobre `tamanho_janela` células; o pixel `j` do buffer cobre a faixa `[j, j+1) * tamanho/LADO`, então
/// a célula `k` vai ao pixel cujo centro cai no centro da célula `k` (não no começo dela).
fn indice_no_buffer(coord: f64, inicio_janela: isize, tamanho_janela: usize) -> usize {
    let celula = (coord.floor() as isize - inicio_janela) as f64;
    let indice = ((celula + 0.5) * LADO_TILE as f64 / tamanho_janela as f64).floor() as usize;
    indice.min(LADO_TILE - 1)
}

/// Codifica RGBA 256x256 em PNG pelo driver PNG do GDAL, num arquivo `/vsimem/` que é apagado ao final.
fn codificar_png(rgba: &[u8]) -> Result<Vec<u8>, ErroRaster> {
    let mem = DriverManager::get_driver_by_name("MEM").map_err(|_| ErroRaster::LeituraFalhou)?;
    let origem = mem
        .create_with_band_type::<u8, _>("", LADO_TILE, LADO_TILE, 4)
        .map_err(|_| ErroRaster::LeituraFalhou)?;
    for (canal, banda_indice) in (0..4).zip(1..=4) {
        let valores: Vec<u8> = rgba.iter().skip(canal).step_by(4).copied().collect();
        let mut banda = origem
            .rasterband(banda_indice)
            .map_err(|_| ErroRaster::LeituraFalhou)?;
        banda
            .write(
                (0, 0),
                (LADO_TILE, LADO_TILE),
                &mut Buffer::new((LADO_TILE, LADO_TILE), valores),
            )
            .map_err(|_| ErroRaster::LeituraFalhou)?;
    }
    let png = DriverManager::get_driver_by_name("PNG").map_err(|_| ErroRaster::LeituraFalhou)?;
    let nome = format!(
        "/vsimem/phati-tile-{}-{}.png",
        std::process::id(),
        CONTADOR_VSI.fetch_add(1, Ordering::Relaxed)
    );
    let resultado = origem
        .create_copy(&png, &nome, &CslStringList::new())
        .map(drop)
        .map_err(|_| ErroRaster::LeituraFalhou)
        .and_then(|()| {
            gdal::vsi::get_vsi_mem_file_bytes_owned(&nome).map_err(|_| ErroRaster::LeituraFalhou)
        });
    let _ = gdal::vsi::unlink_mem_file(&nome);
    resultado
}

/// Recusa a leitura de tile cuja janela passa de `LIMITE_BYTES_TILE` (pixels × 8). Janela pequena passa direto.
/// Acima do limite, só serve se o nível de overview que o GDAL leria para o buffer 256×256 couber no limite.
/// Inferência, a confirmar na fonte do GDAL: o nível é o de fator mais próximo da razão janela/buffer.
/// Pirâmide incompleta (só overview fino, p. ex. fator 2) não libera a leitura: a janela nesse nível conta.
/// Fator de sobreamostragem do GDAL para RasterIO com vizinho mais próximo (padrão): o overview só é usado se
/// o fator alvo é maior que fator/1,2. Doc de `GDALRasterBand::IRasterIO` (gcore/gdalrasterband.cpp, tag v3.12.2,
/// https://github.com/OSGeo/gdal/blob/v3.12.2/gcore/gdalrasterband.cpp): a tabela "target_downscaling_factor".
/// Medido: janela 2048×256 com pirâmide 2/4/8 lê o nível nativo (4,18 MB), alvo min(8,1) = 1.
const LIMIAR_OVERSAMPLING_GDAL: f64 = 1.2;

fn recusar_sem_overview(ds: &gdal::Dataset, janela: Janela) -> Result<(), ErroRaster> {
    let limite = LIMITE_BYTES_TILE as f64;
    let bytes_nativos = (janela.largura * janela.altura * std::mem::size_of::<f64>()) as f64;
    if bytes_nativos <= limite {
        return Ok(());
    }
    let banda = ds.rasterband(1).map_err(|_| ErroRaster::LeituraFalhou)?;
    let (largura, _) = ds.raster_size();
    // Alvo do GDAL: min(largura/256, altura/256). Overview de fator f entra se f < 1,2 × alvo; leva o de maior f.
    let alvo = janela.largura.min(janela.altura) as f64 / LADO_TILE as f64;
    let total = banda
        .overview_count()
        .map_err(|_| ErroRaster::LeituraFalhou)?;
    let mut fator_escolhido: Option<f64> = None;
    for indice in 0..total.max(0) as usize {
        let (ow, _) = banda
            .overview(indice)
            .map_err(|_| ErroRaster::LeituraFalhou)?
            .size();
        if ow == 0 {
            continue;
        }
        let fator = largura as f64 / ow as f64;
        let aceito = fator < LIMIAR_OVERSAMPLING_GDAL * alvo;
        if aceito && fator_escolhido.is_none_or(|f| fator > f) {
            fator_escolhido = Some(fator);
        }
    }
    let Some(fator) = fator_escolhido else {
        return Err(ErroRaster::SemVisaoGeral);
    };
    let bytes_no_nivel = (janela.largura as f64 / fator) * (janela.altura as f64 / fator) * 8.0;
    if bytes_no_nivel <= limite {
        return Ok(());
    }
    Err(ErroRaster::SemVisaoGeral)
}

#[cfg(test)]
mod testes {
    use super::*;

    fn centro(c: f64, r: f64) -> Option<(f64, f64)> {
        Some((c, r))
    }

    // Centro inteiro cai na borda da célula: o limite exclusivo tem de incluir a célula dele (floor + 1).
    #[test]
    fn janela_inclui_celula_do_centro_maximo_inteiro_nos_dois_eixos() {
        let inteiro_c = janela_do_tile(&[centro(0.0, 0.0), centro(3.0, 0.0)], 5, 5).unwrap();
        assert_eq!((inteiro_c.c0, inteiro_c.largura), (0, 4));
        let inteiro_r = janela_do_tile(&[centro(0.0, 0.0), centro(0.0, 3.0)], 5, 5).unwrap();
        assert_eq!((inteiro_r.r0, inteiro_r.altura), (0, 4));
    }

    #[test]
    fn janela_preserva_centro_fracionario_nos_dois_eixos() {
        let frac_c = janela_do_tile(&[centro(0.0, 0.0), centro(2.5, 0.0)], 5, 5).unwrap();
        assert_eq!(frac_c.largura, 3);
        let frac_r = janela_do_tile(&[centro(0.0, 0.0), centro(0.0, 2.5)], 5, 5).unwrap();
        assert_eq!(frac_r.altura, 3);
    }

    #[test]
    fn janela_recorta_pelas_dimensoes_do_raster() {
        let j = janela_do_tile(&[centro(0.0, 0.0), centro(4.0, 0.0)], 5, 5).unwrap();
        assert_eq!(j.largura, 5);
        assert!(janela_do_tile(&[centro(-3.0, 0.0), centro(-1.0, 0.0)], 5, 5).is_none());
    }

    // Célula k do raster (3 células) vai ao pixel do buffer 256 cujo centro cai no centro da célula k.
    #[test]
    fn indice_no_buffer_usa_centro_da_celula_nativa() {
        assert_eq!(indice_no_buffer(0.0, 0, 3), 42);
        assert_eq!(indice_no_buffer(1.0, 0, 3), 128);
        assert_eq!(indice_no_buffer(2.9, 0, 3), 213);
        assert_eq!(indice_no_buffer(12.0, 10, 3), 213);
        assert_eq!(indice_no_buffer(5.2, 0, LADO_TILE), 5);
    }

    #[test]
    fn fora_com_margem_recusa_so_caixa_longe_do_raster() {
        let longe = [centro(-1000.0, -1000.0); 4];
        assert!(fora_com_margem(&longe, 10, 10));
        let sobre = [
            centro(1.0, 1.0),
            centro(2.0, 1.0),
            centro(2.0, 2.0),
            centro(1.0, 2.0),
        ];
        assert!(!fora_com_margem(&sobre, 10, 10));
        // Encostando na borda (dentro da margem de um pixel) não pode ser recusado.
        let borda = [centro(10.5, 5.0); 4];
        assert!(!fora_com_margem(&borda, 10, 10));
    }

    #[test]
    fn fora_com_margem_nao_recusa_sem_coordenada_finita() {
        let ausente = [centro(1.0, 1.0), None, centro(1.0, 1.0), centro(1.0, 1.0)];
        assert!(!fora_com_margem(&ausente, 10, 10));
        let nao_numero = [centro(f64::NAN, 1.0); 4];
        assert!(!fora_com_margem(&nao_numero, 10, 10));
    }
}
