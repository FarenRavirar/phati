'use strict';
// Anexos desligados (016 R2; telas §0, §1 e §3): sem `CLOUDINARY_URL` e com o armazenamento sem `PHATI_ARMAZENAMENTO_TESTE`.
// Roda só na rodada "anexos desligados" de scripts/turbo/testes-navegador.sh (a pilha principal sobe com o armazenamento em memória).
// O envio direto com 503 não está aqui: o formulário desligado não traz as categorias, e a recusa (400) vem antes do armazenamento.
const { test, expect } = require('@playwright/test');
const { dados, entrar, conferirTela } = require('./apoio.js');

const AVISO = 'Anexos desligados: configure CLOUDINARY_URL no servidor';
const URL_FAZENDA = `/empresa/${dados.empresa_a}/fazenda/${dados.fazendas_a[0]}/`;

test.beforeEach(async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
});

test('a ficha da fazenda mostra o aviso de anexos desligados, sem lista e sem ação de envio', async ({ page }) => {
  await page.goto(URL_FAZENDA);
  await expect(page.getByText(AVISO, { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Enviar anexo' })).toHaveCount(0);
  await expect(page.getByRole('table', { name: 'Anexos' })).toHaveCount(0);
  await expect(page.getByText('Nenhum anexo')).toHaveCount(0);
  await conferirTela(page);
});

test('a tela de envio mostra o aviso e não tem formulário de arquivo', async ({ page }) => {
  await page.goto(`${URL_FAZENDA}documentos`);
  await expect(page.getByText(AVISO, { exact: true })).toBeVisible();
  await expect(page.locator('input[name="arquivo"]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Enviar' })).toHaveCount(0);
  await conferirTela(page);
});
