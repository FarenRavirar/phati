const { test, expect } = require('@playwright/test');

const base = process.env.PHATI_URL_NAVEGADOR;
test.beforeAll(() => { expect(base, 'PHATI_URL_NAVEGADOR').toBeTruthy(); });

const catalogo = {
  fazenda: { id: 1, empresa_id: 1, nome: 'Fazenda Fixture', area: '10 ha', municipio: 'Municipio Fixture' },
  camadas: [
    { id: 10, nome: 'Poligonos', ordem: 1, tipo: 'poligono', estilo: { cor: '#438851', preenchimento: '#438851', contorno: '#1f5d31', transparencia: 0.45 } },
    { id: 11, nome: 'Estimativas', ordem: 2, tipo: 'linha', estilo: { cor: '#d97706', preenchimento: '#d97706', contorno: '#92400e', transparencia: 0.45 } },
  ],
};

const dados = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature', id: 100,
      geometry: { type: 'Polygon', coordinates: [[[-48.1, -15.1], [-47.9, -15.1], [-47.9, -14.9], [-48.1, -14.9], [-48.1, -15.1]]] },
      properties: {
        camada: 'Poligonos', camada_id: 10, feicao_id: 100, atributo: 'nota', valor: '<script>alert(1)</script>', unidade: 'u', fonte: 'Fonte fixture', data: '18/12/2026', situacao: 'Vigente', ressalva: '<script>alert(1)</script>', origem: 'Medição de campo', metodo: 'Campo', grupo: 'Poligonos',
      },
    },
    {
      type: 'Feature', id: 101,
      geometry: { type: 'LineString', coordinates: [[-48.08, -15.08], [-47.92, -14.92]] },
      properties: {
        camada: 'Estimativas', camada_id: 11, feicao_id: 101, atributo: 'declividade', valor: 'Sem informação', unidade: '%', fonte: 'Fonte fixture', data: '18/12/2026', situacao: 'Em análise', ressalva: 'Estimativa fixture', origem: 'Estimativa', metodo: 'Interpolação', grupo: 'Estimativas',
      },
    },
  ],
  alertas: [{ id: 1, tipo: 'lacuna', estado: 'aberto', motivo: 'Alerta fixture', visibilidade: 'leitura', geometria: { type: 'Point', coordinates: [-48, -15] } }],
  camadas: catalogo.camadas,
};

async function instalarFixtures(page, { catalogo: cat = catalogo, dados: dad = dados } = {}) {
  await page.route('**/empresa/1/fazenda/1/catalogo', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(cat) }));
  await page.route('**/empresa/1/fazenda/1/camadas.geojson', (route) => route.fulfill({ status: 200, contentType: 'application/geo+json', body: JSON.stringify(dad) }));
}

async function entrar(page) {
  await page.goto(new URL('/empresa/1/fazenda/1', base).toString());
  if (await page.locator('#cpf').count()) {
    await page.locator('#cpf').fill('52998224725');
    await page.locator('#senha').fill('senha-correta');
    await page.locator('form button').click();
  }
  await page.waitForURL(/\/empresa\/1\/fazenda\/1$/);
  await expect(page.locator('#ponte-status')).toHaveText('Mapa pronto.');
}

async function mostrarBotaoGoogle(page) {
  await page.evaluate(() => {
    document.body.dataset.googleKey = 'chave-fixture';
    document.getElementById('fundo-google').hidden = false;
  });
}

const camadasDoMapa = (page) => page.evaluate(() => document.getElementById('mapa').mapa.getStyle().layers.map((camada) => ({ id: camada.id, type: camada.type, filter: camada.filter })));

test.describe('Mapa Rust T4.2-T4.5', () => {
  test('consulta local, camadas, alertas, ficha de dez campos e texto hostil ficam no DOM como texto', async ({ page }) => {
    await instalarFixtures(page);
    await entrar(page);
    await expect(page.locator('#fundo-google')).toBeHidden();
    const primeira = page.locator('#lista-camadas input[type=checkbox]').first();
    await primeira.check();
    await expect(page.locator('#legenda [data-camada-id]')).toHaveCount(1);
    await expect(page.locator('#legenda-alertas')).toHaveText('Alertas');
    await page.locator('#mapa').click();
    await expect(page.locator('#ficha')).toBeVisible();
    await expect(page.locator('#ficha dt')).toHaveCount(10);
    await expect(page.locator('#ficha')).toContainText('Medição de campo');
    await expect(page.locator('#ficha')).toContainText('<script>alert(1)</script>');
    const inseguro = await page.evaluate(() => {
      const campos = {};
      const dl = document.querySelector('#ficha dl');
      if (dl) {
        const itens = [...dl.querySelectorAll('dt, dd')];
        for (let i = 0; i + 1 < itens.length; i += 2) campos[itens[i].textContent] = itens[i + 1].textContent;
      }
      return {
        scriptsNaFicha: document.querySelectorAll('#ficha script').length,
        valor: campos.Valor,
        ressalva: campos.Ressalva,
      };
    });
    expect(inseguro).toEqual({
      scriptsNaFicha: 0,
      valor: '<script>alert(1)</script>',
      ressalva: '<script>alert(1)</script>',
    });
    await primeira.uncheck();
    await expect(page.locator('#legenda [data-camada-id]')).toHaveCount(0);
    await expect(page.locator('#ficha')).toBeHidden();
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

  test('satélite não é solicitado antes do clique e só carrega sob demanda', async ({ page }) => {
    const pedidos = [];
    await page.route('**/static/projeto/fundo-google.js', async (route) => {
      pedidos.push(route.request().url());
      await route.fulfill({ status: 200, contentType: 'text/javascript', body: 'export async function criarFundo(){ return { fontes: {}, camadas: [], aoCriarMapa(){} }; }' });
    });
    await instalarFixtures(page);
    await entrar(page);
    expect(pedidos).toEqual([]);
    await mostrarBotaoGoogle(page);
    const pedido = page.waitForRequest(/\/static\/projeto\/fundo-google\.js/);
    await page.locator('#fundo-google').click();
    await pedido;
    await expect(page.locator('#mensagem-mapa')).toHaveText('Satélite ligado.');
    expect(pedidos).toHaveLength(1);
  });

  test('falha ao ligar o satélite mostra aviso próprio', async ({ page }) => {
    await page.route('**/static/projeto/fundo-google.js', (route) => route.fulfill({ status: 200, contentType: 'text/javascript', body: 'export async function criarFundo(){ throw new Error("interceptado"); }' }));
    await instalarFixtures(page);
    await entrar(page);
    await mostrarBotaoGoogle(page);
    await page.locator('#fundo-google').click();
    await expect(page.locator('#mensagem-mapa')).toHaveText('Não foi possível ligar o satélite.');
  });

  test('satélite entra abaixo das camadas de dados, alertas seguem acima e aoCriarMapa recebe o crédito', async ({ page }) => {
    await page.route('**/static/projeto/fundo-google.js', (route) => route.fulfill({
      status: 200,
      contentType: 'text/javascript',
      body: `export async function criarFundo(){
        window.__chamadas = [];
        return {
          fontes: {},
          camadas: [{ id: 'fundo-fake', type: 'background', paint: { 'background-color': '#123456' } }],
          aoCriarMapa(mapa, opcoes) { window.__chamadas.push({ mapa: Boolean(mapa), credito: opcoes?.dados?.id ?? null }); },
        };
      }`,
    }));
    await instalarFixtures(page);
    await entrar(page);
    await mostrarBotaoGoogle(page);
    await page.locator('#fundo-google').click();
    await expect(page.locator('#mensagem-mapa')).toHaveText('Satélite ligado.');
    const chamadas = await page.evaluate(() => window.__chamadas);
    expect(chamadas).toEqual([{ mapa: true, credito: 'credito-fundo' }]);
    const ordem = await page.evaluate(() => document.getElementById('mapa').mapa.getStyle().layers.map((camada) => camada.id));
    expect(ordem.indexOf('fundo-fake')).toBeGreaterThanOrEqual(0);
    expect(ordem.indexOf('fundo-fake')).toBeLessThan(ordem.indexOf('camada-10'));
    expect(ordem.indexOf('alertas-destaque-area')).toBeGreaterThan(ordem.indexOf('camada-11'));
    expect(ordem.indexOf('alertas-destaque-linha')).toBeGreaterThan(ordem.indexOf('camada-11'));
    expect(ordem.indexOf('alertas-destaque')).toBeGreaterThan(ordem.indexOf('camada-11'));
  });

  test('status segue carregando até catálogo e camadas resolverem e instalar', async ({ page }) => {
    let liberar;
    const bloqueio = new Promise((resolve) => { liberar = resolve; });
    await page.route('**/empresa/1/fazenda/1/catalogo', async (route) => {
      await bloqueio;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(catalogo) });
    });
    await page.route('**/empresa/1/fazenda/1/camadas.geojson', async (route) => {
      await bloqueio;
      await route.fulfill({ status: 200, contentType: 'application/geo+json', body: JSON.stringify(dados) });
    });
    await page.goto(new URL('/empresa/1/fazenda/1', base).toString());
    await page.locator('#cpf').fill('52998224725');
    await page.locator('#senha').fill('senha-correta');
    await page.locator('form button').click();
    await page.waitForURL(/\/empresa\/1\/fazenda\/1$/);
    await expect(page.locator('#ponte-status')).toHaveText('Mapa carregando.');
    liberar();
    await expect(page.locator('#ponte-status')).toHaveText('Mapa pronto.');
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

  test('mover camadas atualiza ordem canônica no mapa, controles, legenda e ficha aberta', async ({ page }) => {
    const dadosSobrepostos = {
      ...dados,
      features: [
        { ...dados.features[0], properties: { ...dados.features[0].properties, camada: 'Poligonos', camada_id: 10 } },
        { ...dados.features[0], id: 102, properties: { ...dados.features[0].properties, camada: 'Estimativas', camada_id: 11, feicao_id: 102, atributo: 'outro' } },
      ],
    };
    const catalogoSobreposto = {
      ...catalogo,
      camadas: [
        catalogo.camadas[0],
        { ...catalogo.camadas[1], tipo: 'poligono' },
      ],
    };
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
        {
          type: 'Feature', id: 301,
          geometry: { type: 'Point', coordinates: [-48, -15] },
          properties: { ...dados.features[0].properties, camada: 'Ponto', camada_id: 10, feicao_id: 301, atributo: 'ponto', valor: 'p' },
        },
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

  for (const viewport of [{ width: 1280, height: 720 }, { width: 320, height: 568 }]) {
    test(`responde em ${viewport.width}x${viewport.height}`, async ({ page }) => {
      await instalarFixtures(page);
      await page.setViewportSize(viewport);
      await entrar(page);
      await expect(page.locator('#mapa')).toBeVisible();
      await expect(page.locator('#lista-camadas')).toBeVisible();
    });
  }
});
