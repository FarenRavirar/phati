'use strict';
// Redefinição de senha no stack Rust (spec 020 T6.1): a página `/redefinir-senha` é a casca do SvelteKit servida pelo
// axum; o segredo vem no fragmento e sai da barra antes do envio. Os mesmos textos do Django.
const { test, expect } = require('@playwright/test');
const { semRolagemHorizontal, acessivel } = require('./apoio.js');

test('sem segredo mostra o link inválido, sem formulário, e passa no axe', async ({ page }) => {
  await page.goto('/redefinir-senha');
  await expect(page.getByRole('alert')).toContainText('Este link não vale mais.');
  await expect(page.getByRole('button', { name: 'Salvar senha' })).toHaveCount(0);
  await semRolagemHorizontal(page);
  await acessivel(page);
});

test('com segredo mostra o formulário, tira o fragmento da barra e recusa senhas diferentes', async ({ page }) => {
  await page.goto('/redefinir-senha#segredo=valor-inventado');
  await expect(page.getByRole('button', { name: 'Salvar senha' })).toBeVisible();
  // O formulário aparece antes da hidratação; o fragmento sai da barra no onMount, então a espera é pelo estado da URL.
  await expect(page).toHaveURL(/\/redefinir-senha\/?$/);
  await acessivel(page);
  await page.getByLabel('Senha nova', { exact: true }).fill('Senha-Inventada-Um-2027');
  await page.getByLabel('Repita a senha', { exact: true }).fill('Senha-Inventada-Dois-2027');
  await page.getByRole('button', { name: 'Salvar senha' }).click();
  await expect(page.getByRole('alert')).toHaveText('As senhas não são iguais.');
});

test('segredo inventado é recusado pelo servidor e encerra a tela com o link inválido', async ({ page }) => {
  await page.goto('/redefinir-senha#segredo=00000000000000000000000000000000');
  await expect(page.getByRole('button', { name: 'Salvar senha' })).toBeEnabled();
  await page.getByLabel('Senha nova', { exact: true }).fill('Senha-Inventada-Um-2027');
  await page.getByLabel('Repita a senha', { exact: true }).fill('Senha-Inventada-Um-2027');
  await page.getByRole('button', { name: 'Salvar senha' }).click();
  await expect(page.getByRole('alert')).toHaveText('Este link não vale mais. Peça um novo link de redefinição.');
  await expect(page.getByRole('button', { name: 'Salvar senha' })).toHaveCount(0);
});
