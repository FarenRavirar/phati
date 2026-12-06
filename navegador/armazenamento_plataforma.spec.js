'use strict';
// Tela global de armazenamento (016 T7.1; R26; telas §10): só o Administrador da plataforma a vê, e é só leitura.
// Os números dependem do que os outros testes gravam; por isso aqui se confere a forma (MB, "de", ausência de formulário), não o valor.
const { test, expect } = require('@playwright/test');
const { dados, entrar, conferirTela, conferirRotaNegada, capturar, movimentoAcimaDoPiso, caberNoBotao } = require('./apoio.js');

const URL_GLOBAL = '/armazenamento-plataforma';
const linhaDa = (pagina, nome) => pagina.locator('tbody tr').filter({ has: pagina.getByRole('cell', { name: nome, exact: true }) });

test('Administrador da plataforma vê total da conta e uso e cota por empresa, só leitura (R26, A21)', async ({ page }) => {
  await entrar(page, dados.plataforma.cpf);
  await page.goto(URL_GLOBAL);
  await expect(page.getByRole('heading', { name: 'Armazenamento da plataforma', level: 1 })).toBeVisible();
  await expect(page.getByText('Total da conta').first()).toBeVisible();
  for (const nome of ['Empresa Inventada A', 'Empresa Inventada B']) {
    const linha = linhaDa(page, nome);
    await expect(linha).toContainText(/\d+ MB/);
    await expect(linha).toContainText(/\d+ de \d+/);
  }
  // Só leitura: nenhum formulário, campo de cota ou botão de ajuste na tela. O ajuste fica na tela de cada empresa.
  await expect(page.locator('main form')).toHaveCount(0);
  await expect(page.locator('input[name="cota_mb"]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Salvar cota' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Ver armazenamento da empresa' }).first()).toBeVisible();
  await conferirTela(page);
  await capturar(page, 'armazenamento-plataforma');
});

test('o link de uma empresa leva à tela de armazenamento dela, que a plataforma abre (R26)', async ({ page }) => {
  await entrar(page, dados.plataforma.cpf);
  await page.goto(URL_GLOBAL);
  await linhaDa(page, 'Empresa Inventada A').getByRole('link', { name: 'Ver armazenamento da empresa' }).click();
  await expect(page).toHaveURL(new RegExp(`/empresa/${dados.empresa_a}/armazenamento$`));
  await expect(page.getByRole('heading', { name: 'Armazenamento', level: 1 })).toBeVisible();
});

test('Administrador de empresa e curador recebem 404 na tela global, por URL direta (R26)', async ({ browser }) => {
  const quem = [dados.administradora_a, dados.administrador_b, dados.papeis.curador_empresa];
  for (const pessoa of quem) {
    // Contexto por pessoa: o login de outra conta não pode herdar a sessão anterior.
    const contexto = await browser.newContext({ baseURL: test.info().project.use.baseURL });
    try {
      const pagina = await contexto.newPage();
      await entrar(pagina, pessoa.cpf);
      await conferirRotaNegada(pagina, URL_GLOBAL);
    } finally {
      await contexto.close();
    }
  }
});

test('axe, sem rolagem horizontal e reducedMotion zera o movimento; 320 px tem alvo de 44 px (A16, A21)', async ({ page }, informacoes) => {
  await entrar(page, dados.plataforma.cpf);
  await page.goto(URL_GLOBAL);
  await conferirTela(page);
  expect((await movimentoAcimaDoPiso(page)).length, 'sem reduce, nenhum elemento tem transição/animação').toBeGreaterThan(0);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(await movimentoAcimaDoPiso(page), 'movimento acima do piso com reducedMotion: reduce').toEqual([]);
  await conferirTela(page);
  if (informacoes.project.name.startsWith('celular')) {
    const medida = await caberNoBotao(linhaDa(page, 'Empresa Inventada A').getByRole('link', { name: 'Ver armazenamento da empresa' }));
    expect(medida.altura, 'Ver armazenamento da empresa abaixo de 44 px em 320').toBeGreaterThanOrEqual(44);
  }
  await capturar(page, 'armazenamento-plataforma-movimento-reduzido');
});
