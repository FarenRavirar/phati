const { test, expect } = require('@playwright/test');

// Mapa da fazenda no SvelteKit (T5.9.7 e T5.9.14): MapLibre real, catálogo e camadas servidos por fixture de rota
// (dado sintético), login real com CPF 52998224725 e a fazenda 1/1 (empresa 1, fazenda 1) do seed sintético do banco descartável. Paridade com o mapa Leptos/ponte.
const base = process.env.PHATI_URL_NAVEGADOR;
const MAPA = '/empresa/1/fazenda/1';
const CPF = '52998224725';
const SENHA = process.env.PHATI_SENHA_SINTETICA;
test.beforeAll(() => { expect(base, 'PHATI_URL_NAVEGADOR').toBeTruthy();
  expect(SENHA, 'PHATI_SENHA_SINTETICA').toBeTruthy(); });

const catalogo = {
  fazenda: { id: 1, empresa_id: 1, nome: 'Fazenda Fixture', area: '10 ha', municipio: 'Municipio Fixture', arquivada: false },
  camadas: [
    { id: 10, nome: 'Poligonos', ordem: 1, tipo: 'poligono', estilo: { cor: '#438851', preenchimento: '#438851', contorno: '#1f5d31', transparencia: 0.45 } },
    { id: 11, nome: 'Estimativas', ordem: 2, tipo: 'linha', estilo: { cor: '#d97706', preenchimento: '#d97706', contorno: '#92400e', transparencia: 0.45 } },
  ],
  fundo_google: { ativo: false, chave: '' },
};

const dados = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature', id: 100,
      geometry: { type: 'Polygon', coordinates: [[[-48.1, -15.1], [-47.9, -15.1], [-47.9, -14.9], [-48.1, -14.9], [-48.1, -15.1]]] },
      properties: {
        camada: 'Poligonos', camada_id: 10, feicao_id: 100, atributo: 'nota', valor: '<script>alert(1)</script>', unidade: 'u', fonte: 'Fonte fixture', data: '18/12/2026', situacao: 'Ativo', ressalva: '<script>alert(1)</script>', origem: 'Medição de campo', metodo: 'Campo', grupo: 'Poligonos',
      },
    },
    {
      type: 'Feature', id: 101,
      geometry: { type: 'LineString', coordinates: [[-48.08, -15.08], [-47.92, -14.92]] },
      properties: {
        camada: 'Estimativas', camada_id: 11, feicao_id: 101, atributo: 'declividade', valor: null, unidade: '%', fonte: 'Fonte fixture', data: '18/12/2026', situacao: 'Em análise', ressalva: 'Estimativa fixture', origem: 'Estimativa', metodo: 'Interpolação', grupo: 'Estimativas',
      },
    },
  ],
  alertas: [{ id: 1, tipo: 'lacuna', estado: 'aberto', motivo: 'Alerta fixture', visibilidade: 'leitura', geometria: { type: 'Point', coordinates: [-48, -15] } }],
  camadas: catalogo.camadas,
};

async function instalarFixtures(page, { catalogo: cat = catalogo, dados: dad = dados } = {}) {
  await page.route(`**${MAPA}/catalogo`, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(cat) }));
  await page.route(`**${MAPA}/camadas.geojson`, (route) => route.fulfill({ status: 200, contentType: 'application/geo+json', body: JSON.stringify(dad) }));
}

// Satélite: o Google é interceptado no navegador (a CSP do servidor libera a origem quando o satélite está ligado).
async function instalarGoogle(page) {
  const pedidos = [];
  // O Google responde com CORS: a página (localhost) faz o POST de createSession entre origens, então a fixture também
  // precisa do preflight e do Access-Control-Allow-Origin, senão o navegador bloqueia e o satélite nunca liga.
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
  await page.route('https://tile.googleapis.com/**', async (route) => {
    const url = route.request().url();
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    pedidos.push(url);
    if (url.includes('/v1/createSession')) {
      return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify({ session: 'sessao-fixture', expiry: Math.floor(Date.now() / 1000) + 14 * 86400, tileWidth: 256 }) });
    }
    if (url.includes('/tile/v1/viewport')) {
      return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify({ copyright: 'Imagens fixture' }) });
    }
    return route.fulfill({ status: 200, headers: cors, contentType: 'image/jpeg', body: Buffer.alloc(0) });
  });
  return pedidos;
}

// A origem vem do servidor (configurada no ambiente): a fixture espelha PHATI_MAPA_GOOGLE_TILES_ORIGEM.
const catalogoComGoogle = { ...catalogo, fundo_google: { ativo: true, chave: 'chave-fixture', origem: 'https://tile.googleapis.com' } };

async function entrar(page) {
  await page.goto(new URL(MAPA, base).toString());
  if (await page.locator('#cpf').count()) {
    await page.waitForLoadState('networkidle'); // hidratação antes do submit (antes dela o envio é o POST nativo, sem JS)
    await page.locator('#cpf').fill(CPF);
    await page.locator('#senha').fill(SENHA);
    await page.locator('form button').click();
  }
  await page.waitForURL((url) => url.pathname === MAPA && !url.search && !url.hash);
  await expect(page.locator('#status-mapa')).toHaveText('Mapa pronto.');
}

const camadasDoMapa = (page) => page.evaluate(() => document.getElementById('mapa').mapa.getStyle().layers.map((camada) => ({ id: camada.id, type: camada.type, filter: camada.filter })));

test.describe('Mapa SvelteKit (T5.9.7 e T5.9.14)', () => {
  test('consulta local, camadas, alertas, ficha de dez campos e texto hostil ficam no DOM como texto', async ({ page }) => {
    await instalarFixtures(page);
    await entrar(page);
    await expect(page.locator('#fundo-google')).toBeHidden();
    await expect(page.locator('#fundo-neutro')).toBeHidden();
    // Controle de opacidade em porcentagem (0 a 100), não transparência de 0 a 1 (E1, telas.md §4).
    await expect(page.locator('#lista-camadas input[type=range]').first()).toHaveAttribute('max', '100');
    const primeira = page.locator('#lista-camadas input[type=checkbox]').first();
    await primeira.check();
    await expect(page.locator('#legenda [data-camada-id]')).toHaveCount(1);
    await expect(page.locator('#legenda-alertas')).toHaveText('Alertas');
    await page.locator('#mapa').click();
    await expect(page.locator('#ficha')).toBeVisible();
    await expect(page.locator('#ficha dt')).toHaveCount(10);
    await expect(page.locator('#ficha')).toContainText('Medição de campo');
    await expect(page.locator('#ficha')).toContainText('Ativo');
    await expect(page.locator('#ficha')).toContainText('<script>alert(1)</script>');
    const inseguro = await page.evaluate(() => {
      const campos = {};
      const dl = document.querySelector('#ficha dl');
      if (dl) {
        const itens = [...dl.querySelectorAll('dt, dd')];
        for (let i = 0; i + 1 < itens.length; i += 2) campos[itens[i].textContent] = itens[i + 1].textContent;
      }
      return { scriptsNaFicha: document.querySelectorAll('#ficha script').length, valor: campos.Valor, ressalva: campos.Ressalva };
    });
    expect(inseguro).toEqual({ scriptsNaFicha: 0, valor: '<script>alert(1)</script>', ressalva: '<script>alert(1)</script>' });
    await primeira.uncheck();
    await expect(page.locator('#legenda [data-camada-id]')).toHaveCount(0);
    await expect(page.locator('#ficha')).toBeHidden();
  });

  test('valor ausente na ficha vira "Sem informação", não zero', async ({ page }) => {
    await instalarFixtures(page);
    await entrar(page);
    await page.locator('#lista-camadas input[data-camada-id="11"]').check();
    await page.evaluate(() => document.getElementById('mapa').mapa.fitBounds([[-48.08, -15.08], [-47.92, -14.92]], { duration: 0, padding: 0 }));
    // Espera o mapa assentar (fitBounds é assíncrono): sem isso o clique cai antes da linha estar desenhada.
    await page.evaluate(() => new Promise((resolve) => { const mapa = document.getElementById('mapa').mapa; if (mapa.loaded() && !mapa.isMoving()) resolve(); else mapa.once('idle', resolve); }));
    // No celular o mapa fica abaixo da dobra: sem rolar até ele, o clique cairia fora da tela.
    await page.locator('#mapa').scrollIntoViewIfNeeded();
    const meio = await page.evaluate(() => { const p = document.getElementById('mapa').mapa.project([-48, -15]); return { x: p.x, y: p.y }; });
    const caixaMapa = await page.locator('#mapa').boundingBox();
    await page.mouse.click(caixaMapa.x + meio.x, caixaMapa.y + meio.y);
    await expect(page.locator('#ficha')).toBeVisible();
    const valor = await page.locator('#ficha dl').first().evaluate((dl) => [...dl.querySelectorAll('dt')].findIndex((dt) => dt.textContent === 'Valor') >= 0 ? dl.querySelectorAll('dd')[2].textContent : null);
    expect(valor).toBe('Sem informação');
  });

  test('geolocalização após clique não envia coordenadas em URL nem corpo e termina antes das verificações', async ({ page }) => {
    const requisicoes = [];
    page.on('request', (request) => requisicoes.push({ url: request.url(), body: request.postData() }));
    await instalarFixtures(page);
    await page.context().grantPermissions(['geolocation']);
    await page.context().setGeolocation({ latitude: -13.123456, longitude: -46.654321 });
    await entrar(page);
    await page.evaluate(() => {
      window.__geoConcluida = new Promise((resolve) => {
        const original = navigator.geolocation.getCurrentPosition.bind(navigator.geolocation);
        navigator.geolocation.getCurrentPosition = (ok, erro, opcoes) => original((posicao) => { ok(posicao); resolve(); }, (falha) => { erro(falha); resolve(); }, opcoes);
      });
    });
    await page.locator('#minha-localizacao').click();
    await page.evaluate(() => window.__geoConcluida);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    for (const requisicao of requisicoes) {
      expect(requisicao.url).not.toMatch(/latitude|longitude|geolocation|-?13\.123456|-?46\.654321/i);
      expect(requisicao.body ?? '').not.toMatch(/latitude|longitude|geolocation|-?13\.123456|-?46\.654321/i);
    }
  });

  test('satélite não é pedido antes do clique e só carrega sob demanda', async ({ page }) => {
    await instalarFixtures(page, { catalogo: catalogoComGoogle });
    const pedidos = await instalarGoogle(page);
    await entrar(page);
    await expect(page.locator('#fundo-google')).toBeVisible();
    expect(pedidos).toEqual([]);
    await page.locator('#fundo-google').click();
    await expect(page.locator('#mensagem-mapa')).toHaveText('Satélite ligado.');
    expect(pedidos.filter((url) => url.includes('/v1/createSession'))).toHaveLength(1);
  });

  test('falha ao ligar o satélite mostra aviso próprio', async ({ page }) => {
    await instalarFixtures(page, { catalogo: catalogoComGoogle });
    await page.route('https://tile.googleapis.com/**', (route) => route.fulfill({ status: 503, contentType: 'application/json', body: '{}' }));
    await entrar(page);
    await page.locator('#fundo-google').click();
    await expect(page.locator('#mensagem-mapa')).toHaveText('Não foi possível ligar o satélite.');
  });

  test('satélite entra abaixo das camadas de dados, alertas seguem acima e o crédito aparece no rodapé', async ({ page }) => {
    await instalarFixtures(page, { catalogo: catalogoComGoogle });
    await instalarGoogle(page);
    await entrar(page);
    await page.locator('#fundo-google').click();
    await expect(page.locator('#mensagem-mapa')).toHaveText('Satélite ligado.');
    await expect(page.locator('#credito-fundo')).toHaveText('Imagens fixture');
    const ordem = await page.evaluate(() => document.getElementById('mapa').mapa.getStyle().layers.map((camada) => camada.id));
    expect(ordem.indexOf('fundo-online-tiles')).toBeGreaterThanOrEqual(0);
    expect(ordem.indexOf('fundo-online-tiles')).toBeLessThan(ordem.indexOf('camada-10'));
    expect(ordem.indexOf('alertas-destaque-area')).toBeGreaterThan(ordem.indexOf('camada-11'));
    expect(ordem.indexOf('alertas-destaque-linha')).toBeGreaterThan(ordem.indexOf('camada-11'));
    expect(ordem.indexOf('alertas-destaque')).toBeGreaterThan(ordem.indexOf('camada-11'));
  });

  test('status segue carregando até catálogo e camadas resolverem e instalar', async ({ page }) => {
    let liberar;
    const bloqueio = new Promise((resolve) => { liberar = resolve; });
    await page.route(`**${MAPA}/catalogo`, async (route) => {
      await bloqueio;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(catalogo) });
    });
    await page.route(`**${MAPA}/camadas.geojson`, async (route) => {
      await bloqueio;
      await route.fulfill({ status: 200, contentType: 'application/geo+json', body: JSON.stringify(dados) });
    });
    await page.goto(new URL(MAPA, base).toString());
    await expect(page.locator('form button')).toBeEnabled();
    await page.locator('#cpf').fill(CPF);
    await page.locator('#senha').fill(SENHA);
    await page.locator('form button').click();
    await page.waitForURL((url) => url.pathname === MAPA && !url.search && !url.hash);
    await expect(page.locator('#status-mapa')).toHaveText('Mapa carregando.');
    liberar();
    await expect(page.locator('#status-mapa')).toHaveText('Mapa pronto.');
  });

  test('catálogo ou camadas fora da forma mostram erro e não desenham', async ({ page }) => {
    await page.route(`**${MAPA}/catalogo`, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{"fazenda":{}}' }));
    await page.route(`**${MAPA}/camadas.geojson`, (route) => route.fulfill({ status: 200, contentType: 'application/geo+json', body: JSON.stringify(dados) }));
    await entrar(page).catch(() => undefined);
    await expect(page.locator('#status-mapa')).toHaveText('catálogo fora da forma');
  });

  test('camadas de alerta cobrem ponto, linha e área e o texto segue disponível', async ({ page }) => {
    const dadosAlertas = {
      ...dados,
      alertas: [
        { id: 1, tipo: 'ponto', estado: 'aberto', motivo: 'Alerta ponto', visibilidade: 'leitura', geometria: { type: 'Point', coordinates: [-48, -15] } },
        { id: 2, tipo: 'linha', estado: 'aberto', motivo: 'Alerta linha', visibilidade: 'leitura', geometria: { type: 'LineString', coordinates: [[-48.1, -15.1], [-47.9, -14.9]] } },
        { id: 3, tipo: 'area', estado: 'aberto', motivo: 'Alerta area', visibilidade: 'leitura', geometria: { type: 'Polygon', coordinates: [[[-48.1, -15.1], [-47.9, -15.1], [-47.9, -14.9], [-48.1, -14.9], [-48.1, -15.1]]] } },
      ],
    };
    await instalarFixtures(page, { dados: dadosAlertas });
    await entrar(page);
    await expect(page.locator('#alertas')).toContainText('Alerta ponto');
    await expect(page.locator('#alertas')).toContainText('Alerta linha');
    await expect(page.locator('#alertas')).toContainText('Alerta area');
    const camadas = Object.fromEntries((await camadasDoMapa(page)).map((camada) => [camada.id, camada]));
    expect(camadas['alertas-destaque-area'].type).toBe('fill');
    expect(JSON.stringify(camadas['alertas-destaque-area'].filter)).toContain('Polygon');
    expect(camadas['alertas-destaque-linha'].type).toBe('line');
    expect(JSON.stringify(camadas['alertas-destaque-linha'].filter)).toContain('LineString');
    expect(camadas['alertas-destaque'].type).toBe('circle');
    expect(JSON.stringify(camadas['alertas-destaque'].filter)).toContain('Point');
  });

  test('camada de tipo desconhecido desenha polígono, linha e ponto com filtros', async ({ page }) => {
    const catalogoMisto = {
      ...catalogo,
      camadas: [{ id: 12, nome: 'Mista', ordem: 1, tipo: 'desconhecido', estilo: { cor: '#6b7280', preenchimento: '#6b7280', contorno: '#374151', transparencia: 0.7 } }],
    };
    const dadosMistos = {
      ...dados,
      features: [
        { type: 'Feature', id: 1, geometry: { type: 'Polygon', coordinates: [[[-48.1, -15.1], [-47.9, -15.1], [-47.9, -14.9], [-48.1, -14.9], [-48.1, -15.1]]] }, properties: { ...dados.features[0].properties, camada: 'Mista', camada_id: 12 } },
        { type: 'Feature', id: 2, geometry: { type: 'Point', coordinates: [-48, -15] }, properties: { ...dados.features[0].properties, camada: 'Mista', camada_id: 12, feicao_id: 2, atributo: 'ponto' } },
      ],
      alertas: [],
    };
    await instalarFixtures(page, { catalogo: catalogoMisto, dados: dadosMistos });
    await entrar(page);
    const camadas = Object.fromEntries((await camadasDoMapa(page)).map((camada) => [camada.id, camada]));
    expect(camadas['camada-12-poligono'].type).toBe('fill');
    expect(JSON.stringify(camadas['camada-12-poligono'].filter)).toContain('Polygon');
    expect(camadas['camada-12-linha'].type).toBe('line');
    expect(camadas['camada-12-ponto'].type).toBe('circle');
    expect(JSON.stringify(camadas['camada-12-ponto'].filter)).toContain('Point');
    await page.locator('#lista-camadas input[type=checkbox]').check();
    const visiveis = await page.evaluate(() => ['camada-12-poligono', 'camada-12-linha', 'camada-12-ponto'].map((id) => document.getElementById('mapa').mapa.getLayoutProperty(id, 'visibility')));
    expect(visiveis).toEqual(['visible', 'visible', 'visible']);
  });

  test('ficha preserva atributos e feições distintas da mesma camada', async ({ page }) => {
    const dadosAtributos = {
      ...dados,
      features: [
        { ...dados.features[0], id: 201, properties: { ...dados.features[0].properties, feicao_id: 100, atributo: 'acidez_solo', valor: '5.5' } },
        { ...dados.features[0], id: 202, properties: { ...dados.features[0].properties, feicao_id: 100, atributo: 'declividade', valor: '12%' } },
      ],
      alertas: [],
    };
    await instalarFixtures(page, { dados: dadosAtributos });
    await entrar(page);
    await page.locator('#lista-camadas input[type=checkbox]').first().check();
    await page.locator('#mapa').click();
    await expect(page.locator('#ficha')).toBeVisible();
    await expect(page.locator('#ficha-itens dl')).toHaveCount(2);
    await expect(page.locator('#ficha-itens')).toContainText('acidez_solo');
    await expect(page.locator('#ficha-itens')).toContainText('declividade');
  });

  test('dois valores do mesmo atributo na mesma feição abrem a ficha sem erro de chave (each_key_duplicate)', async ({ page }) => {
    const erros = [];
    page.on('pageerror', (erro) => erros.push(String(erro)));
    // Mesmo formato do seed: a feição 100 tem 'area' 12.5 (valor 1) e 'area' 0 (valor 3).
    const dadosDuplicados = {
      ...dados,
      features: [
        { ...dados.features[0], id: 1, properties: { ...dados.features[0].properties, feicao_id: 100, atributo: 'area', valor: '12.5' } },
        { ...dados.features[0], id: 3, properties: { ...dados.features[0].properties, feicao_id: 100, atributo: 'area', valor: '0' } },
      ],
      alertas: [],
    };
    await instalarFixtures(page, { dados: dadosDuplicados });
    await entrar(page);
    await page.locator('#lista-camadas input[type=checkbox]').first().check();
    await page.locator('#mapa').click();
    await expect(page.locator('#ficha-itens dl')).toHaveCount(2);
    await expect(page.locator('#ficha-itens')).toContainText('12.5');
    expect(erros, 'erros de página na ficha').toEqual([]);
  });

  test('mover camadas atualiza ordem canônica no mapa, controles, legenda e ficha aberta', async ({ page }) => {
    const dadosSobrepostos = {
      ...dados,
      features: [
        { ...dados.features[0], properties: { ...dados.features[0].properties, camada: 'Poligonos', camada_id: 10 } },
        { ...dados.features[0], id: 102, properties: { ...dados.features[0].properties, camada: 'Estimativas', camada_id: 11, feicao_id: 102, atributo: 'outro' } },
      ],
    };
    const catalogoSobreposto = { ...catalogo, camadas: [catalogo.camadas[0], { ...catalogo.camadas[1], tipo: 'poligono' }] };
    await instalarFixtures(page, { catalogo: catalogoSobreposto, dados: dadosSobrepostos });
    await entrar(page);
    for (const check of await page.locator('#lista-camadas input[type=checkbox]').all()) await check.check();
    await page.locator('#mapa').click();
    await expect(page.locator('#ficha-itens dl')).toHaveCount(2);
    const ordemDaFicha = () => page.locator('#ficha-itens dl').evaluateAll((dls) => dls.map((dl) => dl.querySelector('dd').textContent));
    expect(await ordemDaFicha()).toEqual(['Poligonos', 'Estimativas']);
    await page.locator('#lista-camadas li', { has: page.locator('input[data-camada-id="11"]') }).getByRole('button', { name: 'Subir' }).click();
    const controles = await page.locator('#lista-camadas input[type=checkbox]').evaluateAll((checks) => checks.map((check) => Number(check.dataset.camadaId)));
    expect(controles).toEqual([11, 10]);
    const legenda = await page.locator('#legenda [data-camada-id]').evaluateAll((itens) => itens.map((item) => Number(item.dataset.camadaId)));
    expect(legenda).toEqual([11, 10]);
    expect(await ordemDaFicha()).toEqual(['Estimativas', 'Poligonos']);
    const mapaOrdem = await page.evaluate(() => document.getElementById('mapa').mapa.getStyle().layers.map((camada) => camada.id).filter((id) => id.startsWith('camada-')));
    expect(mapaOrdem).toEqual(['camada-10', 'camada-11']);
  });

  test('seleção usa a geometria clicada: ponto aceita tolerância em pixels e polígono ignora fora da forma', async ({ page }) => {
    const catalogoSelecao = {
      ...catalogo,
      camadas: [
        { id: 10, nome: 'Ponto', ordem: 1, tipo: 'ponto', estilo: catalogo.camadas[0].estilo },
        { id: 11, nome: 'Recorte', ordem: 2, tipo: 'poligono', estilo: catalogo.camadas[0].estilo },
      ],
    };
    const dadosSelecao = {
      ...dados,
      features: [
        { type: 'Feature', id: 301, geometry: { type: 'Point', coordinates: [-48, -15] }, properties: { ...dados.features[0].properties, camada: 'Ponto', camada_id: 10, feicao_id: 301, atributo: 'ponto', valor: 'p' } },
        {
          type: 'Feature', id: 302,
          // Polígono em L: o canto (-48.1,-14.9) está na caixa envolvente, mas fora da área preenchida.
          geometry: { type: 'Polygon', coordinates: [[[-48.1, -15.1], [-47.9, -15.1], [-47.9, -14.95], [-47.95, -14.95], [-47.95, -14.9], [-48.1, -14.9], [-48.1, -15.1]]] },
          properties: { ...dados.features[0].properties, camada: 'Recorte', camada_id: 11, feicao_id: 302, atributo: 'area', valor: 'a' },
        },
      ],
      alertas: [],
    };
    await instalarFixtures(page, { catalogo: catalogoSelecao, dados: dadosSelecao });
    await entrar(page);
    await page.locator('#lista-camadas input[data-camada-id="10"]').check();
    await page.evaluate(() => document.getElementById('mapa').mapa.fitBounds([[-48.1, -15.1], [-47.9, -14.9]], { duration: 0, padding: 0 }));
    const ponto = await page.evaluate(() => { const p = document.getElementById('mapa').mapa.project([-48, -15]); return { x: p.x, y: p.y }; });
    // Na 320×568 o cabeçalho e a barra empurram o mapa para baixo da dobra: o mapa entra na tela antes de medir o clique.
    await page.locator('#mapa').scrollIntoViewIfNeeded();
    const caixaMapa = await page.locator('#mapa').boundingBox();
    await page.mouse.click(caixaMapa.x + ponto.x + 4, caixaMapa.y + ponto.y);
    await expect(page.locator('#ficha')).toBeVisible();
    await expect(page.locator('#ficha-itens')).toContainText('ponto');
    await page.locator('#lista-camadas input[data-camada-id="10"]').uncheck();
    await page.locator('#lista-camadas input[data-camada-id="11"]').check();
    const fora = await page.evaluate(() => { const p = document.getElementById('mapa').mapa.project([-47.92, -14.92]); return { x: p.x, y: p.y }; });
    await page.mouse.click(caixaMapa.x + fora.x, caixaMapa.y + fora.y);
    await expect(page.locator('#ficha')).toBeHidden();
  });

  test('sessão vencida no catálogo leva ao login com aviso e a fazenda como próximo passo', async ({ page }) => {
    await instalarFixtures(page);
    await entrar(page);
    // O servidor responde 302 para /entrar quando a sessão venceu; o fetch segue e recebe 200 com HTML de login.
    await page.route(`**${MAPA}/catalogo`, (route) => route.fulfill({ status: 302, headers: { Location: `/entrar?aviso=sessao_expirada&proximo=${encodeURIComponent(MAPA)}` } }));
    await page.route('**/entrar**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<p>login fixture</p>' }));
    await page.reload();
    await page.waitForURL(/\/entrar\?aviso=sessao_expirada/);
    const destino = new URL(page.url());
    expect(destino.pathname).toBe('/entrar');
    expect(destino.searchParams.get('aviso')).toBe('sessao_expirada');
    expect(destino.searchParams.get('proximo')).toBe(MAPA);
  });

  test('dois cliques no satélite enquanto a sessão é criada geram um único createSession', async ({ page }) => {
    await instalarFixtures(page, { catalogo: catalogoComGoogle });
    const pedidos = await instalarGoogle(page);
    // Segura a resposta de createSession: o segundo clique cai com a primeira ligação ainda em curso.
    let liberar;
    const bloqueio = new Promise((resolve) => { liberar = resolve; });
    let retidos = 0;
    await page.route('https://tile.googleapis.com/**/v1/createSession**', async (route) => {
      if (route.request().method() === 'OPTIONS') return route.fallback();
      retidos += 1;
      await bloqueio;
      return route.fallback();
    });
    await entrar(page);
    await page.locator('#fundo-google').click();
    await page.locator('#fundo-google').click();
    await expect.poll(() => retidos).toBe(1);
    // Dá tempo a um segundo createSession indevido de sair; com o código certo ele não sai.
    await page.waitForTimeout(1000);
    expect(retidos).toBe(1);
    liberar();
    await expect(page.locator('#mensagem-mapa')).toHaveText('Satélite ligado.');
    expect(pedidos.filter((url) => url.includes('/v1/createSession'))).toHaveLength(1);
  });

  test('falha ao montar o satélite limpa fonte e camada e a nova tentativa liga de verdade', async ({ page }) => {
    await instalarFixtures(page, { catalogo: catalogoComGoogle });
    await instalarGoogle(page);
    await entrar(page);
    // Falha uma vez só, ao adicionar a camada do satélite; a fonte já entrou nesse ponto.
    await page.evaluate(() => {
      const mapa = document.getElementById('mapa').mapa;
      const original = mapa.addLayer.bind(mapa);
      let falhou = false;
      mapa.addLayer = (camada, antes) => {
        if (!falhou && camada.id === 'fundo-online-tiles') {
          falhou = true;
          throw new Error('falha fixture');
        }
        return original(camada, antes);
      };
    });
    const estado = () => page.evaluate(() => {
      const mapa = document.getElementById('mapa').mapa;
      return { fonte: Boolean(mapa.getSource('fundo-online')), camada: Boolean(mapa.getLayer('fundo-online-tiles')) };
    });
    await page.locator('#fundo-google').click();
    await expect(page.locator('#mensagem-mapa')).toHaveText('Não foi possível ligar o satélite.');
    expect(await estado()).toEqual({ fonte: false, camada: false });
    await page.locator('#fundo-google').click();
    await expect(page.locator('#mensagem-mapa')).toHaveText('Satélite ligado.');
    expect(await estado()).toEqual({ fonte: true, camada: true });
  });

  // T6.2: a trilha é texto (Empresa / Fazenda, sem link); o nome da empresa vem do /escopo da sessão real.
  test('trilha mostra empresa e fazenda como texto, sem link', async ({ page }) => {
    await instalarFixtures(page);
    await entrar(page);
    const trilha = page.getByRole('navigation', { name: 'Você está em' });
    await expect(trilha).toContainText('Empresa Sintetica');
    await expect(trilha.getByRole('listitem').last()).toHaveText('Fazenda Fixture');
    await expect(trilha.getByRole('listitem').last()).toHaveAttribute('aria-current', 'page');
    await expect(trilha.locator('a')).toHaveCount(0);
  });

  // T6.1 (estilo inicial por tipo): a cor de preenchimento e de contorno sai do catálogo, não de cor fixa do código.
  test('estilo inicial da camada de polígono vem do catálogo (preenchimento e contorno)', async ({ page }) => {
    await instalarFixtures(page);
    await entrar(page);
    const cores = await page.evaluate(() => {
      const mapa = document.getElementById('mapa').mapa;
      return { preenchimento: mapa.getPaintProperty('camada-10', 'fill-color'), contorno: mapa.getPaintProperty('camada-10', 'fill-outline-color') };
    });
    expect(cores).toEqual({ preenchimento: '#438851', contorno: '#1f5d31' });
  });

  // T6.5: nome hostil vindo do servidor aparece literal no título e na trilha; nenhum diálogo, elemento ou atributo nasce dele.
  test('nome hostil da fazenda aparece como texto no título e na trilha, sem executar', async ({ page }) => {
    const hostil = '<img src=x onerror="alert(1)">Fazenda <b>X</b>';
    const disparos = [];
    page.on('dialog', (dialogo) => { disparos.push(dialogo.message()); void dialogo.dismiss(); });
    await instalarFixtures(page, { catalogo: { ...catalogo, fazenda: { ...catalogo.fazenda, nome: hostil } } });
    await entrar(page);
    await expect(page.locator('#titulo-fazenda')).toHaveText(hostil);
    await expect(page.getByRole('navigation', { name: 'Você está em' }).getByRole('listitem').last()).toHaveText(hostil);
    expect(await page.evaluate(() => document.querySelectorAll('img[src="x"], #titulo-fazenda b').length)).toBe(0);
    expect(disparos, 'diálogo de alerta disparado por texto do servidor').toEqual([]);
  });

  // T6.2 (telas.md §4, abaixo de 48 rem): a ficha vira folha até a base; "Fechar ficha" e Esc devolvem o painel.
  // Acima de 48 rem a ficha continua no fluxo (position static) e Esc não fecha nada.
  test('ficha vira folha abaixo de 48 rem, fecha pelo botão e pelo Esc; acima segue no fluxo', async ({ page }) => {
    const dadosSemAlertas = { ...dados, alertas: [] };
    await instalarFixtures(page, { dados: dadosSemAlertas });
    await page.setViewportSize({ width: 320, height: 568 });
    await entrar(page);
    await page.locator('#lista-camadas input[type=checkbox]').first().check();
    await page.locator('#mapa').click();
    const ficha = page.locator('#ficha');
    await expect(ficha).toBeVisible();
    const folha = await ficha.boundingBox();
    expect(Math.round(folha.y + folha.height), 'a folha chega à base da janela').toBe(568);
    expect(Math.abs(folha.y - 568 * 0.25), 'a folha começa a 25% da altura da janela').toBeLessThanOrEqual(1);
    expect(await ficha.evaluate((el) => getComputedStyle(el).position)).toBe('fixed');
    await page.locator('#fechar-ficha').click();
    await expect(ficha).toBeHidden();
    await page.locator('#mapa').click();
    await expect(ficha).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(ficha).toBeHidden();
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.locator('#mapa').click();
    await expect(ficha).toBeVisible();
    expect(await ficha.evaluate((el) => getComputedStyle(el).position), 'acima de 48 rem a ficha segue no fluxo').toBe('static');
    await page.keyboard.press('Escape');
    await expect(ficha, 'Esc não fecha a ficha acima de 48 rem').toBeVisible();
  });

  for (const viewport of [{ width: 1280, height: 720 }, { width: 320, height: 568 }]) {
    test(`responde em ${viewport.width}x${viewport.height}`, async ({ page }) => {
      await instalarFixtures(page);
      await page.setViewportSize(viewport);
      await entrar(page);
      await expect(page.locator('#mapa')).toBeVisible();
      await expect(page.locator('#lista-camadas')).toBeVisible();
      const cabe = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
      expect(cabe, 'a página rola na horizontal').toBe(true);
    });
  }
});
