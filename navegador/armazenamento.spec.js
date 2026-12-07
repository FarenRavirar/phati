'use strict';
// Tela de armazenamento da empresa (016 T7.1; R24, R25, A20 a A23; telas §9). O seed traz A1 sem cota ("Sem limite"),
// A2 com cota acima do uso e A3 com cota abaixo do uso. Os testes que mudam cota criam uma fazenda própria, para o seed
// seguir como está para as outras specs e para o outro tamanho de tela. O envio e o download usam o adaptador em memória.
const { test, expect } = require('@playwright/test');
const { dados, entrar, conferirTela, conferirRotaNegada, criarFazenda, capturar, movimentoAcimaDoPiso, caberNoBotao, nomeUnico } = require('./apoio.js');

const URL_EMPRESA = `/empresa/${dados.empresa_a}/`;
const URL_ARMAZENAMENTO = `/empresa/${dados.empresa_a}/armazenamento`;
const URL_DOCUMENTOS_A3 = `/empresa/${dados.empresa_a}/fazenda/${dados.fazendas_a[2]}/documentos`;
const MENSAGEM_DE_COTA = 'Informe um inteiro positivo em MB, ou deixe vazio para sem limite.';
const MENSAGEM_DE_BLOQUEIO = 'Cota de armazenamento da fazenda excedida';
// PDF sintético: o adaptador em memória o reconhece pelo cabeçalho `%PDF-`. Nenhum conteúdo real.
const PDF = { name: 'anexo-sintetico.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n% sintetico\n') };

const linhaDa = (pagina, nome) => pagina.locator('tbody tr').filter({ has: pagina.getByRole('cell', { name: nome, exact: true }) });

// Fazenda criada só para este teste: nasce sem cota, e o que ela muda não aparece nas fazendas do seed.
async function fazendaDoTeste(pagina, informacoes) {
  const nome = nomeUnico('Fazenda Armazenamento', informacoes);
  await criarFazenda(pagina, URL_EMPRESA, nome);
  return nome;
}

test('lista o uso medido por fazenda; A1 sem cota mostra "Sem limite", A2 dentro da cota e A3 abaixo (A20)', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  await page.goto(URL_ARMAZENAMENTO);
  await expect(page.getByRole('heading', { name: 'Armazenamento', level: 1 })).toBeVisible();
  const a1 = linhaDa(page, 'Fazenda Inventada A1');
  await expect(a1.getByText('Sem limite', { exact: true })).toBeVisible();
  await expect(a1).toContainText(/\d+ bytes/);
  await expect(a1).toContainText('Sem cota definida: uso atual');
  await expect(linhaDa(page, 'Fazenda Inventada A2')).toContainText('Dentro da cota');
  await expect(linhaDa(page, 'Fazenda Inventada A3')).toContainText('abaixo do uso atual');
  await conferirTela(page);
  await capturar(page, 'armazenamento-lista');
});

test('define, altera e limpa a cota; campo vazio grava sem limite (A23)', async ({ page }, informacoes) => {
  await entrar(page, dados.administradora_a.cpf);
  const nome = await fazendaDoTeste(page, informacoes);
  await page.goto(URL_ARMAZENAMENTO);
  await expect(linhaDa(page, nome).getByText('Sem limite', { exact: true })).toBeVisible();

  await linhaDa(page, nome).getByLabel('Cota (MB)').fill('5');
  await linhaDa(page, nome).getByRole('button', { name: 'Salvar cota' }).click();
  await expect(page.getByText('Cota de armazenamento atualizada.')).toBeVisible();
  await expect(linhaDa(page, nome)).toContainText('5 MB');

  await linhaDa(page, nome).getByLabel('Cota (MB)').fill('7');
  await linhaDa(page, nome).getByRole('button', { name: 'Salvar cota' }).click();
  await expect(linhaDa(page, nome)).toContainText('7 MB');

  await linhaDa(page, nome).getByLabel('Cota (MB)').fill('');
  await linhaDa(page, nome).getByRole('button', { name: 'Salvar cota' }).click();
  await expect(linhaDa(page, nome).getByText('Sem limite', { exact: true })).toBeVisible();
  await conferirTela(page);
  await capturar(page, 'armazenamento-cota-definida');
});

test('recusa zero, negativo, fracionário e texto com erro na linha, preserva o valor digitado e não grava (A23)', async ({ page }, informacoes) => {
  await entrar(page, dados.administradora_a.cpf);
  const nome = await fazendaDoTeste(page, informacoes);
  await page.goto(URL_ARMAZENAMENTO);
  // Caminho infeliz: zero, negativo, fracionário e texto. O campo é de texto (teclado numérico), então o valor digitado chega ao servidor
  // e volta no 400 sem o navegador apagá-lo (regressão de `type=number`, 016 T7.1).
  for (const valor of ['0', '-3', '1.5', 'dez']) {
    await linhaDa(page, nome).getByLabel('Cota (MB)').fill(valor);
    await linhaDa(page, nome).getByRole('button', { name: 'Salvar cota' }).click();
    await expect(linhaDa(page, nome).getByText(MENSAGEM_DE_COTA)).toBeVisible();
    await expect(linhaDa(page, nome).getByLabel('Cota (MB)')).toHaveValue(valor);
    await expect(linhaDa(page, nome).getByText('Sem limite', { exact: true })).toBeVisible();
  }
  await conferirTela(page);
  await capturar(page, 'armazenamento-cota-recusada');
});

// Notação científica (`1e`) não passa pelo campo de cota: o campo é texto, então a recusa e o valor digitado voltam pelo 400.
test('cota "1e" é recusada, o texto digitado fica e nada é gravado (A23)', async ({ page }, informacoes) => {
  await entrar(page, dados.administradora_a.cpf);
  const nome = await fazendaDoTeste(page, informacoes);
  await page.goto(URL_ARMAZENAMENTO);
  await linhaDa(page, nome).getByLabel('Cota (MB)').fill('1e');
  await linhaDa(page, nome).getByRole('button', { name: 'Salvar cota' }).click();
  await expect(linhaDa(page, nome).getByText(MENSAGEM_DE_COTA)).toBeVisible();
  await expect(linhaDa(page, nome).getByLabel('Cota (MB)')).toHaveValue('1e');
  await expect(linhaDa(page, nome).getByText('Sem limite', { exact: true })).toBeVisible();
});

// R24: acima do que cabe no campo (BigInteger em bytes) é recusado com a mensagem da tela; no teto exato, aceita.
// Mutação do teto em documentos_paginas.py (`mb > _COTA_MB_MAXIMA`): o valor acima passa e este cenário cai.
test('valor acima do limite do campo é recusado com a mensagem, nada é gravado; o limite exato entra (R24)', async ({ page }, informacoes) => {
  await entrar(page, dados.administradora_a.cpf);
  const nome = await fazendaDoTeste(page, informacoes);
  await page.goto(URL_ARMAZENAMENTO);
  await linhaDa(page, nome).getByLabel('Cota (MB)').fill('2');
  await linhaDa(page, nome).getByRole('button', { name: 'Salvar cota' }).click();
  await expect(linhaDa(page, nome)).toContainText('Dentro da cota');
  await linhaDa(page, nome).getByLabel('Cota (MB)').fill('9223372036855');
  await linhaDa(page, nome).getByRole('button', { name: 'Salvar cota' }).click();
  await expect(linhaDa(page, nome).getByText(MENSAGEM_DE_COTA)).toBeVisible();
  await expect(linhaDa(page, nome).getByLabel('Cota (MB)')).toHaveValue('9223372036855');
  await page.goto(URL_ARMAZENAMENTO);
  await expect(linhaDa(page, nome)).toContainText('Dentro da cota'); // a cota de 2 MB segue: nada foi gravado
  await linhaDa(page, nome).getByLabel('Cota (MB)').fill('9223372036854');
  await linhaDa(page, nome).getByRole('button', { name: 'Salvar cota' }).click();
  await expect(page.getByText('Cota de armazenamento atualizada.')).toBeVisible();
  await expect(linhaDa(page, nome).getByText(MENSAGEM_DE_COTA)).toHaveCount(0);
  await conferirTela(page);
});

// Cota de 1 byte (seed da A3) e uso de KiB: o aviso lê MB exato. Antes da correção saía "Cota (0 MB) ... (0 MB)", que lia zero.
test('cota de 1 byte no aviso lê MB exato, não "0 MB" (A22, R25)', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  await page.goto(URL_ARMAZENAMENTO);
  const a3 = linhaDa(page, 'Fazenda Inventada A3');
  await expect(a3).toContainText('Cota (0,000001 MB) abaixo do uso atual (0,');
  await expect(a3).not.toContainText('Cota (0 MB)');
  await expect(a3.locator('td').nth(1)).toContainText(/^0,\d+ MB/);
});

test('A3 com cota abaixo do uso mostra aviso e nada é apagado; envio novo bloqueado e download continua (A22, A23)', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  await page.goto(URL_ARMAZENAMENTO);
  const a3 = linhaDa(page, 'Fazenda Inventada A3');
  await expect(a3).toContainText('abaixo do uso atual');
  await expect(a3).toContainText('Nada foi apagado');
  const usoAntes = await a3.locator('td').nth(1).textContent();
  expect(usoAntes, 'uso da A3 sem bytes medidos').toMatch(/[1-9]\d* bytes/);

  await page.goto(URL_DOCUMENTOS_A3);
  await page.getByLabel('Categoria do documento').selectOption({ label: 'Categoria sintética' });
  await page.getByLabel('Categoria do dado').selectOption({ label: 'Dado sintético' });
  await page.locator('#arquivo').setInputFiles(PDF);
  await page.locator('#enviar-anexo').click();
  await expect(page.getByText(MENSAGEM_DE_BLOQUEIO)).toBeVisible();

  // Nada apagado nem gravado: o uso da A3 fica igual depois da recusa.
  await page.goto(URL_ARMAZENAMENTO);
  expect(await linhaDa(page, 'Fazenda Inventada A3').locator('td').nth(1).textContent()).toBe(usoAntes);

  // Download continua permitido com envio bloqueado: 302 para a URL do adaptador em memória (sem seguir o redirecionamento).
  expect(dados.documentos.vigente_a3, 'documento vigente da A3 ausente no seed').toBeTruthy();
  const resposta = await page.request.get(`/anexos/${dados.documentos.vigente_a3}/baixar`, { maxRedirects: 0 });
  expect(resposta.status()).toBe(302);
  expect(resposta.headers().location).toMatch(/^https:\/\/falso\.invalido\//);
  await conferirTela(page);
  await capturar(page, 'armazenamento-cota-abaixo');
});

test('URL direta negada (404) para quem não ajusta a cota, inclusive a outra empresa (A23)', async ({ browser }) => {
  const quem = [
    dados.papeis.administrador_fazenda,
    dados.papeis.tecnico_com_baixar,
    dados.papeis.tecnico_sem_baixar,
    dados.papeis.curador_fazenda,
    dados.papeis.curador_empresa,
    dados.administrador_b,
    dados.sem_acesso,
  ];
  for (const pessoa of quem) {
    // Contexto por pessoa: o login de outra conta não pode herdar a sessão anterior.
    const contexto = await browser.newContext({ baseURL: test.info().project.use.baseURL });
    try {
      const pagina = await contexto.newPage();
      await entrar(pagina, pessoa.cpf);
      await conferirRotaNegada(pagina, URL_ARMAZENAMENTO);
      await conferirRotaNegada(pagina, `/empresa/${dados.empresa_a}/armazenamento/fazenda/${dados.fazendas_a[0]}`);
    } finally {
      await contexto.close();
    }
  }
});

test('axe, sem rolagem horizontal e reducedMotion zera o movimento; 320 px tem alvo de 44 px (A16, A20)', async ({ page }, informacoes) => {
  await entrar(page, dados.administradora_a.cpf);
  await page.goto(URL_ARMAZENAMENTO);
  await conferirTela(page);
  // Controle positivo: sem reduce há movimento; com reduce, nenhum elemento passa do piso.
  expect((await movimentoAcimaDoPiso(page)).length, 'sem reduce, nenhum elemento tem transição/animação').toBeGreaterThan(0);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(await movimentoAcimaDoPiso(page), 'movimento acima do piso com reducedMotion: reduce').toEqual([]);
  await conferirTela(page);
  if (informacoes.project.name.startsWith('celular')) {
    const medida = await caberNoBotao(page.getByRole('button', { name: 'Salvar cota' }).first());
    expect(medida.altura, 'Salvar cota abaixo de 44 px em 320').toBeGreaterThanOrEqual(44);
  }
  await capturar(page, 'armazenamento-movimento-reduzido');
});
