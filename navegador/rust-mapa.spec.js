const { test, expect } = require('@playwright/test');
const { violacoes } = require('./axe.js');

// Mapa da fazenda no SvelteKit (T5.9.14): MapLibre real pelo build do npm, sem ponte wasm nem CDN, CSP sem erro e
// acesso negado por URL direta. Dado sintético do banco descartável (CPF 52998224725, empresa 1, fazenda 1; a empresa 2, fazenda 3, é a de outra empresa).
const base = process.env.PHATI_URL_NAVEGADOR;
const CPF = '52998224725';
const SENHA = process.env.PHATI_SENHA_SINTETICA;
const MAPA = '/empresa/1/fazenda/1';

test.beforeAll(() => {
  expect(base, 'PHATI_URL_NAVEGADOR').toBeTruthy();
  expect(SENHA, 'PHATI_SENHA_SINTETICA').toBeTruthy();
});

// Violação de CSP vai ao console do navegador: a prova é que nenhuma aparece no mapa.
function coletarViolacoesDeCsp(page) {
  const violacoes = [];
  page.on('console', (mensagem) => {
    if (/content security policy|Content-Security-Policy/i.test(mensagem.text())) violacoes.push(mensagem.text());
  });
  page.on('pageerror', (erro) => violacoes.push(String(erro)));
  return violacoes;
}

async function entrarNoMapa(page) {
  await page.goto(new URL(MAPA, base).toString());
  await expect(page).toHaveURL(/\/entrar\?/);
  // O botão só liga com o token CSRF; esperar aqui evita preencher antes da hidratação.
  await expect(page.locator('form button')).toBeEnabled();
  await page.locator('#cpf').fill(CPF);
  await page.locator('#senha').fill(SENHA);
  await page.locator('form button').click();
  await page.waitForURL((url) => url.pathname === MAPA && !url.search && !url.hash);
  await expect(page.locator('#status-mapa')).toHaveText('Mapa pronto.');
}

test('mapa real carrega com WebGL2 e só fala com a própria origem (sem CDN)', async ({ page }) => {
  const hosts = new Set();
  page.on('request', (requisicao) => {
    const url = new URL(requisicao.url());
    if (url.protocol === 'http:' || url.protocol === 'https:') hosts.add(url.hostname);
  });
  const violacoes = coletarViolacoesDeCsp(page);
  await entrarNoMapa(page);
  const mapa = await page.evaluate(() => ({
    webgl2: !!document.querySelector('#mapa canvas')?.getContext('webgl2'),
    classe: document.querySelector('#mapa canvas')?.constructor.name,
    status: document.querySelector('#status-mapa')?.textContent,
  }));
  expect(mapa).toEqual({ webgl2: true, classe: 'HTMLCanvasElement', status: 'Mapa pronto.' });
  expect([...hosts].every((host) => ['127.0.0.1', 'localhost'].includes(host))).toBeTruthy();
  expect(violacoes, 'erros de CSP ou de página no mapa').toEqual([]);
});

test('a ponte wasm saiu do build: /static/ponte-mapa.js e .wasm não existem mais', async ({ request }) => {
  for (const caminho of ['/static/ponte-mapa.js', '/static/ponte-mapa.wasm']) {
    const resposta = await request.get(new URL(caminho, base).toString(), { maxRedirects: 0 });
    expect(resposta.status(), caminho).toBe(404);
  }
});

test('a CSP do mapa vem do build (hash) e o cabeçalho confere com a meta, sem unsafe-inline', async ({ page }) => {
  let csp = '';
  page.on('response', (resposta) => {
    if (new URL(resposta.url()).pathname === MAPA && resposta.status() === 200) csp = resposta.headers()['content-security-policy'] ?? '';
  });
  await entrarNoMapa(page);
  expect(csp).toContain("script-src 'self' 'sha256-");
  // img-src ganha a origem do satélite quando ligado: a conferência é por token, não pela ordem.
  expect(csp).toMatch(/img-src [^;]*'self'[^;]*data:[^;]*blob:/);
  expect(csp).not.toContain('unsafe-inline');
  expect(csp).not.toContain('wasm-unsafe-eval');
});

test('URL direta do mapa sem sessão termina no login (acesso negado)', async ({ request }) => {
  const resposta = await request.get(new URL(MAPA, base).toString(), { maxRedirects: 0 });
  expect([302, 303]).toContain(resposta.status());
  expect(resposta.headers().location).toMatch(/^\/entrar\?/);
});

test('dados do mapa por URL direta sem sessão não saem (acesso negado)', async ({ request }) => {
  for (const caminho of [`${MAPA}/catalogo`, `${MAPA}/camadas.geojson`, `${MAPA}/arvore`]) {
    const resposta = await request.get(new URL(caminho, base).toString(), { maxRedirects: 0 });
    expect([302, 303], caminho).toContain(resposta.status());
    expect(resposta.headers().location, caminho).toMatch(/^\/entrar\?/);
  }
});

test('fazenda de outra empresa e id inexistente respondem 404 igual, com sessão', async ({ page }) => {
  await entrarNoMapa(page);
  const outra = await page.request.get(new URL('/empresa/2/fazenda/3', base).toString(), { maxRedirects: 0 });
  const inexistente = await page.request.get(new URL('/empresa/999/fazenda/1', base).toString(), { maxRedirects: 0 });
  expect(outra.status()).toBe(404);
  expect(inexistente.status()).toBe(404);
  expect(await outra.text()).toBe(await inexistente.text());
});

test('dado de outra empresa por JSON com sessão responde 404 (acesso negado)', async ({ page }) => {
  await entrarNoMapa(page);
  const catalogo = await page.request.get(new URL('/empresa/2/fazenda/3/catalogo', base).toString(), { maxRedirects: 0 });
  const camadas = await page.request.get(new URL('/empresa/2/fazenda/3/camadas.geojson', base).toString(), { maxRedirects: 0 });
  expect(catalogo.status()).toBe(404);
  expect(camadas.status()).toBe(404);
});

// Axe (WCAG 2.2 AA, mesma config de navegador/axe.js) no mapa e na tela de entrar, no viewport do projeto (1280×720 ou
// 320×568). A captura vai como anexo do teste, para a conferência visual da fase (Playwright MCP / relatório).
test('mapa sem violação de axe e com captura do viewport', async ({ page }, info) => {
  await entrarNoMapa(page);
  expect(await violacoes(page)).toEqual([]);
  await info.attach('mapa', { body: await page.screenshot(), contentType: 'image/png' });
});

test('tela de entrar sem violação de axe', async ({ page }, info) => {
  await page.goto(new URL('/entrar', base).toString());
  await page.waitForLoadState('networkidle');
  expect(await violacoes(page)).toEqual([]);
  await info.attach('entrar', { body: await page.screenshot(), contentType: 'image/png' });
});
