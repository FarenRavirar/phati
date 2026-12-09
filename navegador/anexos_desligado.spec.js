'use strict';
// Anexos desligados (016 R2; telas §0, §1 e §3): sem `CLOUDINARY_URL` e com o armazenamento sem `PHATI_ARMAZENAMENTO_TESTE`.
// Roda só na rodada "anexos desligados" de scripts/turbo/testes-navegador.sh (a pilha principal sobe com o armazenamento em memória).
// Esta prova não envia arquivo (o 503 do arquivo está nos testes de servidor, test_documentos_paginas.py). O envio de link sem
// o provedor fica aqui (P12): a linha criada e o 302 da rota local, sem seguir o destino.
const { test, expect } = require('@playwright/test');
const { dados, entrar, conferirTela, criarFazenda, nomeUnico } = require('./apoio.js');

const AVISO = 'Anexos desligados: configure CLOUDINARY_URL no servidor';
const URL_FAZENDA = `/empresa/${dados.empresa_a}/fazenda/${dados.fazendas_a[0]}/`;
const urlEnvio = (fazendaId) => `/empresa/${dados.empresa_a}/fazenda/${fazendaId}/documentos`;
const URL_EMPRESA = `/empresa/${dados.empresa_a}/`;
const LINK = 'https://drive.google.com/file/d/ID_SINTETICO/view';

test.beforeEach(async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
});

// P12 (decisão do mantenedor, 2026-12-07): sem CLOUDINARY_URL o aviso sai, mas o link segue. A lista mostra os anexos
// existentes, o envio de link fica disponível e o arquivo não tem "Baixar" (R2).
test('a ficha da fazenda mostra o aviso, a lista sem download de arquivo e o envio de link', async ({ page }) => {
  await page.goto(URL_FAZENDA);
  await expect(page.getByText(AVISO, { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Enviar anexo' })).toBeVisible();
  // Achado 8: âncora não tem estado "desabilitado", então `toBeEnabled` não prova nada. A prova é o destino do link.
  const enviar = page.getByRole('link', { name: 'Enviar anexo', exact: true });
  await expect(enviar).toHaveAttribute('href', new RegExp(`^${urlEnvio(dados.fazendas_a[0])}/?$`));
  await expect(page.getByRole('table', { name: 'Anexos' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Baixar' })).toHaveCount(0);
  await conferirTela(page);
  await enviar.click();
  await expect(page).toHaveURL(new RegExp(`${urlEnvio(dados.fazendas_a[0])}/?$`));
  await expect(page.getByRole('heading', { name: 'Enviar anexo', level: 1 })).toBeVisible();
  await conferirTela(page);
});

// Achado 14: sem armazenamento não há upload (R2), então o seletor de arquivo não aparece; o campo de link segue (D142).
test('a tela de envio mostra o aviso e o campo de link, e o link sintético vira linha com 302 local', async ({ page }, informacoes) => {
  const fazenda = await criarFazenda(page, URL_EMPRESA, nomeUnico('Fazenda Desligada', informacoes));
  const nome = nomeUnico('Laudo Desligado', informacoes);
  await page.goto(urlEnvio(fazenda));
  await expect(page.getByText(AVISO, { exact: true })).toBeVisible();
  await expect(page.locator('input[name="link"]')).toBeVisible();
  await expect(page.locator('input[type="file"]')).toHaveCount(0);
  const enviar = page.getByRole('button', { name: 'Enviar', exact: true });
  await expect(enviar).toBeEnabled();
  await page.locator('#link').fill(LINK);
  await page.locator('#nome_exibicao').fill(nome);
  await page.getByLabel('Categoria do documento').selectOption({ label: 'Categoria sintética' });
  await page.getByLabel('Categoria do dado').selectOption({ label: 'Dado sintético' });
  await enviar.click();
  await expect(page.getByText('Anexo enviado.')).toBeVisible();
  const linha = page.getByRole('table', { name: 'Anexos', exact: true }).locator('tbody tr').filter({ hasText: nome });
  // O selo existe duas vezes na linha (coluna larga e resumo estreito); só uma está visível em cada tamanho.
  await expect(linha.getByText('Google Drive', { exact: true }).filter({ visible: true })).toBeVisible();
  const destino = await linha.getByRole('link', { name: 'Abrir no Drive', exact: true }).getAttribute('href');
  expect(destino).toMatch(/^\/anexos\/[0-9a-f-]{36}\/baixar$/);
  // Sem seguir o redirecionamento: o 302 aponta para o link gravado, e o navegador de teste não sai para a internet.
  const resposta = await page.request.get(destino, { maxRedirects: 0 });
  expect(resposta.status()).toBe(302);
  expect(resposta.headers().location).toBe(LINK);
  await conferirTela(page);
});
