'use strict';
// Início (R9): convites com Aceitar e Recusar, fazendas e o estado vazio. A usuária é da turma do projeto.
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const { dados, turmaDe, entrar, semRolagemHorizontal, acessivel } = require('./apoio.js');

test('sem convite nem fazenda mostra "Sem pendências."', async ({ page }) => {
  await entrar(page, dados.sem_acesso.cpf);
  await expect(page.getByText('Sem pendências.')).toBeVisible();
  await semRolagemHorizontal(page);
  await acessivel(page);
});

test('convites e fazendas aparecem; aceitar libera a fazenda e recusar não', async ({ page }, informacoesDoTeste) => {
  await entrar(page, turmaDe(informacoesDoTeste).usuaria.cpf);
  await expect(page.getByRole('heading', { name: 'Convites' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Fazenda Inventada A1' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Fazenda Inventada B1' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Aceitar' })).toHaveCount(2);
  await semRolagemHorizontal(page);
  await acessivel(page);
  // O sino (R32) lista os mesmos convites, antes de qualquer aceite: este teste é o único que os lê no mesmo estado (serial no arquivo).
  await page.locator('[data-sino-abrir]').click();
  await expect(page.locator('[data-sino-conteudo]')).toContainText('Convites para você');
  await expect(page.locator('[data-sino-conteudo] a', { hasText: 'Responder no Início' })).toHaveCount(2);
  await page.keyboard.press('Escape');
  await expect(page.locator('[data-sino-painel]')).toBeHidden();
  // Captura do sino com convite (PHATI_CAPTURAS_DIR, quando definido): o painel aberto com os dois convites.
  if (process.env.PHATI_CAPTURAS_DIR) {
    await page.locator('[data-sino-abrir]').click();
    await expect(page.locator('[data-sino-painel]')).toBeVisible();
    await page.screenshot({ path: path.join(process.env.PHATI_CAPTURAS_DIR, `sino-convite-${test.info().project.name}.png`) });
    await page.keyboard.press('Escape');
  }

  const convites = page.locator('.ag-convite');
  const deB = convites.filter({ hasText: 'Empresa Inventada B' });
  const deA2 = convites.filter({ hasText: 'Empresa Inventada A' });
  await deB.getByRole('button', { name: 'Aceitar' }).click();
  // Com duas empresas, o Início mostra as fazendas da empresa escolhida no seletor (telas.md §2): a B entra por ele.
  await expect(page.getByText('Convite aceito. A Empresa Inventada B já aparece no seletor.')).toBeVisible();
  // Abaixo de 64 rem o seletor fica na gaveta, fechada: abre antes (o botão só existe nesse tamanho).
  const abrirMenu = page.getByRole('button', { name: 'Abrir menu' });
  if (await abrirMenu.isVisible()) await abrirMenu.click();
  await page.locator('[data-escopo-abrir]').click();
  await page.locator('#escopo-lista button', { hasText: 'Empresa Inventada B' }).click();
  await expect(page.getByRole('link', { name: 'Fazenda Inventada B1' })).toBeVisible();

  await deA2.getByRole('button', { name: 'Recusar' }).click();
  await expect(page.getByRole('heading', { name: 'Convites' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Fazenda Inventada A2' })).toHaveCount(0);
});

test('atalho do Início: ocultar leva à lista de ocultos e mostrar devolve (R27)', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  const lista = page.locator('.lista-atalhos').first();
  await expect(lista.getByRole('link', { name: /^Convidar pessoa/ }).first()).toBeVisible();
  await semRolagemHorizontal(page);
  await acessivel(page);

  await page.getByRole('button', { name: /^Ocultar Convidar pessoa/ }).first().click();
  await expect(page.getByRole('heading', { name: 'Atalhos ocultos' })).toBeVisible();
  await expect(page.getByRole('link', { name: /^Convidar pessoa/ })).toHaveCount(0);
  await semRolagemHorizontal(page);
  await acessivel(page);

  await page.getByRole('button', { name: /^Mostrar Convidar pessoa/ }).first().click();
  await expect(page.getByRole('heading', { name: 'Atalhos ocultos' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: /^Convidar pessoa/ }).first()).toBeVisible();
});

test('indicadores com o rótulo no topo do cartão e a linha da fazenda abre a fazenda (telas.md §2)', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  // Cada cartão: a distância do topo do cartão ao valor é a mesma nos quatro (sem centralizar o que tem menos conteúdo).
  const distancias = await page.locator('.ag-inicio-indicadores .ag-indicador').evaluateAll((cartoes) => cartoes.map((cartao) => {
    const topo = cartao.getBoundingClientRect().top;
    return Math.round(cartao.querySelector('.ag-indicador-valor').getBoundingClientRect().top - topo);
  }));
  expect(distancias).toHaveLength(4);
  expect(new Set(distancias).size).toBe(1);
  await semRolagemHorizontal(page);
  await acessivel(page);

  await page.locator('.ag-inicio-pilha table tbody tr').first().locator('td').nth(1).click();
  await expect(page).toHaveURL(/\/empresa\/\d+\/fazenda\/\d+\/$/);
});
