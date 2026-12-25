const { test, expect } = require('@playwright/test');

// Testes negativos de acesso das rotas novas da Fase 6 (spec 020, T6.4): URL direta sem sessão, outra empresa com sessão,
// fazenda inexistente, e o menu que só mostra o que a permissão efetiva dá. Dado sintético do seed: a pessoa 1 (CPF 52998224725)
// tem concessão nas fazendas 1 e 2 da empresa 1; a empresa 2 (fazenda 3) não tem concessão dela.
const base = process.env.PHATI_URL_NAVEGADOR;
const CPF = '52998224725';
const SENHA = process.env.PHATI_SENHA_SINTETICA;
const INICIO = '/empresa/1/fazenda/1';

test.beforeAll(() => {
  expect(base, 'PHATI_URL_NAVEGADOR').toBeTruthy();
  expect(SENHA, 'PHATI_SENHA_SINTETICA').toBeTruthy();
});

const url = (caminho) => new URL(caminho, base).toString();
const urlFazenda = () => url('/empresa/1/fazenda/1');
const urlOutraEmpresa = () => url('/empresa/999/fazenda/1');
const urlInexistente = () => url('/empresa/999/fazenda/999999');

// Rotas de dado da fazenda (JSON, mapa e tile) que exigem sessão e acesso: só a forma do caminho muda.
const ROTAS_DE_DADO = [
  '/catalogo',
  '/arvore',
  '/camadas.geojson',
  '/busca?alvo=feicao&texto=sintetica',
  '/coordenada?crs=EPSG:4326&lon=-47&lat=-15',
  '/raster/1/tile/0/0/0',
];

async function entrar(page) {
  await page.goto(urlFazenda());
  await expect(page).toHaveURL(/\/entrar\?/);
  await expect(page.locator('form button')).toBeEnabled();
  await page.locator('#cpf').fill(CPF);
  await page.locator('#senha').fill(SENHA);
  await page.locator('form button').click();
  await page.waitForURL((u) => u.pathname === INICIO && !u.search && !u.hash);
}

test('URL direta sem sessão vai ao login', async ({ request }) => {
  const resposta = await request.get(urlFazenda(), { maxRedirects: 0 });
  expect(resposta.status()).toBe(302);
  expect(resposta.headers().location).toMatch(/^\/entrar\?/);
});

test('outra empresa autenticada recebe a mesma resposta que fazenda inexistente', async ({ page }) => {
  await page.goto(urlFazenda());
  await expect(page).toHaveURL(/\/entrar\?/);
  await page.locator('#cpf').fill(CPF);
  await page.locator('#senha').fill(SENHA);
  await page.locator('form button').click();
  await page.waitForURL(urlFazenda());

  const outraEmpresa = await page.request.get(urlOutraEmpresa());
  const inexistente = await page.request.get(urlInexistente());
  expect(outraEmpresa.status()).toBe(404);
  expect(inexistente.status()).toBe(404);
  expect(await outraEmpresa.body()).toEqual(await inexistente.body());
});

// T6.4: a tela e a API de cada rota nova ficam fechadas sem sessão (nada de dado no corpo, nem 200).
test.describe('rotas de dado sem sessão', () => {
  for (const rota of ['/escopo', ...ROTAS_DE_DADO.map((caminho) => INICIO + caminho)]) {
    test(`sem sessão, ${rota} não entrega dado`, async ({ request }) => {
      const resposta = await request.get(url(rota), { maxRedirects: 0 });
      expect(resposta.status(), rota).not.toBe(200);
      const corpo = await resposta.text();
      expect(corpo, rota).not.toContain('Fazenda Sintetica');
      expect(corpo, rota).not.toContain('Empresa Sintetica');
    });
  }
});

// Com sessão, outra empresa e fazenda inexistente saem com o mesmo corpo em toda rota de dado (sem vazar que existe).
test.describe('rotas de dado com sessão de outra empresa', () => {
  test('cada rota de dado responde igual para outra empresa e para fazenda inexistente', async ({ page }) => {
    await entrar(page);
    for (const sufixo of ROTAS_DE_DADO) {
      const outra = await page.request.get(url(`/empresa/2/fazenda/3${sufixo}`), { maxRedirects: 0 });
      const inexistente = await page.request.get(url(`/empresa/999/fazenda/999999${sufixo}`), { maxRedirects: 0 });
      expect(outra.status(), sufixo).toBe(inexistente.status());
      expect(await outra.text(), sufixo).toBe(await inexistente.text());
      expect(outra.status(), sufixo).not.toBe(200);
    }
  });

  test('busca de imóvel da empresa alheia responde igual à empresa inexistente', async ({ page }) => {
    await entrar(page);
    const outra = await page.request.get(url('/empresa/2/busca?alvo=imovel&texto=sintetica'), { maxRedirects: 0 });
    const inexistente = await page.request.get(url('/empresa/999/busca?alvo=imovel&texto=sintetica'), { maxRedirects: 0 });
    expect(outra.status()).toBe(inexistente.status());
    expect(await outra.text()).toBe(await inexistente.text());
  });
});

// T7.4: fazenda 3 pertence à empresa 2; pedida pelo caminho da empresa 1 (sem concessão nem vínculo) responde como fazenda inexistente.
test('fazenda de outra empresa pedida pelo caminho da empresa 1 responde igual à inexistente, sem dado', async ({ page }) => {
  await entrar(page);
  const cruzada = await page.request.get(url('/empresa/1/fazenda/3'), { maxRedirects: 0 });
  const inexistente = await page.request.get(url('/empresa/1/fazenda/999999'), { maxRedirects: 0 });
  expect(cruzada.status()).toBe(404);
  expect(cruzada.status()).toBe(inexistente.status());
  const corpo = await cruzada.text();
  expect(corpo).toBe(await inexistente.text());
  expect(corpo).not.toContain('Fazenda Sintetica');
  expect(corpo).not.toContain('Empresa Sintetica Dois');
});

// T6.4: o menu só mostra o que a permissão efetiva dá. A empresa 2 não tem concessão desta pessoa e não aparece.
test('menu mostra só a empresa e as fazendas com permissão, e o /escopo não traz a empresa alheia', async ({ page }) => {
  await entrar(page);
  const escopo = await page.request.get(url('/escopo'));
  expect(escopo.status()).toBe(200);
  const corpo = await escopo.text();
  expect(corpo).toContain('Empresa Sintetica');
  expect(corpo).not.toContain('Empresa Sintetica Dois');
  const gaveta = page.locator('aside[aria-label="Navegação"]');
  // Cada projeto roda no próprio viewport (1280×720 e 320×568); abaixo de 1024 px a gaveta abre pelo botão Menu.
  if ((page.viewportSize()?.width ?? 1280) <= 1024) {
    const botaoMenu = page.getByRole('button', { name: 'Menu', exact: true });
    await expect(botaoMenu).toBeVisible();
    if ((await botaoMenu.getAttribute('aria-expanded')) === 'false') await botaoMenu.click();
  }
  await expect(gaveta.getByRole('heading', { name: 'Empresa Sintetica' })).toBeVisible();
  await expect(gaveta.getByRole('heading', { name: 'Empresa Sintetica Dois' })).toHaveCount(0);
  await expect(gaveta.getByRole('link', { name: 'Fazenda Sintetica Um' })).toHaveAttribute('href', '/empresa/1/fazenda/1');
  await expect(gaveta.getByRole('link', { name: 'Fazenda Sintetica Dois' })).toHaveAttribute('href', '/empresa/1/fazenda/2');
});

// Rotas públicas novas (Esqueci a senha e Redefinir senha): respondem sem sessão, sem revelar se o CPF existe.
test('esqueci a senha e redefinir senha são públicas e não dizem se o CPF existe', async ({ page }) => {
  const esqueci = await page.request.get(url('/esqueci-senha'), { maxRedirects: 0 });
  expect(esqueci.status()).toBe(200);
  const redefinir = await page.request.get(url('/redefinir-senha?token=inexistente'), { maxRedirects: 0 });
  expect(redefinir.status()).not.toBe(500);
  expect(await redefinir.text()).not.toContain('Fazenda Sintetica');
});
