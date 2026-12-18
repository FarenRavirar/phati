const { test, expect } = require('@playwright/test');

const base = process.env.PHATI_URL_NAVEGADOR;
test.beforeAll(() => { expect(base, 'PHATI_URL_NAVEGADOR').toBeTruthy(); });

const urlFazenda = () => new URL('/empresa/1/fazenda/1', base).toString();
const urlOutraEmpresa = () => new URL('/empresa/999/fazenda/1', base).toString();
const urlInexistente = () => new URL('/empresa/999/fazenda/999999', base).toString();

test('URL direta sem sessão vai ao login', async ({ request }) => {
  const resposta = await request.get(urlFazenda(), { maxRedirects: 0 });
  expect(resposta.status()).toBe(302);
  expect(resposta.headers().location).toMatch(/^\/entrar\?/);
});

test('outra empresa autenticada recebe a mesma resposta que fazenda inexistente', async ({ page }) => {
  await page.goto(urlFazenda());
  await expect(page).toHaveURL(/\/entrar\?/);
  await page.locator('#cpf').fill('52998224725');
  await page.locator('#senha').fill('senha-correta');
  await page.locator('form button').click();
  await page.waitForURL(urlFazenda());

  const outraEmpresa = await page.request.get(urlOutraEmpresa());
  const inexistente = await page.request.get(urlInexistente());
  expect(outraEmpresa.status()).toBe(404);
  expect(inexistente.status()).toBe(404);
  expect(await outraEmpresa.body()).toEqual(await inexistente.body());
});
