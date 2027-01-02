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
  await expect(page.getByRole('alert')).toHaveText('Este link não vale mais. Use "Esqueci minha senha" para receber um novo.');
  await expect(page.getByRole('button', { name: 'Salvar senha' })).toHaveCount(0);
});

// Achado 30 da PR 211: estado de sucesso (204) mostra a senha alterada e o link de entrar, sem formulário.
test('senha aceita (204) mostra a confirmação e o link Entrar, sem formulário', async ({ page }) => {
  await page.route('**/redefinir-senha/confirmar', (route) => route.fulfill({ status: 204, body: '' }));
  await page.goto('/redefinir-senha#segredo=valor-inventado');
  await expect(page.getByRole('button', { name: 'Salvar senha' })).toBeEnabled();
  await page.getByLabel('Senha nova', { exact: true }).fill('Senha-Inventada-Um-2027');
  await page.getByLabel('Repita a senha', { exact: true }).fill('Senha-Inventada-Um-2027');
  await page.getByRole('button', { name: 'Salvar senha' }).click();
  await expect(page.getByRole('status')).toHaveText('Senha salva. Entre com seu CPF e a senha nova.');
  await expect(page.getByRole('button', { name: 'Salvar senha' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Entrar' })).toHaveAttribute('href', '/entrar');
});

// Achado 18 da PR 211: 403 de CSRF não encerra a tela como link inválido; o token recusado sai de uso e "Tentar de novo" volta.
test('CSRF recusado (403) não encerra a tela: Tentar de novo pega outro token e o formulário volta', async ({ page }) => {
  let recusas = 0;
  await page.route('**/redefinir-senha/confirmar', (route) => {
    recusas += 1;
    return route.fulfill({ status: 403, body: '' });
  });
  await page.goto('/redefinir-senha#segredo=valor-inventado');
  await expect(page.getByRole('button', { name: 'Salvar senha' })).toBeEnabled();
  await page.getByLabel('Senha nova', { exact: true }).fill('Senha-Inventada-Um-2027');
  await page.getByLabel('Repita a senha', { exact: true }).fill('Senha-Inventada-Um-2027');
  await page.getByRole('button', { name: 'Salvar senha' }).click();
  await expect(page.getByRole('alert')).toHaveText('Sua sessão de envio expirou. Tente de novo.');
  await expect(page.getByRole('button', { name: 'Salvar senha' })).toBeDisabled();
  await page.getByRole('button', { name: 'Tentar de novo' }).click();
  await expect(page.getByRole('button', { name: 'Salvar senha' })).toBeEnabled();
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(recusas).toBe(1);
});
