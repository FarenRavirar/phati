const { test, expect } = require('@playwright/test');

const base = process.env.PHATI_URL_NAVEGADOR;
expect(base, 'PHATI_URL_NAVEGADOR').toBeTruthy();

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

async function instalarFixtures(page) {
  await page.route('**/empresa/1/fazenda/1/catalogo', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(catalogo) }));
  await page.route('**/empresa/1/fazenda/1/camadas.geojson', (route) => route.fulfill({ status: 200, contentType: 'application/geo+json', body: JSON.stringify(dados) }));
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

test.describe('Mapa Rust T4.2-T4.5', () => {
  test('consulta local, camadas, alertas, ficha de dez campos e texto hostil ficam no DOM como texto', async ({ page }) => {
    await instalarFixtures(page);
    await entrar(page);
    const primeira = page.locator('#lista-camadas input[type=checkbox]').first();
    await primeira.check();
    await expect(page.locator('#legenda [data-camada-id]')).toHaveCount(1);
    await expect(page.locator('#legenda-alertas')).toHaveText('Alertas');
    await page.locator('#mapa').click();
    await expect(page.locator('#ficha')).toBeVisible();
    await expect(page.locator('#ficha dt')).toHaveCount(10);
    await expect(page.locator('#ficha')).toContainText('Medição de campo');
    await expect(page.locator('#ficha')).toContainText('<script>alert(1)</script>');
    const inseguro = await page.evaluate(() => ({ scripts: [...document.scripts].filter((script) => script.textContent.includes('<script>alert(1)</script>')).length, texto: document.body.textContent.includes('<script>alert(1)</script>') }));
    expect(inseguro).toEqual({ scripts: 0, texto: true });
    await primeira.uncheck();
    await expect(page.locator('#legenda [data-camada-id]')).toHaveCount(0);
  });

  test('geolocalização após clique não envia coordenadas e satélite só carrega sob demanda', async ({ page }) => {
    const requisicoes = [];
    page.on('request', (request) => requisicoes.push(request.url()));
    await instalarFixtures(page);
    await page.context().grantPermissions(['geolocation']);
    await page.context().setGeolocation({ latitude: -15, longitude: -47 });
    await entrar(page);
    await page.locator('#minha-localizacao').click();
    await page.waitForTimeout(100);
    expect(requisicoes.some((url) => /latitude|longitude|geolocation/i.test(url))).toBeFalsy();
    await page.route('**/static/projeto/fundo-google.js', (route) => route.fulfill({ status: 200, contentType: 'text/javascript', body: 'export async function criarFundo(){throw new Error("interceptado")}' }));
    await page.locator('#fundo-google').evaluate((elemento) => { elemento.hidden = false; });
    await page.locator('#fundo-google').click();
    await expect(page.locator('#mensagem-mapa')).toContainText(/satélite/i);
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
