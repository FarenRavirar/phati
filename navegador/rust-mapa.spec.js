const { test, expect } = require('@playwright/test');
const crypto = require('node:crypto');

const arquivos = {
  '/static/projeto/terceiros/maplibre/maplibre-gl.mjs': 'fbbdf8ddd9a48e49059a4be6795a4f214a711314bb5809f72d3730b48e7897e3',
  '/static/projeto/terceiros/maplibre/maplibre-gl-worker.mjs': '0bf06492bdb7ba3d4132b78e435621bfba60d5250967991c02b1a73affea8cd5',
  '/static/projeto/terceiros/maplibre/maplibre-gl.css': 'a90798a1953017790e590f7e1bd35ff103a8a4263972cb47290b78adf86f8c20',
};

const base = process.env.PHATI_URL_NAVEGADOR;
test.beforeAll(() => { expect(base, 'PHATI_URL_NAVEGADOR').toBeTruthy(); });

test('MapLibre local mantém integridade e WebGL2', async ({ page, request }) => {
  const hosts = new Set();
  page.on('request', (requisicao) => {
    const url = new URL(requisicao.url());
    if (url.protocol === 'http:' || url.protocol === 'https:') hosts.add(url.hostname);
  });

  for (const [caminho, sha] of Object.entries(arquivos)) {
    const resposta = await request.get(new URL(caminho, base).toString());
    expect(resposta.ok()).toBeTruthy();
    const bruto = await resposta.body();
    expect(crypto.createHash('sha256').update(bruto).digest('hex')).toBe(sha);
  }

  await page.goto(new URL('/empresa/1/fazenda/1', base).toString());
  await expect(page).toHaveURL(/\/entrar\?/);
  await page.locator('#cpf').fill('52998224725');
  await page.locator('#senha').fill('senha-correta');
  const respostaMapaPromise = page.waitForResponse((resposta) => resposta.url() === new URL('/empresa/1/fazenda/1', base).toString());
  await page.locator('form button').click();
  const respostaMapa = await respostaMapaPromise;
  const csp = respostaMapa.headers()['content-security-policy'];
  expect(csp).toContain("img-src 'self' data: blob:");
  await page.waitForURL(/\/empresa\/1\/fazenda\/1$/);
  await page.waitForFunction(() => document.querySelector('#ponte-status')?.textContent === 'Mapa pronto.');

  const mapa = await page.evaluate(() => ({
    webgl2: !!document.querySelector('#mapa canvas')?.getContext('webgl2'),
    classe: document.querySelector('#mapa canvas')?.constructor.name,
    status: document.querySelector('#ponte-status')?.textContent,
  }));
  expect(mapa).toEqual({ webgl2: true, classe: 'HTMLCanvasElement', status: 'Mapa pronto.' });
  expect([...hosts].every((host) => ['127.0.0.1', 'localhost'].includes(host))).toBeTruthy();

  const outraEmpresa = await page.request.get(new URL('/empresa/999/fazenda/1', base).toString());
  expect(outraEmpresa.status()).toBe(404);
});

test('URL direta sem sessão termina no login', async ({ request }) => {
  const resposta = await request.get(new URL('/empresa/1/fazenda/1', base).toString(), { maxRedirects: 0 });
  expect(resposta.status()).toBe(302);
  expect(resposta.headers().location).toMatch(/^\/entrar\?/);
});

test('export wasm da ponte altera o DOM a partir de sentinela e falha sem ponte-status', async ({ page }) => {
  await page.goto(new URL('/empresa/1/fazenda/1', base).toString());
  await expect(page).toHaveURL(/\/entrar\?/);
  await page.locator('#cpf').fill('52998224725');
  await page.locator('#senha').fill('senha-correta');
  await page.locator('form button').click();
  await page.waitForURL(/\/empresa\/1\/fazenda\/1$/);
  await page.waitForFunction(() => document.querySelector('#ponte-status')?.textContent === 'Mapa pronto.');
  const resultado = await page.evaluate(async () => {
    const modulo = await import('/static/ponte-mapa.js');
    await modulo.default('/static/ponte-mapa.wasm');
    const elemento = document.createElement('p');
    elemento.id = 'ponte-status';
    elemento.textContent = 'sentinela';
    const existente = document.getElementById('ponte-status');
    existente?.remove();
    document.body.append(elemento);
    await modulo.enquadrar();
    const alterado = elemento.textContent;
    elemento.id = 'ponte-status-removido';
    let erro = null;
    try {
      await modulo.enquadrar();
    } catch (falha) {
      erro = String(falha);
    }
    return { alterado, erro };
  });
  expect(resultado.alterado).not.toBe('sentinela');
  expect(resultado.alterado).toBe('Mapa pronto.');
  expect(resultado.erro).toContain('status do mapa ausente');
});
