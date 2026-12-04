'use strict';
// Estudos por fazenda e dicionário de camadas (spec 014, fase 4; R1 a R12, A1 a A9).
//
// Tudo pela interface e sem mock de rede: os tipos, as camadas esperadas, as fazendas, os estudos, os envios e as
// publicações saem das telas reais. Cada teste cria os próprios dados com o nome do projeto e a hora, porque os dois
// tamanhos (computador 1280×720 e celular 320×568) usam o mesmo banco e não podem casar nome com a rodada anterior. A
// fazenda A1 nunca recebe estudo: `camadas.spec.js` depende dela vazia.
const { test, expect } = require('@playwright/test');
const {
  dados, turmaDe, entrar, semRolagemHorizontal, acessivel, abrirMenu, cpfSintetico,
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

// Duração que o pacote AgriOn usa como zero em `prefers-reduced-motion: reduce` (`agrion/styles/base.css`: 0.01ms).
// Só movimento acima desse piso conta como movimento para a pessoa que pediu menos animação.
const PISO_DE_MOVIMENTO_MS = 0.01;

function nomeUnico(prefixo, informacoes) {
  return `${prefixo} ${informacoes.project.name} ${Date.now()}`;
}

async function conferirTela(pagina) {
  await semRolagemHorizontal(pagina);
  await acessivel(pagina);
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

async function criarFazenda(pagina, nome) {
  await pagina.goto(urlEmpresa());
  await pagina.locator('summary[aria-label="Mais ações"]').click();
  await pagina.locator('.ag-mais-acoes-lista').getByRole('link', { name: 'Cadastrar fazenda' }).click();
  await pagina.getByLabel('Nome da fazenda').fill(nome);
  await pagina.getByRole('button', { name: 'Cadastrar fazenda' }).click();
  await expect(pagina.getByRole('heading', { name: nome, level: 1, exact: true })).toBeVisible();
  return pagina.url().match(/fazenda\/(\d+)\//)[1];
}

async function criarEstudo(pagina, fazendaId, nome, tipoNome) {
  await pagina.goto(urlFazenda(fazendaId));
  await pagina.getByRole('link', { name: 'Novo estudo' }).click();
  await expect(pagina.getByRole('heading', { name: 'Novo estudo', level: 1 })).toBeVisible();
  await pagina.getByLabel('Nome do estudo').fill(nome);
  await pagina.getByLabel('Tipo de estudo').selectOption({ label: tipoNome });
  await pagina.getByRole('button', { name: 'Criar estudo' }).click();
  await expect(pagina.getByRole('heading', { name: nome, level: 1, exact: true })).toBeVisible();
  return pagina.url().match(/estudo\/(\d+)(?:\?|$)/)[1];
}

// Login do Administrador sintético e cenário básico do teste: tipo com camadas, fazenda e estudo. O prefixo entra nos
// nomes únicos; o nome do projeto e a hora já separam as rodadas e os dois tamanhos.
async function prepararEstudo(pagina, informacoes, prefixo, camadas) {
  EMPRESA = EMPRESA_TESTE;
  await entrar(pagina, ADMIN_TESTE.cpf, ADMIN_TESTE.senha);
  const tipo = nomeUnico(`Tipo ${prefixo}`, informacoes);
  const tipoId = await criarTipoComCamadas(pagina, tipo, camadas);
  const fazendaId = await criarFazenda(pagina, nomeUnico(`Fazenda ${prefixo}`, informacoes));
  const estudo = nomeUnico(`Estudo ${prefixo}`, informacoes);
  const estudoId = await criarEstudo(pagina, fazendaId, estudo, tipo);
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

// Elementos cuja transição ou animação passa do piso de movimento (ms). Sem `reduce`, há pelo menos um botão com
// transição; com `reduce`, nenhum elemento pode passar do piso.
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
      if (duracoes.some((duracao) => duracao > piso)) {
        achados.push(`${elemento.tagName.toLowerCase()}.${String(elemento.className).split(' ')[0] || ''}: ${duracoes.join('ms,')}ms`);
      }
    }
    return achados;
  }, PISO_DE_MOVIMENTO_MS);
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
  const contexto = await browser.newContext({ baseURL });
  const pagina = await contexto.newPage();
  const base = 100000000 + (Date.now() % 700000000) + (testInfo.project.name.startsWith('celular') ? 50000000 : 0) + Math.floor(Math.random() * 1000);
  const cpf = cpfSintetico(base);
  // Sem nome, e-mail, CPF ou nome do produto (a política de senha recusa): só um prefixo e bytes aleatórios.
  const senha = `T41-${require('node:crypto').randomBytes(12).toString('hex')}`;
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
  const fazendaId = await criarFazenda(page, fazenda);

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
  await criarEstudo(page, fazendaId, primeiro, 'Uso e Ocupação do Solo');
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
  const fazendaId = await criarFazenda(page, nomeUnico('Fazenda C', informacoes));
  const primeiro = nomeUnico('Estudo C um', informacoes);
  const segundo = nomeUnico('Estudo C dois', informacoes);
  const estudoId = await criarEstudo(page, fazendaId, primeiro, tipo);
  await criarEstudo(page, fazendaId, segundo, tipo);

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
  const estudoId = await criarEstudo(page, FAZENDA_A2, nomeUnico('Estudo H', informacoes), 'Uso e Ocupação do Solo');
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
  const fazendaId = await criarFazenda(page, nomeUnico('Fazenda L', informacoes));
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
  const avisos = page.locator('.ag-conteudo > .ag-aviso');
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
  await criarEstudo(page, fazendaId, estudo2, tipo);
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
