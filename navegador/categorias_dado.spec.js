'use strict';
// Categorias de dado da empresa (spec 016, decisão de 2026-12-08, R34 e A31; telas §12): o Administrador da empresa cria,
// renomeia e arquiva; Curador recebe 404 por URL direta. Nome da categoria de teste é único por execução: o banco
// sintético guarda o que os testes gravam.
const { test, expect } = require('@playwright/test');
const { randomUUID } = require('node:crypto');
const { dados, novoContexto, entrar, conferirTela, conferirRotaNegada, capturar } = require('./apoio.js');

const URL_CATEGORIAS = `/empresa/${dados.empresa_a}/categorias-de-dado`;

test('Administrador da empresa vê a Geral e cria uma categoria de dado (R34, A31)', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  await page.goto(URL_CATEGORIAS);
  await expect(page.getByRole('heading', { name: 'Categorias de dado', level: 2 }).first()).toBeVisible();
  await expect(page.locator('tbody').getByText('Geral', { exact: true })).toBeVisible();
  await conferirTela(page);
  // UUID, não Date.now(): os dois projetos rodam em paralelo e o mesmo milissegundo colidia (nome é único por empresa).
  const nome = `Solo de teste ${randomUUID()}`;
  await page.getByLabel('Nome da categoria').last().fill(nome);
  await page.getByRole('button', { name: 'Salvar categoria' }).click();
  await expect(page.getByText('Categoria de dado criada.')).toBeVisible();
  await expect(page.locator('tbody').getByText(nome, { exact: true })).toBeVisible();
  await capturar(page, 'categorias-dado');
});

test('Curador da empresa recebe 404 na tela de categorias de dado, por URL direta (R34, A31)', async ({ browser }) => {
  const contexto = await novoContexto(browser);
  try {
    const pagina = await contexto.newPage();
    await entrar(pagina, dados.papeis.curador_empresa.cpf);
    await conferirRotaNegada(pagina, URL_CATEGORIAS);
  } finally {
    await contexto.close();
  }
});

// Separador "·" entre "Renomear" e "Arquivar" (defeito 320×568): fica na mesma linha do botão "Arquivar", nunca pendurado no fim
// da linha. Mesma linha = a altura do "·" cai dentro da altura do botão. Vale nos dois tamanhos.
test('"·" entre Renomear e Arquivar fica na mesma linha do botão Arquivar (320 px)', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  await page.goto(URL_CATEGORIAS);
  const celula = page.locator('tbody .ag-celula-acoes').first();
  const separador = await celula.locator('span[aria-hidden="true"]').boundingBox();
  const arquivar = await celula.getByRole('button', { name: 'Arquivar', exact: true }).boundingBox();
  expect(separador, 'separador sem caixa').not.toBeNull();
  expect(arquivar, 'botão Arquivar sem caixa').not.toBeNull();
  expect(separador.y, 'separador acima do botão Arquivar').toBeGreaterThanOrEqual(arquivar.y);
  expect(separador.y + separador.height, 'separador pendurado: abaixo da linha do Arquivar').toBeLessThanOrEqual(arquivar.y + arquivar.height);
});
