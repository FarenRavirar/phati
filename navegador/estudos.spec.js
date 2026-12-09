'use strict';
// Estudos por fazenda e dicionário de camadas (spec 014, fase 4; R1 a R12, A1 a A9).
//
// Tudo pela interface e sem mock de rede: os tipos, as camadas esperadas, as fazendas, os estudos, os envios e as
// publicações saem das telas reais. Cada teste cria os próprios dados com o nome do projeto e a hora, porque os dois
// tamanhos (computador 1280×720 e celular 320×568) usam o mesmo banco e não podem casar nome com a rodada anterior. A
// fazenda A1 nunca recebe estudo: `camadas.spec.js` depende dela vazia.
const crypto = require('node:crypto');
const { test, expect } = require('@playwright/test');
const {
  dados, novoContexto, turmaDe, entrar, abrirMenu, cpfSintetico, conferirTela, conferirRotaNegada, criarFazenda, criarEstudo, movimentoAcimaDoPiso,
} = require('./apoio.js');

// A empresa é escolhida no começo de cada teste: os de tipo/fazenda/estudo usam uma empresa criada pela plataforma para
// este arquivo, porque `empresas.spec.js` conta as 3 fazendas da empresa A e `inicio.spec.js` espera a A1/B1 entre as
// fazendas recentes. O tipo da empresa A e o acesso negado continuam nos testes a e h.
let EMPRESA = dados.empresa_a;
let EMPRESA_TESTE;
let ADMIN_TESTE;
const FAZENDA_A2 = dados.fazendas_a[1];

const urlEmpresa = () => `/empresa/${EMPRESA}/`;
const urlTipos = () => `/empresa/${EMPRESA}/tipos-de-estudo/`;
const urlTipo = (tipoId) => `${urlTipos()}${tipoId}/`;
const urlTipoNovo = () => `${urlTipos()}novo`;
const urlTipoEditar = (tipoId) => `${urlTipo(tipoId)}editar`;
const urlTipoArquivar = (tipoId) => `${urlTipo(tipoId)}arquivar`;
const urlCamadaNova = (tipoId) => `${urlTipo(tipoId)}camadas/nova`;
const urlFazenda = (fazendaId, aba = 'estudos') => `${urlEmpresa()}fazenda/${fazendaId}/?aba=${aba}`;
const urlEstudoNovo = (fazendaId) => `${urlEmpresa()}fazenda/${fazendaId}/estudo/novo`;
const urlEstudo = (fazendaId, estudoId) => `${urlEmpresa()}fazenda/${fazendaId}/estudo/${estudoId}`;
const urlEstudoArquivar = (fazendaId, estudoId) => `${urlEstudo(fazendaId, estudoId)}/arquivar`;
const urlEnvioNovo = (fazendaId, parametros = {}) => {
  const consulta = new URLSearchParams(parametros).toString();
  return `${urlEmpresa()}fazenda/${fazendaId}/camadas/novo${consulta ? `?${consulta}` : ''}`;
};
const urlPublicacao = (fazendaId, envioId) => `${urlEmpresa()}fazenda/${fazendaId}/camadas/envio/${envioId}/publicar`;

const POLIGONO = Buffer.from(JSON.stringify({
  type: 'FeatureCollection',
  features: [{ type: 'Feature', properties: { valor: 1 }, geometry: { type: 'Polygon', coordinates: [dados.camadas.fora] } }],
}));
const PONTO = Buffer.from(JSON.stringify({
  type: 'FeatureCollection',
  features: [{ type: 'Feature', properties: { valor: 1 }, geometry: { type: 'Point', coordinates: dados.camadas.ponto } }],
}));

function nomeUnico(prefixo, informacoes) {
  return `${prefixo} ${informacoes.project.name} ${Date.now()}`;
}

async function irParaTipos(pagina) {
  await pagina.goto(urlEmpresa());
  await abrirMenu(pagina);
  await pagina.getByRole('navigation', { name: 'Menu principal' })
    .getByRole('link', { name: 'Tipos de estudo', exact: true }).click();
  await expect(pagina.getByRole('heading', { name: 'Tipos de estudo', level: 1 })).toBeVisible();
}

async function criarTipo(pagina, nome) {
  await irParaTipos(pagina);
  await pagina.getByRole('link', { name: 'Criar tipo de estudo' }).click();
  await expect(pagina.getByRole('heading', { name: 'Novo tipo de estudo', level: 1 })).toBeVisible();
  await pagina.getByLabel('Nome do tipo').fill(nome);
  await pagina.getByLabel('Descrição').fill('Tipo sintético do navegador');
  await pagina.getByRole('button', { name: 'Criar tipo' }).click();
  await expect(pagina.getByRole('heading', { name: nome, level: 1, exact: true })).toBeVisible();
  return pagina.url().match(/tipos-de-estudo\/(\d+)\//)[1];
}

async function criarCamada(pagina, { sigla, nome, geometrias, obrigatoriedade, cadastro, desenho }) {
  await pagina.getByRole('link', { name: 'Nova camada esperada' }).click();
  await expect(pagina.getByRole('heading', { name: 'Nova camada esperada', level: 1 })).toBeVisible();
  await pagina.getByLabel('Sigla', { exact: true }).fill(sigla);
  await pagina.getByLabel('Nome', { exact: true }).fill(nome);
  for (const geometria of ['Ponto', 'Linha', 'Polígono', 'Raster']) {
    const caixa = pagina.getByLabel(geometria, { exact: true });
    if (geometrias.includes(geometria)) await caixa.check();
    else await caixa.uncheck();
  }
  await pagina.getByLabel('Obrigatoriedade').selectOption({ label: obrigatoriedade });
  await pagina.getByLabel('Ordem de cadastro').fill(String(cadastro));
  await pagina.getByLabel('Ordem de desenho').fill(String(desenho));
  await pagina.getByRole('button', { name: 'Criar camada' }).click();
  await expect(pagina.getByRole('row', { name: new RegExp(sigla) })).toBeVisible();
}

async function criarTipoComCamadas(pagina, nome, camadas) {
  const tipoId = await criarTipo(pagina, nome);
  for (const camada of camadas) await criarCamada(pagina, camada);
  return tipoId;
}

// Login do Administrador sintético e cenário básico do teste: tipo com camadas, fazenda e estudo. O prefixo entra nos
// nomes únicos; o nome do projeto e a hora já separam as rodadas e os dois tamanhos.
async function prepararEstudo(pagina, informacoes, prefixo, camadas) {
  EMPRESA = EMPRESA_TESTE;
  await entrar(pagina, ADMIN_TESTE.cpf, ADMIN_TESTE.senha);
  const tipo = nomeUnico(`Tipo ${prefixo}`, informacoes);
  const tipoId = await criarTipoComCamadas(pagina, tipo, camadas);
  const fazendaId = await criarFazenda(pagina, urlEmpresa(), nomeUnico(`Fazenda ${prefixo}`, informacoes));
  const estudo = nomeUnico(`Estudo ${prefixo}`, informacoes);
  const estudoId = await criarEstudo(pagina, urlFazenda(fazendaId), estudo, tipo);
  return { tipo, tipoId, fazendaId, estudo, estudoId };
}

// Envio pela tela real: escolhe o arquivo no formulário e segue para a prévia com o id do envio.
async function enviarArquivo(pagina, fazendaId, conteudo, parametros = {}) {
  await pagina.goto(urlEnvioNovo(fazendaId, parametros));
  await pagina.locator('#campo_arquivo').setInputFiles({
    name: `sintetico-${Date.now()}.geojson`, mimeType: 'application/geo+json', buffer: conteudo,
  });
  await pagina.locator('#enviar').click();
  await pagina.waitForURL(/\/camadas\/envio\/[0-9a-f-]{36}$/);
  return pagina.url().split('/').pop();
}

async function irDaPreviaParaPublicacao(pagina) {
  await expect(pagina.locator('#previa-conteudo')).toBeVisible();
  await pagina.getByRole('link', { name: 'Ir para a publicação' }).click();
  await expect(pagina.locator('#formulario-publicacao')).toBeVisible();
}

async function publicar(pagina, nomeCamada) {
  await expect(pagina.locator('#formulario-publicacao')).toBeVisible();
  await pagina.locator('#campo_nome').fill(nomeCamada);
  await pagina.locator('#campo_origem').fill('Levantamento sintético do navegador');
  await pagina.locator('#campo_sistema_confirmado').check();
  await pagina.getByRole('button', { name: 'Publicar camada' }).click();
  await expect(pagina.locator('#publicacao-final')).toContainText('Camada publicada');
}

function linha(pagina, texto) {
  return pagina.getByRole('row', { name: new RegExp(texto) });
}

// L9a: a tabela não rola na horizontal e a caixa da ação cabe na viewport.
async function conferirTabelaSemRolagem(pagina, nomeDaTabela, acao) {
  const tabela = pagina.getByRole('table', { name: nomeDaTabela, exact: true });
  const enrolar = await tabela.evaluate((elemento) => {
    const caixa = elemento.closest('.ag-tabela-wrap');
    return { rolagem: caixa.scrollWidth, largura: caixa.clientWidth };
  });
  expect(enrolar.rolagem, `a tabela ${nomeDaTabela} rola na horizontal`).toBeLessThanOrEqual(enrolar.largura);
  const caixa = await acao.boundingBox();
  expect(caixa, `sem caixa para a ação de ${nomeDaTabela}`).not.toBeNull();
  expect(caixa.x, `ação de ${nomeDaTabela} fora à esquerda`).toBeGreaterThanOrEqual(0);
  expect(caixa.x + caixa.width, `ação de ${nomeDaTabela} fora à direita`).toBeLessThanOrEqual(pagina.viewportSize().width);
}

async function conferirMovimentoReduzido(pagina) {
  expect(await movimentoAcimaDoPiso(pagina), 'movimento acima do piso com reducedMotion: reduce').toEqual([]);
}

async function conferirAlvo44(alvo, rotulo) {
  const caixa = await alvo.boundingBox();
  expect(caixa, `sem caixa para ${rotulo}`).not.toBeNull();
  expect(caixa.width, `largura de ${rotulo}`).toBeGreaterThanOrEqual(44);
  expect(caixa.height, `altura de ${rotulo}`).toBeGreaterThanOrEqual(44);
}

// Empresa própria do arquivo, criada pela plataforma; o primeiro Administrador troca a senha temporária por uma conhecida.
// Assim os testes de fazenda/estudo não tocam nas empresas A e B, que outros specs contam e ordenam por atualização.
test.beforeAll(async ({ browser }, testInfo) => {
  const baseURL = process.env.PHATI_URL_NAVEGADOR || 'http://127.0.0.1:8080';
  const contexto = await browser.newContext({ baseURL, viewport: testInfo.project.use.viewport });
  const pagina = await contexto.newPage();
  const base = 100000000 + (Date.now() % 700000000) + (testInfo.project.name.startsWith('celular') ? 50000000 : 0) + crypto.randomInt(0, 1000);
  const cpf = cpfSintetico(base);
  // Sem nome, e-mail, CPF ou nome do produto (a política de senha recusa): só um prefixo e bytes aleatórios.
  const senha = `T41-${crypto.randomBytes(12).toString('hex')}`;
  await entrar(pagina, dados.plataforma.cpf);
  await pagina.goto('/empresas/nova');
  await pagina.getByLabel('Nome da empresa').fill(`Empresa Estudos ${testInfo.project.name} ${base}`);
  await pagina.getByLabel('Nome do primeiro Administrador').fill('Administrador Estudos');
  await pagina.getByLabel('E-mail do Administrador').fill(`estudos-${base}@exemplo.test`);
  await pagina.getByLabel('CPF do Administrador').fill(cpf);
  await pagina.getByRole('button', { name: 'Criar empresa' }).click();
  const temporaria = (await pagina.locator('strong.ag-mono').textContent()).trim();
  await pagina.getByRole('link', { name: 'Abrir a empresa' }).click();
  EMPRESA_TESTE = pagina.url().match(/empresa\/(\d+)\//)[1];
  // Primeiro acesso do Administrador da empresa: a senha temporária obriga a troca, e a nova fica conhecida para os testes.
  await pagina.context().clearCookies();
  await entrar(pagina, cpf, temporaria);
  await expect(pagina.getByRole('heading', { name: 'Trocar senha', level: 1 })).toBeVisible();
  await pagina.getByLabel('Senha atual').fill(temporaria);
  await pagina.getByLabel('Senha nova', { exact: true }).fill(senha);
  await pagina.getByLabel('Repita a senha nova').fill(senha);
  await pagina.getByRole('button', { name: 'Salvar senha' }).click();
  await expect(pagina.getByText('Senha alterada. Entre de novo com a senha nova.')).toBeVisible();
  ADMIN_TESTE = { cpf, senha };
  await contexto.close();
});

// --- a. Tipos de estudo e camadas esperadas ---

test('a. Administradora cria tipo e camadas, edita, arquiva/restaura camada e tipo, e vê o erro de nome repetido', async ({ page }, informacoes) => {
  EMPRESA = dados.empresa_a;
  await entrar(page, dados.administradora_a.cpf);
  const tipo = nomeUnico('Tipo A', informacoes);
  const tipoId = await criarTipoComCamadas(page, tipo, [
    { sigla: 'OBR', nome: 'Obrigatória de polígono', geometrias: ['Polígono'], obrigatoriedade: 'Obrigatória', cadastro: 1, desenho: 1 },
    { sigla: 'OPC', nome: 'Opcional de polígono', geometrias: ['Polígono'], obrigatoriedade: 'Opcional', cadastro: 2, desenho: 2 },
    { sigla: 'QUA', nome: 'Quando aplicável de polígono', geometrias: ['Polígono'], obrigatoriedade: 'Quando aplicável', cadastro: 3, desenho: 3 },
    { sigla: 'RAS', nome: 'Somente raster', geometrias: ['Raster'], obrigatoriedade: 'Opcional', cadastro: 4, desenho: 4 },
  ]);
  await expect(page.getByRole('heading', { name: tipo, level: 1, exact: true })).toBeVisible();
  await conferirTela(page);
  await expect(page.getByRole('table', { name: 'Camadas esperadas do tipo' }).getByRole('row')).toHaveCount(5); // cabeçalho + 4

  // Editar a camada opcional: o nome novo aparece na tabela.
  await linha(page, 'OPC').getByRole('link', { name: 'Editar' }).click();
  await expect(page.getByRole('heading', { name: 'Editar OPC · Opcional de polígono', level: 1 })).toBeVisible();
  await conferirTela(page);
  await page.getByLabel('Nome', { exact: true }).fill('Opcional editada');
  await page.getByRole('button', { name: 'Salvar camada' }).click();
  await expect(page.getByRole('heading', { name: tipo, level: 1, exact: true })).toBeVisible();
  await expect(linha(page, 'OPC')).toContainText('Opcional editada');

  // Arquivar e restaurar a camada: sai da tabela ativa, entra em Arquivadas, volta.
  await linha(page, 'OPC').getByRole('link', { name: 'Arquivar' }).click();
  await expect(page.getByRole('heading', { name: 'Arquivar OPC · Opcional editada?', level: 1 })).toBeVisible();
  await conferirTela(page);
  await page.getByRole('button', { name: 'Arquivar', exact: true }).click();
  await expect(page.getByRole('heading', { name: tipo, level: 1, exact: true })).toBeVisible();
  const arquivadas = page.getByRole('table', { name: 'Camadas esperadas arquivadas' });
  await expect(arquivadas).toContainText('OPC');
  await arquivadas.getByRole('link', { name: 'Restaurar' }).click();
  await expect(page.getByRole('heading', { name: 'Restaurar OPC · Opcional editada?', level: 1 })).toBeVisible();
  await page.getByRole('button', { name: 'Restaurar', exact: true }).click();
  await expect(page.getByRole('table', { name: 'Camadas esperadas do tipo' })).toContainText('OPC');

  // Nome de tipo repetido: a recusa aparece no campo, não como erro de página.
  await irParaTipos(page);
  await page.getByRole('link', { name: 'Criar tipo de estudo' }).click();
  await page.getByLabel('Nome do tipo').fill(tipo);
  await page.getByRole('button', { name: 'Criar tipo' }).click();
  await expect(page.getByText('Já existe um tipo de estudo com esse nome nesta empresa.')).toBeVisible();
  await expect(page.locator('#campo_nome')).toHaveAttribute('aria-invalid', 'true');
  await conferirTela(page);

  // Arquiva e restaura o tipo pela lista.
  await paginaIrParaTipo(page, tipoId);
  await page.getByRole('link', { name: 'Arquivar tipo' }).click();
  await expect(page.getByRole('heading', { name: `Arquivar ${tipo}?`, level: 1 })).toBeVisible();
  await page.getByRole('button', { name: 'Arquivar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Tipos de estudo', level: 1 })).toBeVisible();
  const tiposArquivados = page.getByRole('table', { name: 'Tipos de estudo arquivados', exact: true });
  await expect(tiposArquivados).toContainText(tipo);
  await linha(page, tipo).getByRole('link', { name: 'Restaurar' }).click();
  await expect(page.getByRole('heading', { name: `Restaurar ${tipo}?`, level: 1 })).toBeVisible();
  await page.getByRole('button', { name: 'Restaurar', exact: true }).click();
  await expect(page.getByRole('table', { name: 'Tipos de estudo', exact: true }).getByRole('link', { name: tipo, exact: true })).toBeVisible();

  // A tela de formulário da camada também passa em axe e sem rolagem horizontal.
  await paginaIrParaTipo(page, tipoId);
  await page.getByRole('link', { name: 'Nova camada esperada' }).click();
  await expect(page.getByRole('heading', { name: 'Nova camada esperada', level: 1 })).toBeVisible();
  await conferirTela(page);
});

async function paginaIrParaTipo(pagina, tipoId) {
  await pagina.goto(urlTipo(tipoId));
  await expect(pagina.getByRole('heading', { level: 1 })).toBeVisible();
}

// --- b. Fazenda sem estudo e dois estudos de Uso e Ocupação do Solo ---

test('b. Fazenda sem estudo não publica; dois estudos de Uso e Ocupação do Solo destravam a publicação e nome repetido é recusado', async ({ page }, informacoes) => {
  EMPRESA = EMPRESA_TESTE;
  await entrar(page, ADMIN_TESTE.cpf, ADMIN_TESTE.senha);
  const fazenda = nomeUnico('Fazenda B', informacoes);
  const fazendaId = await criarFazenda(page, urlEmpresa(), fazenda);

  // Envio solto numa fazenda sem estudo: a confirmação mostra o vazio, sem formulário.
  const envioId = await enviarArquivo(page, fazendaId, POLIGONO);
  await page.goto(urlPublicacao(fazendaId, envioId));
  await expect(page.getByText(/Esta fazenda não tem estudo cadastrado/)).toBeVisible();
  await expect(page.locator('#formulario-publicacao')).toHaveCount(0);
  await conferirTela(page);

  // A aba Estudos começa vazia e cria o primeiro estudo de Uso e Ocupação do Solo.
  await page.goto(urlFazenda(fazendaId));
  await expect(page.getByText('Sem estudos ainda')).toBeVisible();
  await conferirTela(page);
  const primeiro = nomeUnico('Estudo B um', informacoes);
  await criarEstudo(page, urlFazenda(fazendaId), primeiro, 'Uso e Ocupação do Solo');
  await expect(page.getByRole('heading', { name: primeiro, level: 1, exact: true })).toBeVisible();

  // Nome repetido no segundo estudo: erro no campo, sem sair do formulário.
  await page.goto(urlFazenda(fazendaId));
  await page.getByRole('link', { name: 'Novo estudo' }).click();
  await page.getByLabel('Nome do estudo').fill(primeiro);
  await page.getByLabel('Tipo de estudo').selectOption({ label: 'Uso e Ocupação do Solo' });
  await page.getByRole('button', { name: 'Criar estudo' }).click();
  await expect(page.getByText('Já existe um estudo com esse nome nesta fazenda.')).toBeVisible();
  await expect(page.locator('#campo_nome')).toHaveAttribute('aria-invalid', 'true');
  await conferirTela(page);

  // O segundo estudo, com nome diferente, é aceito: a fazenda passa a ter dois estudos do mesmo tipo.
  const segundo = nomeUnico('Estudo B dois', informacoes);
  await page.getByLabel('Nome do estudo').fill(segundo);
  await page.getByRole('button', { name: 'Criar estudo' }).click();
  await expect(page.getByRole('heading', { name: segundo, level: 1, exact: true })).toBeVisible();

  // A fazenda que não publicava passa a publicar: o envio solto agora pede estudo e camada esperada.
  await page.goto(urlPublicacao(fazendaId, envioId));
  await expect(page.locator('#formulario-publicacao')).toBeVisible();
  await expect(page.getByText(/Esta fazenda não tem estudo cadastrado/)).toHaveCount(0);
  await expect(page.locator('#campo_estudo_id option')).toHaveCount(2);
  await expect(page.locator('#campo_estudo_id')).toContainText(primeiro);
  await expect(page.locator('#campo_estudo_id')).toContainText(segundo);
  await conferirTela(page);

  // Contagem da aba Estudos: nenhuma camada publicada nos dois estudos de Uso e Ocupação do Solo.
  await page.goto(urlFazenda(fazendaId));
  await expect(linha(page, primeiro).getByRole('cell', { name: '0 / 14', exact: true })).toBeVisible();
  await expect(linha(page, segundo).getByRole('cell', { name: '0 / 14', exact: true })).toBeVisible();
});

// --- c. Janela do estudo: faltando, raster, envio pela linha, publicação e contagem ---

test('c. Janela do estudo mostra Faltando e raster sem envio, envia pela linha e a publicação muda a contagem', async ({ page }, informacoes) => {
  EMPRESA = EMPRESA_TESTE;
  await entrar(page, ADMIN_TESTE.cpf, ADMIN_TESTE.senha);
  const tipo = nomeUnico('Tipo C', informacoes);
  await criarTipoComCamadas(page, tipo, [
    { sigla: 'POL', nome: 'Polígono obrigatório', geometrias: ['Polígono'], obrigatoriedade: 'Obrigatória', cadastro: 1, desenho: 1 },
    { sigla: 'OPT', nome: 'Polígono opcional', geometrias: ['Polígono'], obrigatoriedade: 'Opcional', cadastro: 2, desenho: 2 },
    { sigla: 'QUA', nome: 'Polígono quando aplicável', geometrias: ['Polígono'], obrigatoriedade: 'Quando aplicável', cadastro: 3, desenho: 3 },
    { sigla: 'RAS', nome: 'Raster opcional', geometrias: ['Raster'], obrigatoriedade: 'Opcional', cadastro: 4, desenho: 4 },
  ]);
  const fazendaId = await criarFazenda(page, urlEmpresa(), nomeUnico('Fazenda C', informacoes));
  const primeiro = nomeUnico('Estudo C um', informacoes);
  const segundo = nomeUnico('Estudo C dois', informacoes);
  const estudoId = await criarEstudo(page, urlFazenda(fazendaId), primeiro, tipo);
  await criarEstudo(page, urlFazenda(fazendaId), segundo, tipo);

  // Checklist inicial: obrigatória faltando, raster sem link de envio e com o aviso.
  await page.goto(urlEstudo(fazendaId, estudoId));
  await expect(linha(page, 'POL').getByText('Faltando', { exact: true })).toBeVisible();
  await expect(linha(page, 'RAS').getByText('raster ainda não aceito', { exact: true })).toBeVisible();
  await expect(linha(page, 'RAS').getByRole('link', { name: 'Enviar camada' })).toHaveCount(0);
  await conferirTela(page);

  // "Enviar camada" na linha de polígono leva ao envio com o contexto na URL.
  const linkDeEnvio = await linha(page, 'POL').getByRole('link', { name: 'Enviar camada' }).getAttribute('href');
  expect(linkDeEnvio).toContain(`estudo=${estudoId}`);
  await linha(page, 'POL').getByRole('link', { name: 'Enviar camada' }).click();
  await expect(page.locator('#formulario-envio')).toBeVisible();
  await page.locator('#campo_arquivo').setInputFiles({ name: 'poligono.geojson', mimeType: 'application/geo+json', buffer: POLIGONO });
  await page.locator('#enviar').click();
  await page.waitForURL(/\/camadas\/envio\/[0-9a-f-]{36}$/);
  await irDaPreviaParaPublicacao(page);
  // Contexto primeiro (R7): estudo e camada esperada já selecionados na confirmação.
  await expect(page.locator('#campo_estudo_id option:checked')).toHaveText(primeiro);
  await expect(page.locator('#campo_camada_esperada option:checked')).toContainText('POL');
  await conferirTela(page);
  await publicar(page, nomeUnico('Camada C', informacoes));

  // De volta à janela: a linha obrigatória virou "Publicada".
  await page.goto(urlEstudo(fazendaId, estudoId));
  await expect(linha(page, 'POL').getByText('Publicada', { exact: true })).toBeVisible();
  await expect(linha(page, 'RAS').getByText('raster ainda não aceito', { exact: true })).toBeVisible();
  await conferirTela(page);
  // A contagem da aba Estudos é a do checklist: 1 publicada de 4 esperadas.
  await page.goto(urlEstudo(fazendaId, estudoId));
  const checklist = page.getByRole('table', { name: 'Checklist das camadas esperadas' });
  expect(await checklist.getByText('Publicada', { exact: true }).count()).toBe(1);
  expect(await checklist.locator('tbody tr').count()).toBe(4);
  await page.goto(urlFazenda(fazendaId));
  await expect(linha(page, primeiro).getByRole('cell', { name: '1 / 4', exact: true })).toBeVisible();

  // O segundo estudo continua "Faltando" para a camada obrigatória.
  await page.goto(urlFazenda(fazendaId));
  await linha(page, segundo).getByRole('link', { name: segundo, exact: true }).click();
  await expect(linha(page, 'POL').getByText('Faltando', { exact: true })).toBeVisible();
  await conferirTela(page);
});

// --- d. Envio solto com estudo escolhido e "Não prevista" ---

test('d. Envio solto com estudo escolhido e Não prevista aparece na janela como Não prevista', async ({ page }, informacoes) => {
  const { fazendaId, estudo, estudoId } = await prepararEstudo(page, informacoes, 'D', [
    { sigla: 'OBR', nome: 'Obrigatória', geometrias: ['Polígono'], obrigatoriedade: 'Obrigatória', cadastro: 1, desenho: 1 },
  ]);

  const envioId = await enviarArquivo(page, fazendaId, POLIGONO);
  await irDaPreviaParaPublicacao(page);
  await page.goto(urlPublicacao(fazendaId, envioId));
  await expect(page.locator('#formulario-publicacao')).toBeVisible();
  await page.locator('#campo_estudo_id').selectOption({ label: estudo });
  await expect(page.locator('#campo_camada_esperada option:checked')).toHaveText('Não prevista');
  await publicar(page, nomeUnico('Camada D', informacoes));

  await page.goto(urlEstudo(fazendaId, estudoId));
  const naoPrevista = page.getByRole('table', { name: 'Checklist das camadas esperadas' })
    .getByRole('row', { name: /Camada D/ });
  await expect(naoPrevista.getByText('Não prevista', { exact: true })).toBeVisible();
  await conferirTela(page);
});

// --- e. Ponto em camada esperada só de polígono ---

test('e. Ponto enviado para camada esperada só de polígono é recusado na tela e a linha segue Faltando', async ({ page }, informacoes) => {
  const { fazendaId, estudoId } = await prepararEstudo(page, informacoes, 'E', [
    { sigla: 'POL', nome: 'Somente polígono', geometrias: ['Polígono'], obrigatoriedade: 'Obrigatória', cadastro: 1, desenho: 1 },
  ]);

  await page.goto(urlEstudo(fazendaId, estudoId));
  await linha(page, 'POL').getByRole('link', { name: 'Enviar camada' }).click();
  await page.locator('#campo_arquivo').setInputFiles({ name: 'ponto.geojson', mimeType: 'application/geo+json', buffer: PONTO });
  await page.locator('#enviar').click();
  await page.waitForURL(/\/camadas\/envio\/[0-9a-f-]{36}$/);
  await irDaPreviaParaPublicacao(page);
  await expect(page.locator('#campo_camada_esperada option:checked')).toContainText('POL');
  await page.locator('#campo_nome').fill(nomeUnico('Camada E', informacoes));
  await page.locator('#campo_origem').fill('Levantamento sintético do navegador');
  await page.locator('#campo_sistema_confirmado').check();
  await page.getByRole('button', { name: 'Publicar camada' }).click();
  await expect(page.locator('#publicacao-erro')).toBeVisible();
  await expect(page.locator('#publicacao-erro')).toContainText('geometria do arquivo (ponto) não aceita por esta camada esperada');
  await expect(page.locator('#publicacao-final')).toBeHidden();
  await conferirTela(page);

  // Nada foi publicado: a janela do estudo segue com a camada obrigatória "Faltando".
  await page.goto(urlEstudo(fazendaId, estudoId));
  await expect(linha(page, 'POL').getByText('Faltando', { exact: true })).toBeVisible();
  await expect(page.getByText('Publicada', { exact: true })).toHaveCount(0);
});

// --- f. "Faltando" só existe na janela ---

test('f. Faltando não aparece no mapa nem nas outras abas da fazenda', async ({ page }, informacoes) => {
  const { fazendaId } = await prepararEstudo(page, informacoes, 'F', [
    { sigla: 'OBR', nome: 'Obrigatória', geometrias: ['Polígono'], obrigatoriedade: 'Obrigatória', cadastro: 1, desenho: 1 },
  ]);

  for (const aba of ['mapa', 'divisao', 'camadas', 'estudos']) {
    await page.goto(urlFazenda(fazendaId, aba));
    await expect(page.getByText('Faltando', { exact: true })).toHaveCount(0);
    await conferirTela(page);
  }
});

// --- g. Dicionário vivo ---

test('g. Camada esperada nova entra no estudo já criado; a arquivada sai e a publicada nela vira Item arquivado', async ({ page }, informacoes) => {
  const { tipoId, fazendaId, estudoId } = await prepararEstudo(page, informacoes, 'G', [
    { sigla: 'OBR', nome: 'Obrigatória', geometrias: ['Polígono'], obrigatoriedade: 'Obrigatória', cadastro: 1, desenho: 1 },
  ]);

  // Camada nova no dicionário do tipo aparece no checklist do estudo já criado.
  await page.goto(urlTipo(tipoId));
  await criarCamada(page, { sigla: 'NOV', nome: 'Camada nova viva', geometrias: ['Polígono'], obrigatoriedade: 'Opcional', cadastro: 2, desenho: 2 });
  await page.goto(urlEstudo(fazendaId, estudoId));
  await expect(linha(page, 'NOV')).toBeVisible();

  // Publica uma camada nela pela janela, para provar que a arquivada continua listada.
  await linha(page, 'NOV').getByRole('link', { name: 'Enviar camada' }).click();
  await page.locator('#campo_arquivo').setInputFiles({ name: 'nova.geojson', mimeType: 'application/geo+json', buffer: POLIGONO });
  await page.locator('#enviar').click();
  await page.waitForURL(/\/camadas\/envio\/[0-9a-f-]{36}$/);
  await irDaPreviaParaPublicacao(page);
  await publicar(page, nomeUnico('Camada G publicada', informacoes));

  // Arquivar a camada esperada: some do checklist ativo, mas a camada publicada vira "Item arquivado".
  await page.goto(urlTipo(tipoId));
  await linha(page, 'NOV').getByRole('link', { name: 'Arquivar' }).click();
  await page.getByRole('button', { name: 'Arquivar', exact: true }).click();
  await expect(page.getByRole('table', { name: 'Camadas esperadas arquivadas' })).toContainText('NOV');
  await page.goto(urlEstudo(fazendaId, estudoId));
  await expect(linha(page, 'NOV').getByText('Item arquivado', { exact: true })).toBeVisible();
  await conferirTela(page);

  // Outra camada nova, nunca publicada: aparece no estudo e some quando arquivada.
  await page.goto(urlTipo(tipoId));
  await criarCamada(page, { sigla: 'SUM', nome: 'Camada que some', geometrias: ['Polígono'], obrigatoriedade: 'Opcional', cadastro: 3, desenho: 3 });
  await page.goto(urlEstudo(fazendaId, estudoId));
  await expect(linha(page, 'SUM')).toBeVisible();
  await page.goto(urlTipo(tipoId));
  await linha(page, 'SUM').getByRole('link', { name: 'Arquivar' }).click();
  await page.getByRole('button', { name: 'Arquivar', exact: true }).click();
  await page.goto(urlEstudo(fazendaId, estudoId));
  await expect(linha(page, 'SUM')).toHaveCount(0);
});

// --- h. Acesso negado com o Técnico, por URL direta ---

test('h. Técnico recebe 404 por URL direta e não vê o menu nem Novo estudo', async ({ page }, informacoes) => {
  // Primeiro com a Administradora: as mesmas rotas devolvem 200, então o 404 abaixo é da permissão, não de URL inválida.
  EMPRESA = dados.empresa_a;
  await entrar(page, dados.administradora_a.cpf);
  expect((await page.goto(urlTipos())).status()).toBe(200);
  await page.getByRole('link', { name: 'Uso e Ocupação do Solo', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Uso e Ocupação do Solo', level: 1 })).toBeVisible();
  const tipoId = page.url().match(/tipos-de-estudo\/(\d+)\//)[1];
  // Estudo real na A2 (fazenda do Técnico): a Administradora também o vê, então o 404 do Técnico é da ação, não do alvo.
  const estudoId = await criarEstudo(page, urlFazenda(FAZENDA_A2), nomeUnico('Estudo H', informacoes), 'Uso e Ocupação do Solo');
  for (const url of [urlTipos(), urlTipo(tipoId), urlTipoNovo(), urlTipoEditar(tipoId), urlTipoArquivar(tipoId), urlCamadaNova(tipoId), urlEstudoNovo(FAZENDA_A2), urlEstudoArquivar(FAZENDA_A2, estudoId)]) {
    expect((await page.goto(url)).status(), url).toBe(200);
  }

  // Agora o Técnico da turma, com concessão só na A2 e sem `gerenciar_tipo_estudo` nem `criar_estudo`.
  await page.context().clearCookies();
  await entrar(page, turmaDe(informacoes).tecnico.cpf);
  for (const url of [urlTipos(), urlTipo(tipoId), urlTipoNovo(), urlTipoEditar(tipoId), urlTipoArquivar(tipoId), urlCamadaNova(tipoId), urlEstudoNovo(FAZENDA_A2), urlEstudoArquivar(FAZENDA_A2, estudoId)]) {
    const resposta = await page.goto(url);
    expect(resposta.status(), url).toBe(404);
    await expect(page.getByText('object (')).toHaveCount(0);
  }
  // Página que ele vê (A2): sem o item de menu e sem "Novo estudo".
  expect((await page.goto(urlFazenda(FAZENDA_A2))).status()).toBe(200);
  await expect(page.getByRole('heading', { name: 'Estudos da fazenda', level: 2 })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Menu principal' }).getByRole('link', { name: 'Tipos de estudo', exact: true })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Novo estudo' })).toHaveCount(0);
  await conferirTela(page);
});

// --- 016 T7.1. Seção Anexos na janela do estudo da A3 (R7, R15; telas §2) ---

// A janela do estudo da A3 mostra a seção Anexos só para quem tem `baixar_documento` e a categoria. O Técnico sem
// `baixar_documento` (com a categoria concedida, então o que falta é a ação) abre a mesma URL e não vê a seção.
test('016 T7.1. Técnico sem baixar_documento não vê a seção Anexos na janela do estudo da A3; a Administradora vê (controle)', async ({ page }) => {
  const urlJanela = `/empresa/${dados.empresa_a}/fazenda/${dados.fazendas_a[2]}/estudo/${dados.estudos.a3}`;
  // Controle: a Administradora abre a mesma janela e vê a seção com a revisão vigente, então a ausência do Técnico é da permissão.
  await entrar(page, dados.administradora_a.cpf);
  expect((await page.goto(urlJanela)).status()).toBe(200);
  await expect(page.getByRole('table', { name: 'Anexos', exact: true })).toContainText('Anexo da revisão vigente');

  await page.context().clearCookies();
  await entrar(page, dados.papeis.tecnico_sem_baixar_a3.cpf);
  expect((await page.goto(urlJanela)).status()).toBe(200);
  await expect(page.getByRole('table', { name: 'Anexos', exact: true })).toHaveCount(0);
  await expect(page.getByText('Anexo da revisão vigente')).toHaveCount(0);
  await conferirTela(page);
});

// --- i. Acessibilidade, movimento reduzido e alvos de toque nas telas ---

test('i. Telas novas passam em axe e sem rolagem; reducedMotion zera o movimento e 320 px tem alvo de 44 px', async ({ page }, informacoes) => {
  const { tipoId, fazendaId, estudoId } = await prepararEstudo(page, informacoes, 'I', [
    { sigla: 'OBR', nome: 'Obrigatória', geometrias: ['Polígono'], obrigatoriedade: 'Obrigatória', cadastro: 1, desenho: 1 },
  ]);
  const envioId = await enviarArquivo(page, fazendaId, POLIGONO);

  const celular = informacoes.project.name.startsWith('celular');

  // Controle positivo: sem reduce há movimento; com reduce, nenhum passa do piso.
  await page.goto(urlTipos());
  await conferirTela(page);
  expect((await movimentoAcimaDoPiso(page)).length, 'sem reduce, nenhum elemento tem transição/animação').toBeGreaterThan(0);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await conferirMovimentoReduzido(page);
  if (celular) await conferirAlvo44(page.getByRole('link', { name: 'Criar tipo de estudo' }), 'Criar tipo de estudo');

  await page.goto(urlTipo(tipoId));
  await conferirTela(page);
  await conferirMovimentoReduzido(page);
  if (celular) await conferirAlvo44(page.getByRole('link', { name: 'Nova camada esperada' }), 'Nova camada esperada');

  await page.getByRole('link', { name: 'Nova camada esperada' }).click();
  await expect(page.getByRole('heading', { name: 'Nova camada esperada', level: 1 })).toBeVisible();
  await conferirTela(page);
  await conferirMovimentoReduzido(page);
  if (celular) await conferirAlvo44(page.getByRole('button', { name: 'Criar camada' }), 'Criar camada');

  await page.goto(urlFazenda(fazendaId));
  await conferirTela(page);
  await conferirMovimentoReduzido(page);
  if (celular) await conferirAlvo44(page.getByRole('link', { name: 'Novo estudo' }), 'Novo estudo');

  await page.goto(urlEstudo(fazendaId, estudoId));
  await conferirTela(page);
  await conferirMovimentoReduzido(page);
  if (celular) await conferirAlvo44(linha(page, 'OBR').getByRole('link', { name: 'Enviar camada' }), 'Enviar camada da janela');

  await page.goto(urlPublicacao(fazendaId, envioId));
  await expect(page.locator('#formulario-publicacao')).toBeVisible();
  await conferirTela(page);
  await conferirMovimentoReduzido(page);
  if (celular) await conferirAlvo44(page.getByRole('button', { name: 'Publicar camada' }), 'Publicar camada');
});

// --- j. L1/L2/L8: editar o estudo, ações da janela e rótulos ---

test('j. Editar o estudo pela janela; arquivar mostra só Restaurar; ações ficam no cabeçalho', async ({ page }, informacoes) => {
  const { fazendaId, estudo, estudoId } = await prepararEstudo(page, informacoes, 'J', [
    { sigla: 'OBR', nome: 'Obrigatória de polígono', geometrias: ['Polígono'], obrigatoriedade: 'Obrigatória', cadastro: 1, desenho: 1 },
  ]);

  const acoes = page.locator('.ag-cabecalho-acoes');
  await expect(acoes.getByRole('link', { name: 'Editar estudo' })).toBeVisible();
  await expect(acoes.getByRole('link', { name: 'Arquivar estudo' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Enviar camada: OBR · Obrigatória de polígono' })).toBeVisible();

  await page.getByRole('link', { name: 'Editar estudo' }).click();
  await expect(page.getByRole('heading', { name: `Editar ${estudo}`, level: 1 })).toBeVisible();
  const novoNome = nomeUnico('Estudo J editado', informacoes);
  await page.getByLabel('Nome do estudo').fill(novoNome);
  await page.getByRole('button', { name: 'Salvar estudo' }).click();
  await expect(page.getByRole('heading', { name: novoNome, level: 1, exact: true })).toBeVisible();
  await expect(page.getByText('Estudo alterado.')).toBeVisible();
  await conferirTela(page);

  await page.getByRole('link', { name: 'Arquivar estudo' }).click();
  await expect(page.getByRole('heading', { name: `Arquivar ${novoNome}?`, level: 1 })).toBeVisible();
  await page.getByRole('button', { name: 'Arquivar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Estudos da fazenda', level: 2 })).toBeVisible();
  const arquivados = page.getByRole('table', { name: 'Estudos arquivados', exact: true });
  await expect(arquivados).toContainText(novoNome);
  await conferirTela(page);

  await arquivados.getByRole('link', { name: novoNome, exact: true }).click();
  await expect(page.getByText('Estudo arquivado', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Restaurar estudo' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Editar estudo' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Arquivar estudo' })).toHaveCount(0);
  await page.getByRole('link', { name: 'Restaurar estudo' }).click();
  await expect(page.getByRole('heading', { name: `Restaurar ${novoNome}?`, level: 1 })).toBeVisible();
  await page.getByRole('button', { name: 'Restaurar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Estudos da fazenda', level: 2 })).toBeVisible();
  await expect(page.getByRole('table', { name: 'Estudos da fazenda', exact: true })).toContainText(novoNome);
});

// --- k. L4/L5/L6: contexto do envio, nova versão pela linha publicada e Voltar ao estudo ---

test('k. Envio pela janela mostra o contexto; a linha publicada envia nova versão da mesma camada', async ({ page }, informacoes) => {
  const { fazendaId, estudo, estudoId } = await prepararEstudo(page, informacoes, 'K', [
    { sigla: 'POL', nome: 'Polígono obrigatório', geometrias: ['Polígono'], obrigatoriedade: 'Obrigatória', cadastro: 1, desenho: 1 },
  ]);
  const nomeCamada = nomeUnico('Camada K', informacoes);

  await linha(page, 'POL').getByRole('link', { name: 'Enviar camada' }).click();
  await expect(page.getByText('Enviando para o estudo')).toBeVisible();
  await expect(page.getByText(estudo, { exact: true })).toBeVisible();
  await expect(page.getByText('Camada esperada: POL · Polígono obrigatório')).toBeVisible();
  await expect(page.getByText('Geometrias aceitas: Polígono')).toBeVisible();
  await conferirTela(page);
  await page.getByRole('link', { name: 'Cancelar' }).click();
  await expect(page.getByRole('heading', { name: estudo, level: 1, exact: true })).toBeVisible();

  await linha(page, 'POL').getByRole('link', { name: 'Enviar camada' }).click();
  await page.locator('#campo_arquivo').setInputFiles({ name: 'k.geojson', mimeType: 'application/geo+json', buffer: POLIGONO });
  await page.locator('#enviar').click();
  await page.waitForURL(/\/camadas\/envio\/[0-9a-f-]{36}$/);
  await irDaPreviaParaPublicacao(page);
  await publicar(page, nomeCamada);
  await expect(page.getByRole('link', { name: 'Voltar ao estudo' })).toHaveAttribute('href', new RegExp(`/estudo/${estudoId}$`));
  await page.getByRole('link', { name: 'Voltar ao estudo' }).click();
  await expect(page.getByRole('heading', { name: estudo, level: 1, exact: true })).toBeVisible();

  await expect(linha(page, 'POL').getByText('Publicada', { exact: true })).toBeVisible();
  await linha(page, 'POL').getByRole('link', { name: 'Enviar nova versão' }).click();
  await expect(page.getByText('Camada esperada: POL · Polígono obrigatório')).toBeVisible();
  await page.locator('#campo_arquivo').setInputFiles({ name: 'k2.geojson', mimeType: 'application/geo+json', buffer: POLIGONO });
  await page.locator('#enviar').click();
  await page.waitForURL(/\/camadas\/envio\/[0-9a-f-]{36}$/);
  await irDaPreviaParaPublicacao(page);
  await expect(page.locator('#campo_camada_id option:checked')).toHaveText(nomeCamada);
  await expect(page.locator('#campo_nome')).toHaveValue(nomeCamada);
  const camadaPublica = await page.locator('#campo_camada_id').inputValue();
  await publicar(page, nomeCamada);
  const statusDaVersao2 = await page.evaluate(async (camadaId) => (await fetch(`/api/v1/camadas/${camadaId}/versoes/2/feicoes`)).status, camadaPublica);
  expect(statusDaVersao2, 'a segunda publicação não virou a versão 2 da mesma camada').toBe(200);
});

// --- l. L7: fazenda sem estudo ganha "Novo estudo" e o envio segue nas pendências ---

test('l. Sem estudo, a confirmação oferece Novo estudo e o envio continua retomável', async ({ page }, informacoes) => {
  EMPRESA = EMPRESA_TESTE;
  await entrar(page, ADMIN_TESTE.cpf, ADMIN_TESTE.senha);
  const tipo = nomeUnico('Tipo L', informacoes);
  await criarTipoComCamadas(page, tipo, [
    { sigla: 'POL', nome: 'Polígono obrigatório', geometrias: ['Polígono'], obrigatoriedade: 'Obrigatória', cadastro: 1, desenho: 1 },
  ]);
  const fazendaId = await criarFazenda(page, urlEmpresa(), nomeUnico('Fazenda L', informacoes));
  const nomeCamada = nomeUnico('Camada L pendente', informacoes);
  await page.goto(urlEnvioNovo(fazendaId));
  await page.locator('#campo_nome_camada').fill(nomeCamada);
  await page.locator('#campo_arquivo').setInputFiles({ name: 'l.geojson', mimeType: 'application/geo+json', buffer: POLIGONO });
  await page.locator('#enviar').click();
  await page.waitForURL(/\/camadas\/envio\/[0-9a-f-]{36}$/);
  await page.getByRole('link', { name: 'Ir para a publicação' }).click();
  await expect(page.getByText(/Esta fazenda não tem estudo cadastrado/)).toBeVisible();
  await page.getByRole('link', { name: 'Novo estudo' }).click();
  await expect(page.getByRole('heading', { name: 'Novo estudo', level: 1 })).toBeVisible();
  const estudo = nomeUnico('Estudo L', informacoes);
  await page.getByLabel('Nome do estudo').fill(estudo);
  await page.getByLabel('Tipo de estudo').selectOption({ label: tipo });
  await page.getByRole('button', { name: 'Criar estudo' }).click();
  await expect(page.getByRole('heading', { name: estudo, level: 1, exact: true })).toBeVisible();

  await page.goto('/camadas/');
  await expect(page.getByRole('row', { name: new RegExp(nomeCamada) }).getByRole('link', { name: 'Retomar' })).toBeVisible();
  await conferirTela(page);
});

// --- m. L9a/L9c: tabelas em 320 px sem rolagem horizontal e o raster como selo ---

// --- n. V1 a V3: topo de painel em 320, vão do contexto do envio e vão dos avisos ---

// Largura do token do pacote em px (o CSS devolve "24px"; a sonda mede o valor já resolvido).
async function larguraDoToken(pagina, nome) {
  return pagina.evaluate((variavel) => {
    const sonda = document.createElement('div');
    sonda.style.width = getComputedStyle(document.documentElement).getPropertyValue(variavel).trim();
    document.body.append(sonda);
    const largura = sonda.getBoundingClientRect().width;
    sonda.remove();
    return largura;
  }, nome);
}

// Distância vertical entre dois blocos igual ao token que separa blocos nas outras telas; zero é o defeito.
async function conferirVaoDoToken(pagina, cima, baixo, rotulo) {
  const token = await larguraDoToken(pagina, '--espaco-6');
  const caixaCima = await cima.boundingBox();
  const caixaBaixo = await baixo.boundingBox();
  expect(caixaCima, `sem caixa de cima em ${rotulo}`).not.toBeNull();
  expect(caixaBaixo, `sem caixa de baixo em ${rotulo}`).not.toBeNull();
  const vao = caixaBaixo.y - (caixaCima.y + caixaCima.height);
  expect(vao, `${rotulo}: vão de ${vao} px entre os blocos`).toBeGreaterThan(0);
  expect(Math.abs(vao - token), `${rotulo}: vão de ${vao} px, token --espaco-6 de ${token} px`).toBeLessThanOrEqual(1);
}

// V1: nenhuma palavra do botão pode ter mais de um retângulo (quebra no meio); no máximo duas linhas; dentro do painel.
async function conferirBotaoSemQuebraNoMeio(botao, rotulo) {
  const medida = await botao.evaluate((elemento) => {
    const palavras = [];
    const andarilho = document.createTreeWalker(elemento, NodeFilter.SHOW_TEXT);
    let no;
    while ((no = andarilho.nextNode())) {
      const expressao = /\S+/g;
      let achado;
      while ((achado = expressao.exec(no.nodeValue || ''))) {
        const faixa = document.createRange();
        faixa.setStart(no, achado.index);
        faixa.setEnd(no, achado.index + achado[0].length);
        palavras.push({ palavra: achado[0], retangulos: faixa.getClientRects().length });
      }
    }
    const estilo = getComputedStyle(elemento);
    const alturaLinha = Number.parseFloat(estilo.lineHeight) || Number.parseFloat(estilo.fontSize) * 1.25;
    const recuo = Number.parseFloat(estilo.paddingTop) + Number.parseFloat(estilo.paddingBottom);
    // O alvo de toque de 44 px vale também para o botão de uma linha; o teto é o maior entre ele e duas linhas.
    const alvoDeToque = Number.parseFloat(estilo.minHeight) || 0;
    const caixa = elemento.getBoundingClientRect();
    const painel = elemento.closest('.ag-painel').getBoundingClientRect();
    return {
      palavras, altura: caixa.height, maxDuasLinhas: Math.max(alturaLinha * 2 + recuo + 1, alvoDeToque),
      dentro: caixa.left >= painel.left - 0.5 && caixa.right <= painel.right + 0.5,
    };
  });
  for (const { palavra, retangulos } of medida.palavras) {
    expect(retangulos, `${rotulo}: a palavra "${palavra}" quebrou no meio`).toBe(1);
  }
  expect(medida.altura, `${rotulo}: altura de ${medida.altura} px passa de duas linhas (${medida.maxDuasLinhas} px)`).toBeLessThanOrEqual(medida.maxDuasLinhas);
  expect(medida.dentro, `${rotulo}: o botão sai do painel`).toBe(true);
}

test('n. V1: em 320 o botão Nova camada esperada desce inteiro, sem palavra cortada, dentro do painel', async ({ page }, informacoes) => {
  EMPRESA = EMPRESA_TESTE;
  await entrar(page, ADMIN_TESTE.cpf, ADMIN_TESTE.senha);
  const tipo = nomeUnico('Tipo N', informacoes);
  const tipoId = await criarTipo(page, tipo);
  await paginaIrParaTipo(page, tipoId);
  const botao = page.getByRole('link', { name: 'Nova camada esperada' });
  await expect(botao).toBeVisible();
  await conferirBotaoSemQuebraNoMeio(botao, 'Nova camada esperada');
  await conferirTela(page);
});

test('o. V2: o painel Enviando para o estudo tem o vão do token até as etapas', async ({ page }, informacoes) => {
  const { fazendaId, estudoId } = await prepararEstudo(page, informacoes, 'O', [
    { sigla: 'POL', nome: 'Polígono obrigatório', geometrias: ['Polígono'], obrigatoriedade: 'Obrigatória', cadastro: 1, desenho: 1 },
  ]);
  await page.goto(urlEstudo(fazendaId, estudoId));
  await linha(page, 'POL').getByRole('link', { name: 'Enviar camada' }).click();
  await expect(page.getByText('Enviando para o estudo')).toBeVisible();
  const painel = page.locator('section.ag-painel').first();
  const etapas = page.locator('.camadas-etapas').first();
  await conferirVaoDoToken(page, painel, etapas, 'Enviando para o estudo e etapas');
  await conferirTela(page);
});

test('p. V3: avisos seguidos e aviso antes do checklist têm o vão do token', async ({ page }, informacoes) => {
  const { fazendaId, estudoId } = await prepararEstudo(page, informacoes, 'P', [
    { sigla: 'OBR', nome: 'Obrigatória de polígono', geometrias: ['Polígono'], obrigatoriedade: 'Obrigatória', cadastro: 1, desenho: 1 },
  ]);
  await page.goto(urlEstudoArquivar(fazendaId, estudoId));
  await page.getByRole('button', { name: 'Arquivar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Estudos da fazenda', level: 2 })).toBeVisible();
  // Dois avisos seguidos: o de sucesso do endereço e o de estudo arquivado; depois, o painel do checklist.
  await page.goto(`${urlEstudo(fazendaId, estudoId)}?feito=estudo_alterado`);
  // O aviso de anexos desligados (016, fase 6) sai depois do checklist e não entra no par de avisos seguidos.
  const avisos = page.locator('.ag-conteudo > .ag-aviso').filter({ hasNotText: 'Anexos desligados' });
  await expect(avisos).toHaveCount(2);
  const painel = page.locator('section.ag-painel').first();
  await conferirVaoDoToken(page, avisos.nth(0), avisos.nth(1), 'aviso de sucesso e aviso de arquivado');
  await conferirVaoDoToken(page, avisos.nth(1), painel, 'aviso de arquivado e checklist');
  await conferirTela(page);
});

test('q. V4: o nome da pessoa volta ao escolher Nova camada, Não prevista, outra esperada ou outro estudo', async ({ page }, informacoes) => {
  const { tipo, fazendaId, estudoId: estudo1Id } = await prepararEstudo(page, informacoes, 'Q', [
    { sigla: 'POL', nome: 'Polígono obrigatório', geometrias: ['Polígono'], obrigatoriedade: 'Obrigatória', cadastro: 1, desenho: 1 },
    { sigla: 'OUT', nome: 'Outra camada', geometrias: ['Polígono'], obrigatoriedade: 'Opcional', cadastro: 2, desenho: 2 },
  ]);
  const estudo2 = nomeUnico('Estudo Q dois', informacoes);
  await criarEstudo(page, urlFazenda(fazendaId), estudo2, tipo);
  const camadaExistente = nomeUnico('Camada Q publicada', informacoes);
  const nomeDoEnvio = nomeUnico('Nome do envio Q', informacoes);
  const nomeManual = nomeUnico('Nome manual Q', informacoes);

  // Publica uma camada existente na camada esperada POL do primeiro estudo.
  await page.goto(urlEstudo(fazendaId, estudo1Id));
  await linha(page, 'POL').getByRole('link', { name: 'Enviar camada' }).click();
  await page.locator('#campo_arquivo').setInputFiles({ name: 'q.geojson', mimeType: 'application/geo+json', buffer: POLIGONO });
  await page.locator('#enviar').click();
  await page.waitForURL(/\/camadas\/envio\/[0-9a-f-]{36}$/);
  await irDaPreviaParaPublicacao(page);
  await publicar(page, camadaExistente);

  // "Enviar nova versão" pela linha publicada: a camada existente e o nome dela nascem escolhidos.
  await page.goto(urlEstudo(fazendaId, estudo1Id));
  await linha(page, 'POL').getByRole('link', { name: 'Enviar nova versão' }).click();
  await page.locator('#campo_nome_camada').fill(nomeDoEnvio);
  await page.locator('#campo_arquivo').setInputFiles({ name: 'q2.geojson', mimeType: 'application/geo+json', buffer: POLIGONO });
  await page.locator('#enviar').click();
  await page.waitForURL(/\/camadas\/envio\/[0-9a-f-]{36}$/);
  await irDaPreviaParaPublicacao(page);
  await expect(page.locator('#campo_camada_id option:checked')).toHaveText(camadaExistente);
  await expect(page.locator('#campo_nome')).toHaveValue(camadaExistente);

  // Nova camada devolve o nome digitado no envio, não o nome da camada antiga.
  await page.locator('#campo_camada_id').selectOption({ label: 'Nova camada' });
  await expect(page.locator('#campo_nome')).toHaveValue(nomeDoEnvio);

  // Outra camada existente preenche o nome dela; voltar a Nova camada devolve o nome da pessoa.
  await page.locator('#campo_camada_id').selectOption({ label: camadaExistente });
  await expect(page.locator('#campo_nome')).toHaveValue(camadaExistente);

  // Camada escolhida à mão continua quando a camada esperada vira uma sem camada própria (OUT) e em "Não prevista".
  await page.locator('#campo_camada_esperada').selectOption({ label: 'OUT · Outra camada' });
  await expect(page.locator('#campo_camada_id option:checked')).toHaveText(camadaExistente);
  await expect(page.locator('#campo_nome')).toHaveValue(camadaExistente);
  await page.locator('#campo_camada_esperada').selectOption({ label: 'Não prevista' });
  await expect(page.locator('#campo_camada_id option:checked')).toHaveText(camadaExistente);
  await expect(page.locator('#campo_nome')).toHaveValue(camadaExistente);

  // "Nova camada" à mão devolve o nome da pessoa; o texto digitado é guardado e devolvido depois da ida e volta.
  await page.locator('#campo_camada_id').selectOption({ label: 'Nova camada' });
  await expect(page.locator('#campo_nome')).toHaveValue(nomeDoEnvio);
  await page.locator('#campo_nome').fill(nomeManual);
  await page.locator('#campo_camada_id').selectOption({ label: camadaExistente });
  await expect(page.locator('#campo_nome')).toHaveValue(camadaExistente);
  await page.locator('#campo_camada_id').selectOption({ label: 'Nova camada' });
  await expect(page.locator('#campo_nome')).toHaveValue(nomeManual);

  // Trocar o estudo também devolve o nome da pessoa, sem só limpar a escolha.
  await page.locator('#campo_camada_id').selectOption({ label: camadaExistente });
  await page.locator('#campo_estudo_id').selectOption({ label: estudo2 });
  await expect(page.locator('#campo_nome')).toHaveValue(nomeManual);
  await expect(page.locator('#campo_camada_id option:checked')).toHaveText('Nova camada');

  // Publica com o nome da pessoa: não é recusado por nome repetido nem cria camada com nome enganoso.
  await page.locator('#campo_origem').fill('Levantamento sintético do navegador');
  await page.locator('#campo_sistema_confirmado').check();
  await page.getByRole('button', { name: 'Publicar camada' }).click();
  await expect(page.locator('#publicacao-final')).toContainText('Camada publicada');
  await expect(page.locator('#final-nome')).toHaveText(nomeManual);
});

test('m. Nome, estado e ação cabem na tabela em 320 px; o raster vira selo de informação', async ({ page }, informacoes) => {
  const { tipo, fazendaId, estudo, estudoId } = await prepararEstudo(page, informacoes, 'M com nome longo', [
    { sigla: 'POL', nome: 'Polígono obrigatório com nome longo para a tabela', geometrias: ['Polígono'], obrigatoriedade: 'Obrigatória', cadastro: 1, desenho: 1 },
    { sigla: 'QUA', nome: 'Quando aplicável com nome longo para a tabela', geometrias: ['Polígono'], obrigatoriedade: 'Quando aplicável', cadastro: 2, desenho: 2 },
    { sigla: 'RAS', nome: 'Raster opcional com nome longo para a tabela', geometrias: ['Raster'], obrigatoriedade: 'Opcional', cadastro: 3, desenho: 3 },
  ]);

  await page.goto(urlTipos());
  await conferirTela(page);
  await conferirTabelaSemRolagem(page, 'Tipos de estudo', linha(page, 'Tipo M').getByRole('link', { name: /Arquivar o tipo/ }));
  await page.getByRole('table', { name: 'Tipos de estudo', exact: true }).getByRole('link', { name: tipo, exact: true }).click();
  await expect(page.getByRole('heading', { name: tipo, level: 1 })).toBeVisible();
  await conferirTela(page);
  await conferirTabelaSemRolagem(page, 'Camadas esperadas do tipo', linha(page, 'POL').getByRole('link', { name: /Editar/ }));

  await page.goto(urlFazenda(fazendaId));
  await conferirTela(page);
  await conferirTabelaSemRolagem(page, 'Estudos da fazenda', linha(page, estudo).getByRole('link', { name: /Arquivar o estudo/ }));

  await page.goto(urlEstudo(fazendaId, estudoId));
  await conferirTela(page);
  await expect(linha(page, 'POL').getByText('Faltando', { exact: true })).toBeVisible();
  await expect(linha(page, 'RAS').getByText('raster ainda não aceito', { exact: true })).toBeVisible();
  await expect(linha(page, 'RAS').locator('.ag-selo[data-tom="info"]')).toBeVisible();
  await conferirTabelaSemRolagem(page, 'Checklist das camadas esperadas', linha(page, 'POL').getByRole('link', { name: /Enviar camada/ }));
});

// --- k. Janela do estudo com revisão em análise (spec 015, R10, R12; T5.2 e T6.1) ---

test('k. Janela do estudo mostra a revisão em análise, a marca no checklist e os atalhos para revisão e histórico', async ({ page }, informacoes) => {
  const { fazendaId, estudoId } = await prepararEstudo(page, informacoes, 'K', [
    { sigla: 'POL', nome: 'Polígono obrigatório', geometrias: ['Polígono'], obrigatoriedade: 'Obrigatória', cadastro: 1, desenho: 1 },
  ]);
  const envioId = await enviarArquivo(page, fazendaId, POLIGONO);
  await irDaPreviaParaPublicacao(page);
  // A camada é publicada na camada esperada POL: a linha do checklist passa a "Publicada" com a marca "em análise".
  await page.locator('#campo_camada_esperada').selectOption({ label: 'POL · Polígono obrigatório' });
  await publicar(page, nomeUnico('Camada K', informacoes));

  await page.goto(urlEstudo(fazendaId, estudoId));
  // Selo da revisão em análise e os dois atalhos, além do link de abrir a revisão.
  await expect(page.getByText('Em análise', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('link', { name: 'Ver revisão em análise' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Aprovar revisão' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'abrir revisão' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Histórico' })).toBeVisible();
  // O checklist mostra a camada publicada com a marca "em análise".
  const linhaPublicada = linha(page, 'POL');
  await expect(linhaPublicada.getByText('Publicada', { exact: true })).toBeVisible();
  await expect(linhaPublicada.getByText('em análise', { exact: true })).toBeVisible();
  await conferirTela(page);

  // O botão Histórico leva à lista de revisões, com a revisão em análise.
  await page.getByRole('link', { name: 'Histórico' }).click();
  await expect(page.getByRole('heading', { name: 'Histórico do estudo', level: 1 })).toBeVisible();
  await expect(page.getByRole('table', { name: 'Revisões do estudo' }).getByRole('row', { name: /Revisão 1/ })).toContainText('Em análise');
  await conferirTela(page);

  // O atalho da janela abre a revisão.
  await page.goto(urlEstudo(fazendaId, estudoId));
  await page.getByRole('link', { name: 'Ver revisão em análise' }).click();
  await expect(page.getByRole('heading', { name: 'Revisão 1', level: 1 })).toBeVisible();
  await conferirTela(page);
});

// --- Anexos na janela do estudo e da revisão da A3 (016 T7.1; R7, R8, R23; telas §2; decisão 24) ---
// O seed da A3 traz o estudo com a revisão 1 vigente (com o anexo "Anexo da revisão vigente") e a 2 em análise (com
// "Anexo da revisão em análise"). Os testes chegam a elas pela interface (Histórico), sem id escrito no teste.

const arquivoAnexo = (rotulo) => ({
  name: `${rotulo}-${Date.now()}.pdf`,
  mimeType: 'application/pdf',
  buffer: Buffer.from('%PDF-1.4\n% sintetico\n'),
});
const linhaDoAnexoEstudo = (pagina, trecho) => pagina.getByRole('table', { name: 'Anexos', exact: true }).locator('tbody tr').filter({ hasText: trecho });

// Janela do estudo da A3 e, pelo Histórico, a revisão `numero`. Devolve a URL da revisão (com o id dela).
async function abrirRevisaoDaA3(pagina, numero) {
  EMPRESA = dados.empresa_a;
  await entrar(pagina, dados.administradora_a.cpf);
  await pagina.goto(urlFazenda(dados.fazendas_a[2]));
  await pagina.getByRole('link', { name: 'Estudo sintético', exact: true }).click();
  await expect(pagina.getByRole('heading', { name: 'Estudo sintético', level: 1, exact: true })).toBeVisible();
  await pagina.getByRole('link', { name: 'Histórico', exact: true }).click();
  await expect(pagina.getByRole('heading', { name: 'Histórico do estudo', level: 1 })).toBeVisible();
  await pagina.getByRole('table', { name: 'Revisões do estudo' })
    .getByRole('row', { name: new RegExp(`Revisão ${numero}\\b`) }).getByRole('link').first().click();
  await expect(pagina.getByRole('heading', { name: `Revisão ${numero}`, level: 1 })).toBeVisible();
  return pagina.url();
}

// A cota da A3 (1 byte, seed) está abaixo do uso: o envio da revisão abre o formulário e é bloqueado na hora de enviar (R25).
test('anexos da revisão em análise da A3: a lista traz o anexo com selo "em análise" e o envio abre, mas a cota bloqueia (R8, R25; telas §2)', async ({ page }) => {
  await abrirRevisaoDaA3(page, 2);
  const linha = linhaDoAnexoEstudo(page, 'Anexo da revisão em análise');
  await expect(linha.getByText('em análise', { exact: true }).filter({ visible: true })).toBeVisible();
  await expect(linha.getByRole('link', { name: 'Baixar', exact: true })).toHaveAttribute('download', '');

  await page.getByRole('link', { name: 'Enviar anexo', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Enviar anexo', level: 1 })).toBeVisible();
  await page.getByLabel('Categoria do documento').selectOption({ label: 'Categoria sintética' });
  await page.getByLabel('Categoria do dado').selectOption({ label: 'Dado sintético' });
  await page.locator('#arquivo').setInputFiles(arquivoAnexo('revisao-em-analise'));
  await page.locator('#enviar-anexo').click();
  await expect(page.getByRole('alert')).toContainText('Cota de armazenamento da fazenda excedida');
  await expect(page.getByText('Anexo enviado.')).toHaveCount(0);
  await conferirTela(page);
});

test('anexo da revisão vigente da A3 é baixável e não tem o selo "em análise" (R9, R8; telas §2)', async ({ page }) => {
  await abrirRevisaoDaA3(page, 1);
  const linha = linhaDoAnexoEstudo(page, 'Anexo da revisão vigente');
  await expect(linha.getByRole('link', { name: 'Baixar', exact: true })).toHaveAttribute('href', `/anexos/${dados.documentos.vigente_a3}/baixar`);
  await expect(linha.getByText('em análise', { exact: true })).toHaveCount(0);
  // Sem seguir o redirecionamento: a rota local responde 302 para o adaptador em memória (o download não sai da máquina de teste).
  const resposta = await page.request.get(`/anexos/${dados.documentos.vigente_a3}/baixar`, { maxRedirects: 0 });
  expect(resposta.status()).toBe(302);
  expect(resposta.headers().location).toMatch(/^https:\/\/falso\.invalido\//);
  await conferirTela(page);
});

// Decisão 24 (2026-12-06): estudo arquivado segue consultável e editável nos anexos (envio, arquivar, validade, eliminar), com as
// permissões de sempre; a vigência da revisão não muda. Arquivar o estudo não bloqueia anexo nem mostra aviso de bloqueio.
test('estudo arquivado segue consultável e editável nos anexos, sem 404 e sem aviso de bloqueio (decisão 24)', async ({ page }, informacoes) => {
  EMPRESA = dados.empresa_a;
  await entrar(page, dados.administradora_a.cpf);
  const fazendaId = dados.fazendas_a[1];
  const estudoId = await criarEstudo(page, urlFazenda(fazendaId), nomeUnico('Estudo arquivado anexos', informacoes), 'Tema sintético');

  await page.goto(urlEstudo(fazendaId, estudoId));
  await page.getByRole('link', { name: 'Enviar anexo', exact: true }).click();
  const arquivo = arquivoAnexo('estudo-arquivado');
  await page.getByLabel('Categoria do documento').selectOption({ label: 'Categoria sintética' });
  await page.getByLabel('Categoria do dado').selectOption({ label: 'Dado sintético' });
  await page.locator('#arquivo').setInputFiles(arquivo);
  await page.locator('#enviar-anexo').click();
  await expect(page.getByText('Anexo enviado.')).toBeVisible();

  await page.goto(urlEstudoArquivar(fazendaId, estudoId));
  await page.getByRole('button', { name: 'Arquivar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Estudos da fazenda', level: 2 })).toBeVisible();

  // Arquivado: a janela abre sem 404, o anexo segue com Baixar e Editar validade, e não há aviso de bloqueio.
  const resposta = await page.goto(urlEstudo(fazendaId, estudoId));
  expect(resposta.status()).toBe(200);
  await expect(page.getByText('Estudo arquivado', { exact: true })).toBeVisible();
  let linha = linhaDoAnexoEstudo(page, arquivo.name);
  await expect(linha.getByRole('link', { name: 'Baixar', exact: true })).toBeVisible();
  await expect(linha.getByRole('link', { name: 'Editar validade', exact: true })).toBeVisible();
  await expect(page.getByText(/bloquead|Cota de armazenamento/)).toHaveCount(0);

  // Editar validade no estudo arquivado: salva, sem bloqueio.
  await linha.getByRole('link', { name: 'Editar validade', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Validade do anexo', level: 1 })).toBeVisible();
  await page.locator('#validade_em').fill(new Date(Date.now() + 365 * 86400000).toISOString().slice(0, 10));
  await page.getByRole('button', { name: 'Salvar validade', exact: true }).click();
  await expect(page.getByText('Validade salva.')).toBeVisible();

  // Arquivar o anexo dentro do estudo arquivado: o selo "Arquivado" aparece na linha.
  await page.goto(urlEstudo(fazendaId, estudoId));
  linha = linhaDoAnexoEstudo(page, arquivo.name);
  await linha.getByRole('link', { name: 'Arquivar', exact: true }).click();
  await page.getByRole('button', { name: 'Arquivar', exact: true }).click();
  await expect(page.getByText('Anexo arquivado.')).toBeVisible();
  await page.goto(urlEstudo(fazendaId, estudoId));
  await expect(linhaDoAnexoEstudo(page, arquivo.name).getByText('Arquivado', { exact: true }).filter({ visible: true })).toBeVisible();
  await conferirTela(page);
});

test('URL direta de anexo da revisão da A3: sem_acesso recebe 404 na lista, na ficha, no download, na eliminação e no envio (R7, R23)', async ({ browser, page }) => {
  // A administradora chega à revisão pela interface; o link "Enviar anexo" dela traz o id da revisão para a URL de envio.
  const urlRevisao = new URL(await abrirRevisaoDaA3(page, 2)).pathname;
  const urlEnvioRevisao = await page.getByRole('link', { name: 'Enviar anexo', exact: true }).getAttribute('href');
  expect(urlEnvioRevisao, 'envio da revisão sem id').toMatch(/\/revisao\/\d+\/documentos$/);

  const contexto = await novoContexto(browser);
  try {
    const pagina = await contexto.newPage();
    await entrar(pagina, dados.sem_acesso.cpf);
    for (const caminho of [
      urlRevisao,
      urlEnvioRevisao,
      `/anexos/${dados.documentos.em_analise_a3}`,
      `/anexos/${dados.documentos.em_analise_a3}/baixar`,
      `/anexos/${dados.documentos.vigente_a3}/baixar`,
      `/anexos/${dados.documentos.vigente_a3}/eliminar`,
    ]) {
      await conferirRotaNegada(pagina, caminho);
    }
  } finally {
    await contexto.close();
  }
});
