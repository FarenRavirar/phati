'use strict';
// Histórico do estudo (spec 015, R11, R23, A19, A38; T6.1): lista de revisões com situação, período, quem preparou,
// quem decidiu e justificativa, nos dois tamanhos; o estado vazio; a revisão arquivada com o motivo da recusa; e o
// estudo arquivado com o aviso de só leitura. Empresa própria do arquivo, como em `estudos.spec.js`; só dado sintético.
const fs = require('node:fs');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const { dados, entrar, semRolagemHorizontal, acessivel, cpfSintetico } = require('./apoio.js');

let EMPRESA;
let ADMIN;
let TIPO;
let FAZENDA;

const PISO_DE_MOVIMENTO_MS = 0.01;

const urlEmpresa = () => `/empresa/${EMPRESA}/`;
const urlFazenda = (fazendaId, aba = 'estudos') => `${urlEmpresa()}fazenda/${fazendaId}/?aba=${aba}`;
const urlEstudo = (fazendaId, estudoId) => `${urlEmpresa()}fazenda/${fazendaId}/estudo/${estudoId}`;
const urlHistorico = (fazendaId, estudoId) => `${urlEstudo(fazendaId, estudoId)}/historico`;
const urlRevisao = (fazendaId, estudoId, numero) => `${urlEstudo(fazendaId, estudoId)}/revisoes/${numero}`;

function nomeUnico(prefixo, informacoes) {
  return `${prefixo} ${informacoes.project.name} ${Date.now()}`;
}

const POLIGONO = Buffer.from(JSON.stringify({
  type: 'FeatureCollection',
  features: [{
    type: 'Feature',
    properties: { valor: 1 },
    geometry: { type: 'Polygon', coordinates: [dados.camadas.fora] },
  }],
}));

async function capturar(pagina, nome) {
  const diretorio = process.env.PHATI_CAPTURAS_DIR || test.info().outputPath('capturas');
  fs.mkdirSync(diretorio, { recursive: true });
  await pagina.screenshot({ path: path.join(diretorio, `${nome}-${test.info().project.name}.png`), fullPage: true });
}

async function conferirTela(pagina) {
  await semRolagemHorizontal(pagina);
  await acessivel(pagina);
}

async function movimentoAcimaDoPiso(pagina) {
  return pagina.evaluate((piso) => {
    const emMilissegundos = (duracao) => {
      const numero = Number.parseFloat(duracao);
      return Number.isFinite(numero) ? numero * (duracao.trim().endsWith('ms') ? 1 : 1000) : 0;
    };
    const achados = [];
    for (const elemento of document.querySelectorAll('*')) {
      const estilo = getComputedStyle(elemento);
      const duracoes = [...estilo.transitionDuration.split(','), ...estilo.animationDuration.split(',')].map(emMilissegundos);
      if (duracoes.some((duracao) => duracao > piso)) achados.push(elemento.tagName.toLowerCase());
    }
    return achados;
  }, PISO_DE_MOVIMENTO_MS);
}

async function criarTipo(pagina, nome) {
  await pagina.goto(`${urlEmpresa()}tipos-de-estudo/`);
  await pagina.getByRole('link', { name: 'Criar tipo de estudo' }).click();
  await expect(pagina.getByRole('heading', { name: 'Novo tipo de estudo', level: 1 })).toBeVisible();
  await pagina.getByLabel('Nome do tipo').fill(nome);
  await pagina.getByLabel('Descrição').fill('Tipo sintético do histórico');
  await pagina.getByRole('button', { name: 'Criar tipo' }).click();
  await expect(pagina.getByRole('heading', { name: nome, level: 1, exact: true })).toBeVisible();
}

async function criarCamada(pagina) {
  await pagina.getByRole('link', { name: 'Nova camada esperada' }).click();
  await expect(pagina.getByRole('heading', { name: 'Nova camada esperada', level: 1 })).toBeVisible();
  await pagina.getByLabel('Sigla', { exact: true }).fill('HIS');
  await pagina.getByLabel('Nome', { exact: true }).fill('Camada do histórico');
  await pagina.getByLabel('Polígono', { exact: true }).check();
  await pagina.getByLabel('Obrigatoriedade').selectOption({ label: 'Opcional' });
  await pagina.getByLabel('Ordem de cadastro').fill('1');
  await pagina.getByLabel('Ordem de desenho').fill('1');
  await pagina.getByRole('button', { name: 'Criar camada' }).click();
  await expect(pagina.getByRole('row', { name: /HIS/ })).toBeVisible();
}

async function criarFazenda(pagina, nome) {
  await pagina.goto(urlEmpresa());
  await pagina.locator('summary[aria-label="Mais ações"]').click();
  await pagina.locator('.ag-mais-acoes-lista').getByRole('link', { name: 'Cadastrar fazenda' }).click();
  await pagina.getByLabel('Nome da fazenda').fill(nome);
  await pagina.getByRole('button', { name: 'Cadastrar fazenda' }).click();
  await expect(pagina.getByRole('heading', { name: nome, level: 1, exact: true })).toBeVisible();
  return pagina.url().match(/fazenda\/(\d+)\//)[1];
}

async function criarEstudo(pagina, fazendaId, nome) {
  await pagina.goto(urlFazenda(fazendaId));
  await pagina.getByRole('link', { name: 'Novo estudo' }).click();
  await expect(pagina.getByRole('heading', { name: 'Novo estudo', level: 1 })).toBeVisible();
  await pagina.getByLabel('Nome do estudo').fill(nome);
  await pagina.getByLabel('Tipo de estudo').selectOption({ label: TIPO });
  await pagina.getByRole('button', { name: 'Criar estudo' }).click();
  await expect(pagina.getByRole('heading', { name: nome, level: 1, exact: true })).toBeVisible();
  return pagina.url().match(/estudo\/(\d+)(?:\?|$)/)[1];
}

test.beforeAll(async ({ browser }, testInfo) => {
  const baseURL = process.env.PHATI_URL_NAVEGADOR || 'http://127.0.0.1:8080';
  const contexto = await browser.newContext({ baseURL });
  const pagina = await contexto.newPage();
  const projeto = testInfo.project.name;
  const cpf = cpfSintetico(100000000 + Math.floor(Math.random() * 800000000));
  const senha = `T62-${require('node:crypto').randomBytes(12).toString('hex')}`;
  await entrar(pagina, dados.plataforma.cpf);
  await pagina.goto('/empresas/nova');
  await pagina.getByLabel('Nome da empresa').fill(`Empresa Historico ${projeto} ${Date.now()}`);
  await pagina.getByLabel('Nome do primeiro Administrador').fill('Administrador Historico');
  await pagina.getByLabel('E-mail do Administrador').fill(`historico-${projeto}-${Date.now()}@exemplo.test`);
  await pagina.getByLabel('CPF do Administrador').fill(cpf);
  await pagina.getByRole('button', { name: 'Criar empresa' }).click();
  const temporaria = (await pagina.locator('strong.ag-mono').textContent()).trim();
  await pagina.getByRole('link', { name: 'Abrir a empresa' }).click();
  EMPRESA = pagina.url().match(/empresa\/(\d+)\//)[1];
  await pagina.context().clearCookies();
  await entrar(pagina, cpf, temporaria);
  await expect(pagina.getByRole('heading', { name: 'Trocar senha', level: 1 })).toBeVisible();
  await pagina.getByLabel('Senha atual').fill(temporaria);
  await pagina.getByLabel('Senha nova', { exact: true }).fill(senha);
  await pagina.getByLabel('Repita a senha nova').fill(senha);
  await pagina.getByRole('button', { name: 'Salvar senha' }).click();
  await expect(pagina.getByText(/Senha alterada/)).toBeVisible();
  ADMIN = { cpf, senha };
  await entrar(pagina, ADMIN.cpf, ADMIN.senha);
  TIPO = `Tipo Historico ${projeto} ${Date.now()}`;
  await criarTipo(pagina, TIPO);
  await criarCamada(pagina);
  FAZENDA = Number(await criarFazenda(pagina, `Fazenda Historico ${projeto} ${Date.now()}`));
  await contexto.close();
});

async function publicar(pagina, fazendaId, estudoId, nomeCamada) {
  await pagina.goto(urlEstudo(fazendaId, estudoId));
  await pagina.getByRole('link', { name: 'Enviar camada', exact: false }).first().click();
  await expect(pagina.locator('#formulario-envio')).toBeVisible();
  await pagina.locator('#campo_arquivo').setInputFiles({
    name: `historico-${Date.now()}.geojson`, mimeType: 'application/geo+json', buffer: POLIGONO,
  });
  await pagina.locator('#enviar').click();
  await pagina.waitForURL(/\/camadas\/envio\/[0-9a-f-]{36}$/);
  await expect(pagina.locator('#previa-conteudo')).toBeVisible();
  await pagina.getByRole('link', { name: 'Ir para a publicação' }).click();
  await expect(pagina.locator('#formulario-publicacao')).toBeVisible();
  await pagina.locator('#campo_nome').fill(nomeCamada);
  await pagina.locator('#campo_origem').fill('Levantamento sintético do navegador');
  await pagina.locator('#campo_sistema_confirmado').check();
  await pagina.getByRole('button', { name: 'Publicar camada' }).click();
  await expect(pagina.locator('#publicacao-final')).toBeVisible();
  await expect(pagina.locator('#publicacao-final')).toContainText('Camada publicada');
}

async function editarRevisao(pagina, fazendaId, estudoId, numero, resumo) {
  await pagina.goto(urlRevisao(fazendaId, estudoId, numero));
  await pagina.getByRole('link', { name: 'Editar resumo, motivação e referência' }).click();
  await pagina.getByLabel('Resumo da mudança').fill(resumo);
  await pagina.getByLabel('Motivação').fill('Motivação sintética');
  await pagina.getByLabel('Referência da autorização').fill('Autorização sintética');
  await pagina.getByRole('button', { name: 'Salvar revisão' }).click();
  await expect(pagina).toHaveURL(/feito=revisao_editada/);
}

async function decidir(pagina, fazendaId, estudoId, numero, { recusar = false, texto }) {
  await pagina.goto(urlRevisao(fazendaId, estudoId, numero));
  await pagina.getByRole('link', { name: recusar ? 'Recusar' : 'Tornar vigente', exact: true }).click();
  const dialogo = pagina.getByRole('dialog', { name: recusar ? 'Recusar revisão' : 'Tornar vigente' });
  await expect(dialogo).toBeVisible();
  await dialogo.getByLabel(recusar ? 'Motivo da recusa' : 'Justificativa').fill(texto);
  await dialogo.getByRole('button', { name: recusar ? 'Recusar' : 'Tornar vigente', exact: true }).click();
  await expect(pagina).toHaveURL(/feito=revisao_decidida/);
}

test('histórico: vazio, em análise, vigente e substituída, com período, quem preparou e quem decidiu', async ({ page }, informacoes) => {
  await entrar(page, ADMIN.cpf, ADMIN.senha);
  const estudo = nomeUnico('Estudo Historico', informacoes);
  const estudoId = await criarEstudo(page, FAZENDA, estudo);

  // Vazio: estudo sem revisão.
  await page.goto(urlHistorico(FAZENDA, estudoId));
  await expect(page.getByRole('heading', { name: 'Histórico do estudo', level: 1 })).toBeVisible();
  await expect(page.getByText('Sem revisões')).toBeVisible();
  await conferirTela(page);
  await capturar(page, 'historico-vazio');

  // Publicar abre a revisão 1 em análise.
  await publicar(page, FAZENDA, estudoId, nomeUnico('Camada Historico', informacoes));
  await page.goto(urlHistorico(FAZENDA, estudoId));
  const tabela = page.getByRole('table', { name: 'Revisões do estudo' });
  const linha1 = tabela.getByRole('row', { name: /Revisão 1/ });
  await expect(linha1).toContainText('Em análise');
  await expect(linha1).toContainText('em aberto');
  await expect(linha1).toContainText('Administrador Historico');
  await expect(linha1).toContainText('Sem decisão');
  await conferirTela(page);

  // Aprovar a revisão 1 (com resumo): o histórico passa a mostrar decisão e a situação vigente.
  await editarRevisao(page, FAZENDA, estudoId, 1, 'Resumo da revisão 1');
  await decidir(page, FAZENDA, estudoId, 1, { texto: 'Aprovação da revisão 1' });
  await page.goto(urlHistorico(FAZENDA, estudoId));
  await expect(linha1).toContainText('Vigente');
  await expect(linha1).toContainText('Aprovação da revisão 1');
  await expect(linha1).toContainText('Administrador Historico');

  // Nova a partir da vigente e aprovação: a 1 fica substituída, com o período até a substituição.
  await page.goto(urlRevisao(FAZENDA, estudoId, 1));
  await page.getByRole('link', { name: 'Nova revisão a partir desta' }).click();
  await page.getByRole('button', { name: 'Abrir nova revisão' }).click();
  await expect(page).toHaveURL(/feito=revisao_aberta/);
  await editarRevisao(page, FAZENDA, estudoId, 2, 'Resumo da revisão 2');
  await decidir(page, FAZENDA, estudoId, 2, { texto: 'Aprovação da revisão 2' });
  await page.goto(urlHistorico(FAZENDA, estudoId));
  await expect(linha1).toContainText('Substituída');
  await expect(linha1).toContainText('até');
  await expect(tabela.getByRole('row', { name: /Revisão 2/ })).toContainText('Vigente');
  await conferirTela(page);
  await capturar(page, 'historico-com-revisoes');

  // reducedMotion: nenhum movimento finito acima do piso.
  expect((await movimentoAcimaDoPiso(page)).length, 'sem reduce, a página tem transição').toBeGreaterThan(0);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(await movimentoAcimaDoPiso(page), 'movimento acima do piso com reducedMotion: reduce').toEqual([]);
});

test('histórico: revisão arquivada mostra o motivo; estudo arquivado mostra o aviso de só leitura', async ({ page }, informacoes) => {
  await entrar(page, ADMIN.cpf, ADMIN.senha);
  const estudo = nomeUnico('Estudo Arquivado', informacoes);
  const estudoId = await criarEstudo(page, FAZENDA, estudo);
  await publicar(page, FAZENDA, estudoId, nomeUnico('Camada Arquivada', informacoes));

  // Recusar a revisão 1: arquivada, com o motivo visível no histórico e na página da revisão.
  await decidir(page, FAZENDA, estudoId, 1, { recusar: true, texto: 'Motivo sintético da recusa' });
  await page.goto(urlHistorico(FAZENDA, estudoId));
  const linha = page.getByRole('table', { name: 'Revisões do estudo' }).getByRole('row', { name: /Revisão 1/ });
  await expect(linha).toContainText('Arquivada');
  await expect(linha).toContainText('Motivo sintético da recusa');
  await page.goto(urlRevisao(FAZENDA, estudoId, 1));
  await expect(page.getByText('Motivo da recusa')).toBeVisible();
  await expect(page.getByText('Motivo sintético da recusa')).toBeVisible();
  await conferirTela(page);
  await capturar(page, 'revisao-arquivada');

  // Arquivar o estudo: histórico e revisão mostram o aviso de só leitura, sem confundir com a revisão arquivada.
  await page.goto(urlEstudo(FAZENDA, estudoId));
  await page.getByRole('link', { name: 'Arquivar estudo' }).click();
  await expect(page.getByRole('heading', { name: `Arquivar ${estudo}?`, level: 1 })).toBeVisible();
  await page.getByRole('button', { name: 'Arquivar', exact: true }).click();
  await page.goto(urlHistorico(FAZENDA, estudoId));
  await expect(page.getByText('Estudo arquivado', { exact: true })).toBeVisible();
  await expect(page.getByText('Só leitura. Restaure o estudo para alterar as revisões.')).toBeVisible();
  await conferirTela(page);
  await capturar(page, 'historico-estudo-arquivado');
  await page.goto(urlRevisao(FAZENDA, estudoId, 1));
  await expect(page.getByText('Estudo arquivado', { exact: true })).toBeVisible();
  await expect(page.getByText('Só leitura. Restaure o estudo para alterar a revisão.')).toBeVisible();
  await expect(page.getByText('Arquivada', { exact: true })).toBeVisible();
  await conferirTela(page);
});
