use axum::{
    Extension,
    extract::{OriginalUri, Path, State},
    http::{HeaderValue, header},
    response::{Html, IntoResponse, Response},
};
use std::sync::OnceLock;

use leptos::{prelude::*, tachys::view::RenderHtml};
use tower_sessions::Session;

use crate::{
    EstadoWeb,
    catalogo::{abrir_transacao, fazenda_tem_acesso, ids_validos, nao_encontrado, sessao_pessoa},
    html_atributo, marcar_resposta_mapa,
};

#[allow(clippy::too_many_lines)]
pub async fn pagina(
    State(estado): State<EstadoWeb>,
    session: Session,
    OriginalUri(uri): OriginalUri,
    Extension(nonce): Extension<String>,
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
    let corpo = r#"
<main id="aplicacao-mapa">
  <header class="cabecalho-mapa">
    <h1 id="titulo-fazenda">Mapa da fazenda</h1>
    <p id="ponte-status" role="status" aria-live="polite">Mapa carregando.</p>
  </header>
  <div class="barra-mapa">
    <button id="enquadrar" type="button">Enquadrar extensão</button>
    <button id="minha-localizacao" type="button">Minha localização</button>
    <button id="fundo-google" type="button" hidden>Satélite</button>
    <p id="mensagem-mapa" role="alert" aria-live="polite"></p>
  </div>
  <div class="estrutura-mapa">
    <aside aria-label="Camadas">
      <h2>Camadas</h2>
      <ul id="lista-camadas"></ul>
      <h2>Legenda</h2>
      <ul id="legenda"></ul>
      <section id="alertas" aria-label="Alertas"></section>
    </aside>
    <section id="mapa" aria-label="Mapa da fazenda"></section>
  </div>
  <section id="ficha" aria-label="Ficha da feição" hidden>
    <h2>Ficha</h2>
    <div id="ficha-itens"></div>
  </section>
  <p id="credito-fundo" aria-label="Crédito do fundo"></p>
</main>
"#;
    let cabecalho = view! { <h1 id="titulo-fazenda">"Mapa da fazenda"</h1> }.to_html();
    let corpo = corpo.replace(
        r#"<h1 id="titulo-fazenda">Mapa da fazenda</h1>"#,
        &cabecalho,
    );
    let script = format!(
        r#"
<script nonce="{nonce}" type="module">
import {{ Map as MapLibre, setWorkerUrl }} from '/static/projeto/terceiros/maplibre/maplibre-gl.mjs';
setWorkerUrl('/static/projeto/terceiros/maplibre/maplibre-gl-worker.mjs');
const empresa = {empresa_id};
const fazenda = {fazenda_id};
const texto = (id, valor) => document.getElementById(id).textContent = String(valor ?? 'Sem informação');
const mensagem = (valor) => texto('mensagem-mapa', valor);
const sem = (valor) => valor === null || valor === undefined || valor === '' ? 'Sem informação' : String(valor);
const campos = [['camada', 'Camada'], ['atributo', 'Atributo'], ['valor', 'Valor'], ['unidade', 'Unidade'], ['fonte', 'Fonte'], ['data', 'Data'], ['situacao', 'Situação'], ['ressalva', 'Ressalva'], ['origem', 'Origem'], ['metodo', 'Método']];
const mapa = new MapLibre({{container:'mapa', center:[-48,-15], zoom:3, style:{{version:8,sources:{{}},layers:[]}}, attributionControl:false}});
const estado = {{catalogo:null, dados:null, visiveis:new Set(), mapa, fundos:{{}}}};
function item(tag, valor, classe) {{ const no = document.createElement(tag); if (classe) no.className = classe; no.textContent = sem(valor); return no; }}
function renderLegenda() {{
  const lista = document.getElementById('legenda'); lista.replaceChildren();
  for (const camada of estado.catalogo.camadas.filter((c) => estado.visiveis.has(c.id)).sort((a,b) => a.ordem-b.ordem || a.id-b.id)) {{
    const li = item('li', camada.nome); li.dataset.camadaId = camada.id; li.style.borderLeftColor = camada.estilo.cor; lista.append(li);
  }}
  if ((estado.dados.alertas || []).length) {{
    const li = item('li', 'Alertas'); li.id = 'legenda-alertas'; li.style.borderLeftColor = '#b91c1c'; lista.append(li);
  }}
}}
function renderFicha(features) {{
  const ficha = document.getElementById('ficha'); const itens = document.getElementById('ficha-itens'); itens.replaceChildren();
  const porCamada = new Map();
  for (const feature of features) {{ const id = feature.properties?.camada_id; if (!porCamada.has(id)) porCamada.set(id, feature); }}
  const ordenadas = [...porCamada.values()].sort((a,b) => (estado.catalogo.camadas.find((c) => c.id === a.properties?.camada_id)?.ordem ?? 0) - (estado.catalogo.camadas.find((c) => c.id === b.properties?.camada_id)?.ordem ?? 0));
  for (const feature of ordenadas) {{
    const propriedades = feature.properties || {{}}; const dl = document.createElement('dl');
    for (const [chave, rotulo] of campos) {{ const dt = item('dt', rotulo); const dd = item('dd', propriedades[chave]); dl.append(dt, dd); }}
    itens.append(dl);
  }}
  ficha.hidden = ordenadas.length === 0;
}}
function reordenar(id, deslocamento) {{
  const indice = estado.catalogo.camadas.findIndex((camada) => camada.id === id); const destino = indice + deslocamento;
  if (indice < 0 || destino < 0 || destino >= estado.catalogo.camadas.length) return;
  const atual = estado.catalogo.camadas[indice]; estado.catalogo.camadas[indice] = estado.catalogo.camadas[destino]; estado.catalogo.camadas[destino] = atual;
  const antes = estado.catalogo.camadas[destino + 1]?.id; mapa.moveLayer('camada-' + id, antes ? 'camada-' + antes : undefined);
  renderLegenda();
}}
function instalarCamadas() {{
  for (const camada of estado.catalogo.camadas) {{
    const id = 'camada-' + camada.id; const origem = 'origem-' + camada.id;
    mapa.addLayer({{id, type: camada.tipo === 'linha' ? 'line' : camada.tipo === 'ponto' ? 'circle' : 'fill', source: origem, layout:{{visibility:'none'}}, paint: camada.tipo === 'linha' ? {{'line-color':camada.estilo.contorno,'line-opacity':camada.estilo.transparencia,'line-width':2}} : camada.tipo === 'ponto' ? {{'circle-color':camada.estilo.preenchimento,'circle-opacity':camada.estilo.transparencia,'circle-radius':5}} : {{'fill-color':camada.estilo.preenchimento,'fill-outline-color':camada.estilo.contorno,'fill-opacity':camada.estilo.transparencia}}}});
    const li = document.createElement('li'); const rotulo = document.createElement('label'); const check = document.createElement('input'); check.type = 'checkbox'; check.dataset.camadaId = camada.id; check.setAttribute('aria-label', 'Ligar ' + camada.nome);
    const nome = item('span', camada.nome); const range = document.createElement('input'); range.type = 'range'; range.min = '0'; range.max = '1'; range.step = '0.05'; range.value = String(camada.estilo.transparencia); range.setAttribute('aria-label', 'Transparência ' + camada.nome);
    const cima = document.createElement('button'); cima.type = 'button'; cima.textContent = 'Subir'; cima.addEventListener('click', () => reordenar(camada.id, -1));
    const baixo = document.createElement('button'); baixo.type = 'button'; baixo.textContent = 'Descer'; baixo.addEventListener('click', () => reordenar(camada.id, 1));
    check.addEventListener('change', () => {{ const ligada = check.checked; estado.visiveis[ligada ? 'add' : 'delete'](camada.id); mapa.setLayoutProperty(id, 'visibility', ligada ? 'visible' : 'none'); renderLegenda(); }});
    range.addEventListener('input', () => {{ const valor = Number(range.value); const tipo = camada.tipo === 'linha' ? 'line-opacity' : camada.tipo === 'ponto' ? 'circle-opacity' : 'fill-opacity'; mapa.setPaintProperty(id, tipo, valor); }});
    rotulo.append(check, nome); li.append(rotulo, range, cima, baixo); document.getElementById('lista-camadas').append(li);
  }}
  renderLegenda();
}}
function instalarAlertas() {{
  const secao = document.getElementById('alertas'); secao.replaceChildren();
  for (const alerta of estado.dados.alertas || []) {{ const p = document.createElement('p'); p.append(item('strong', `${{alerta.tipo}} — ${{alerta.estado}}`), item('span', `: ${{alerta.motivo}}`)); secao.append(p); }}
}}
function paresDeCoordenadas(valor, saida = []) {{
  if (!Array.isArray(valor)) return saida;
  if (valor.length >= 2 && valor.every((item) => typeof item === 'number')) {{ saida.push([valor[0], valor[1]]); return saida; }}
  for (const item of valor) paresDeCoordenadas(item, saida);
  return saida;
}}
function coordenadasDaGeometria(geometria) {{ return paresDeCoordenadas(geometria?.coordinates); }}
function enquadrarExtensao() {{
  const pontos = estado.dados.features.flatMap((feature) => coordenadasDaGeometria(feature.geometry));
  if (!pontos.length) return;
  const longitudes = pontos.map(([longitude]) => longitude); const latitudes = pontos.map(([, latitude]) => latitude);
  mapa.fitBounds([[Math.min(...longitudes), Math.min(...latitudes)], [Math.max(...longitudes), Math.max(...latitudes)]], {{padding:40,maxZoom:16}});
}}
function distanciaAoQuadrado([longitude, latitude], ponto) {{ return (longitude - ponto.lng) ** 2 + (latitude - ponto.lat) ** 2; }}
function feicoesNoPonto(ponto) {{
  return estado.dados.features
    .filter((feature) => estado.visiveis.has(feature.properties?.camada_id))
    .map((feature) => {{ const pontos = coordenadasDaGeometria(feature.geometry); const longitudes = pontos.map(([longitude]) => longitude); const latitudes = pontos.map(([, latitude]) => latitude); return {{feature, pontos, distancia: Math.min(...pontos.map((item) => distanciaAoQuadrado(item, ponto))), dentro: pontos.length && ponto.lng >= Math.min(...longitudes) && ponto.lng <= Math.max(...longitudes) && ponto.lat >= Math.min(...latitudes) && ponto.lat <= Math.max(...latitudes)}}; }})
    .filter((item) => item.dentro)
    .sort((a, b) => a.distancia - b.distancia)
    .map((item) => item.feature);
}}
function instalarAlertasNoMapa() {{
  const alertas = (estado.dados.alertas || []).map((alerta) => ({{type:'Feature', geometry:alerta.geometria, properties:{{id:alerta.id, tipo:alerta.tipo}}}}));
  mapa.addSource('origem-alertas', {{type:'geojson', data:{{type:'FeatureCollection', features:alertas}}}});
  mapa.addLayer({{id:'alertas-destaque', type:'circle', source:'origem-alertas', paint:{{'circle-color':'#b91c1c','circle-radius':8,'circle-stroke-color':'#fff','circle-stroke-width':2}}}});
}}
async function fundoSobDemanda() {{
  if (estado.fundos.google) return;
  try {{ const modulo = await import('/static/projeto/fundo-google.js'); const chave = document.body.dataset.googleKey; if (!chave) throw new Error('satélite indisponível'); const fundo = await modulo.criarFundo({{chave}}); estado.fundos.google = fundo; for (const [id, fonte] of Object.entries(fundo.fontes)) mapa.addSource(id, fonte); for (const camada of fundo.camadas) mapa.addLayer(camada, 'alertas-destaque'); mensagem('Satélite ligado.'); }} catch (_) {{ mensagem('Não foi possível ligar o satélite.'); }}
}}
mapa.on('load', async () => {{
  try {{ const ponte = await import('/static/ponte-mapa.js'); await ponte.default('/static/ponte-mapa.wasm'); ponte.enquadrar(); const [respostaCatalogo, respostaCamadas] = await Promise.all([fetch(`/empresa/${{empresa}}/fazenda/${{fazenda}}/catalogo`), fetch(`/empresa/${{empresa}}/fazenda/${{fazenda}}/camadas.geojson`)]); if (!respostaCatalogo.ok) throw new Error('Não foi possível carregar o catálogo.'); if (!respostaCamadas.ok) throw new Error('Não foi possível carregar as camadas.'); const [catalogo, resposta] = await Promise.all([respostaCatalogo.json(), respostaCamadas.json()]); estado.catalogo = catalogo; estado.dados = resposta; texto('titulo-fazenda', catalogo.fazenda.nome); for (const camada of catalogo.camadas) mapa.addSource(`origem-${{camada.id}}`, {{type:'geojson', data:{{type:'FeatureCollection',features:resposta.features.filter((f) => f.properties?.camada_id === camada.id)}}}});        instalarCamadas(); instalarAlertas(); instalarAlertasNoMapa(); document.getElementById('enquadrar').addEventListener('click', enquadrarExtensao); document.getElementById('fundo-google').hidden = !document.body.dataset.googleAtivo; document.getElementById('fundo-google').addEventListener('click', fundoSobDemanda); mapa.on('click', (evento) => {{ renderFicha(feicoesNoPonto(evento.lngLat)); }}); enquadrarExtensao(); texto('ponte-status', 'Mapa pronto.'); }} catch (erro) {{ texto('ponte-status', erro instanceof Error ? erro.message : 'Não foi possível carregar o mapa.'); }}
}});
document.getElementById('minha-localizacao').addEventListener('click', () => {{ if (!navigator.geolocation) return mensagem('Geolocalização não disponível.'); navigator.geolocation.getCurrentPosition((posicao) => mapa.flyTo({{center:[posicao.coords.longitude,posicao.coords.latitude],zoom:15}}), () => mensagem('Não foi possível obter sua localização.')); }});
</script>
"#
    );
    let chave_google = html_atributo(&estado.configuracao_csp_mapa.chave_google);
    let ativo_google = estado.configuracao_csp_mapa.fundo_google_ativo
        && !estado.configuracao_csp_mapa.chave_google.is_empty();
    let html = format!(
        r#"<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Fazenda — Mapa</title><link rel="stylesheet" href="/static/projeto/terceiros/maplibre/maplibre-gl.css"><style nonce="{nonce}">*{{box-sizing:border-box}}body{{margin:0;font:16px system-ui,sans-serif;color:#152015}}main{{padding:12px;max-width:1600px;margin:auto}}.cabecalho-mapa{{display:flex;gap:16px;align-items:baseline;flex-wrap:wrap}}h1,h2,p{{margin:6px 0}}.barra-mapa{{display:flex;gap:8px;align-items:center;flex-wrap:wrap}}button{{padding:8px 12px}}.estrutura-mapa{{display:grid;grid-template-columns:minmax(220px,280px) 1fr;gap:12px}}aside{{border:1px solid #bbb;padding:10px;overflow:auto;max-height:70vh}}#lista-camadas,#legenda{{list-style:none;padding:0;margin:0}}#lista-camadas li{{display:grid;gap:6px;padding:8px 0;border-bottom:1px solid #ddd}}#lista-camadas label{{display:flex;gap:6px;align-items:center}}#legenda li{{border-left:12px solid;padding:3px 6px;margin:4px 0}}#mapa{{height:70vh;min-height:320px;background:#dfe8df}}#ficha{{border:1px solid #bbb;margin-top:12px;padding:10px}}#ficha-itens{{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:12px}}dl{{margin:0;border:1px solid #ddd;padding:8px}}dt{{font-weight:700}}dd{{margin:0 0 6px;overflow-wrap:anywhere}}#mensagem-mapa{{color:#8a1c1c}}@media(max-width:600px){{main{{padding:8px}}.estrutura-mapa{{grid-template-columns:1fr}}aside{{max-height:none;order:2}}#mapa{{height:55vh;min-height:280px}}}}</style></head><body data-google-ativo="{ativo_google}" data-google-key="{chave_google}">{corpo}{script}</body></html>"#,
        ativo_google = ativo_google,
        chave_google = chave_google,
        corpo = corpo,
        script = script
    );
    marcar_resposta_mapa(Html(html).into_response())
}

fn indisponivel() -> Response {
    (axum::http::StatusCode::SERVICE_UNAVAILABLE, "indisponivel").into_response()
}

fn recurso(conteudo: &'static [u8], tipo: &'static str) -> Response {
    (
        [
            (header::CONTENT_TYPE, HeaderValue::from_static(tipo)),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("private, no-cache"),
            ),
        ],
        conteudo,
    )
        .into_response()
}

fn recurso_dinamico(conteudo: Vec<u8>, tipo: &'static str) -> Response {
    (
        [
            (header::CONTENT_TYPE, HeaderValue::from_static(tipo)),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("private, no-cache"),
            ),
        ],
        conteudo,
    )
        .into_response()
}

pub async fn maplibre_js() -> Response {
    recurso(
        include_bytes!(
            "../../../servidor/projeto/static/projeto/terceiros/maplibre/maplibre-gl.mjs"
        ),
        "text/javascript",
    )
}
pub async fn maplibre_worker() -> Response {
    recurso(
        include_bytes!(
            "../../../servidor/projeto/static/projeto/terceiros/maplibre/maplibre-gl-worker.mjs"
        ),
        "text/javascript",
    )
}
pub async fn maplibre_css() -> Response {
    recurso(
        include_bytes!(
            "../../../servidor/projeto/static/projeto/terceiros/maplibre/maplibre-gl.css"
        ),
        "text/css",
    )
}
pub async fn fundo_google_js() -> Response {
    recurso(
        include_bytes!("../../../servidor/projeto/static/projeto/fundo-google.js"),
        "text/javascript",
    )
}
pub async fn ponte_mapa_wasm() -> Response {
    recurso_ponte(
        "PHATI_PONTE_MAPA_WASM",
        "application/wasm",
        &PONTE_MAPA_WASM,
    )
}

pub async fn ponte_mapa_js() -> Response {
    recurso_ponte("PHATI_PONTE_MAPA_JS", "text/javascript", &PONTE_MAPA_JS)
}

static PONTE_MAPA_WASM: OnceLock<Vec<u8>> = OnceLock::new();
static PONTE_MAPA_JS: OnceLock<Vec<u8>> = OnceLock::new();

fn recurso_ponte(
    variavel: &'static str,
    tipo: &'static str,
    cache: &'static OnceLock<Vec<u8>>,
) -> Response {
    if let Some(conteudo) = cache.get() {
        return recurso_dinamico(conteudo.clone(), tipo);
    }
    let Some(caminho) = std::env::var_os(variavel) else {
        tracing::error!(variavel, "variável do recurso do mapa não configurada");
        return axum::http::StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    match std::fs::read(&caminho) {
        Ok(conteudo) => {
            let _ = cache.set(conteudo);
            recurso_dinamico(cache.get().expect("cache configurado").clone(), tipo)
        }
        Err(erro) => {
            tracing::error!(variavel, ?caminho, erro = %erro, "falha ao ler recurso do mapa");
            axum::http::StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}
