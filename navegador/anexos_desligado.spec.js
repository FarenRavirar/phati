'use strict';
// Anexos desligados (016 R2; telas §0, §1 e §3): sem `CLOUDINARY_URL` e com o armazenamento sem `PHATI_ARMAZENAMENTO_TESTE`.
// Roda só na rodada "anexos desligados" de scripts/turbo/testes-navegador.sh (a pilha principal sobe com o armazenamento em memória).
// O envio de arquivo com 503 não está aqui (a prova não envia arquivo); o envio de link sem o provedor é o de anexos_drive.spec.js.
const { test, expect } = require('@playwright/test');
const { dados, entrar, conferirTela } = require('./apoio.js');

const AVISO = 'Anexos desligados: configure CLOUDINARY_URL no servidor';
const URL_FAZENDA = `/empresa/${dados.empresa_a}/fazenda/${dados.fazendas_a[0]}/`;

test.beforeEach(async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
});

// P12 (decisão do mantenedor, 2026-12-07): sem CLOUDINARY_URL o aviso sai, mas o link segue. A lista mostra os anexos
// existentes, o envio de link fica disponível e o arquivo não tem "Baixar" (R2).
test('a ficha da fazenda mostra o aviso, a lista sem download de arquivo e o envio de link', async ({ page }) => {
  await page.goto(URL_FAZENDA);
  await expect(page.getByText(AVISO, { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Enviar anexo' })).toBeVisible();
  await expect(page.getByRole('table', { name: 'Anexos' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Baixar' })).toHaveCount(0);
  await conferirTela(page);
});

// Achado 14: sem armazenamento não há upload (R2), então o seletor de arquivo não aparece; o campo de link segue (D142).
test('a tela de envio mostra o aviso e o campo de link, sem seletor de arquivo', async ({ page }) => {
  await page.goto(`${URL_FAZENDA}documentos`);
  await expect(page.getByText(AVISO, { exact: true })).toBeVisible();
  await expect(page.locator('input[name="link"]')).toBeVisible();
  await expect(page.locator('input[type="file"]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Enviar' })).toBeVisible();
  await conferirTela(page);
});
