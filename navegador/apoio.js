'use strict';
// Auxiliares dos testes de navegador. Os dados vêm de `navegador/dados.json`, gerado por
// `manage.py popular_sintetico` (dado inventado; o arquivo não é versionado).
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const { violacoes, TAMANHO_DO_ALVO } = require('./axe.js');

// Leitura preguiçosa: o teste do próprio auxiliar (`apoio.test.js`) roda no job de testes, que não tem `dados.json`.
let memoria;
function lerDados() {
  memoria ??= JSON.parse(fs.readFileSync(path.join(__dirname, 'dados.json'), 'utf8'));
  return memoria;
}

// Cada projeto (tamanho de tela) usa as próprias pessoas: os testes aceitam convite, trocam senha e erram a senha.
// O nome do projeto começa pelo da turma; projeto sem turma é erro, não cai numa turma por padrão.
function turmaDe(informacoesDoTeste, dados = lerDados()) {
  const nomeDoProjeto = informacoesDoTeste.project.name;
  const turma = Object.keys(dados.turmas).find((nome) => nomeDoProjeto.startsWith(nome));
  if (turma === undefined) throw new Error(`projeto "${nomeDoProjeto}" sem turma em dados.json: ${Object.keys(dados.turmas)}`);
  return dados.turmas[turma];
}

async function entrar(pagina, cpf, senha = lerDados().senha) {
  await pagina.goto('/entrar');
  await pagina.getByLabel('CPF', { exact: true }).fill(cpf);
  await pagina.getByLabel('Senha', { exact: true }).fill(senha);
  await pagina.getByRole('button', { name: 'Entrar' }).click();
}

async function semRolagemHorizontal(pagina) {
  const cabe = await pagina.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  expect(cabe, 'a página rola na horizontal').toBe(true);
}

// Texto de dado longo (nome de empresa, fazenda ou camada, sintético): tem trecho sem espaço, que só quebra com `overflow-wrap`.
const TEXTO_LONGO = 'Empresa Inventada A com um nome bem maior que o painel comporta, incluindo Trecho-Sem-Espacos-Para-Forcar-Quebra';

// Botão com texto de dado não estoura a própria caixa: o texto quebra e o botão cresce em altura (scrollWidth <= clientWidth).
// `minimo` é o min-height calculado do próprio botão (44 px abaixo de 64rem, `--h` acima), não um número fixo.
async function caberNoBotao(botao) {
  const medida = await botao.evaluate((b) => ({
    rolagem: b.scrollWidth,
    largura: b.clientWidth,
    altura: b.getBoundingClientRect().height,
    minimo: Number.parseFloat(getComputedStyle(b).minHeight),
  }));
  expect(medida.rolagem, 'texto do botão estoura a largura').toBeLessThanOrEqual(medida.largura);
  return medida;
}

async function acessivel(pagina) {
  expect(await violacoes(pagina), 'violações do axe (WCAG 2.2 AA)').toEqual([]);
}

// Menu "Mais ações" aberto cobre alvos da página (ver axe.js, TAMANHO_DO_ALVO): a página passa com todas as regras
// menos target-size; o próprio menu aberto (só a lista, não os "..." das outras linhas) passa com todas as regras,
// inclusive target-size dos seus itens. Medido (2026-11-27, 320 px): o "..." da linha 2 saía coberto pela lista da linha 1.
async function acessivelComMenuAberto(pagina) {
  expect(await violacoes(pagina, { desligar: [TAMANHO_DO_ALVO] }), 'violações do axe com o menu aberto, sem target-size da página').toEqual([]);
  expect(await violacoes(pagina, { dentroDe: '.ag-mais-acoes[open] > .ag-mais-acoes-lista' }), 'violações do axe nos itens do menu aberto (target-size incluso)').toEqual([]);
}

// CPF com dígitos verificadores corretos, a partir de um número base inventado (o cadastro recusa CPF inválido).
function cpfSintetico(base) {
  const digitos = String(base).padStart(9, '0').split('').map(Number);
  for (const peso of [10, 11]) {
    const soma = digitos.reduce((total, digito, indice) => total + digito * (peso - indice), 0);
    digitos.push(((soma * 10) % 11) % 10);
  }
  return digitos.join('');
}

// Em tela estreita o menu começa recolhido e o botão Menu o abre.
async function abrirMenu(pagina) {
  const botao = pagina.getByRole('button', { name: 'Menu' });
  if ((await botao.isVisible()) && (await botao.getAttribute('aria-expanded')) === 'false') await botao.click();
}

// Rede externa (spec 004 R16): `true` quando a URL não é do próprio app. `data:` e `blob:` não saem do navegador.
function ehExterna(url, base) {
  const alvo = new URL(url);
  if (alvo.protocol === 'data:' || alvo.protocol === 'blob:' || alvo.protocol === 'about:') return false;
  return alvo.host !== new URL(base).host;
}

// Registra cada requisição da página; devolve a lista (viva) das externas. Quem chama confere que ficou vazia.
function observarRequisicoesExternas(pagina, base) {
  const externas = [];
  pagina.on('request', (requisicao) => {
    if (ehExterna(requisicao.url(), base)) externas.push(requisicao.url());
  });
  return externas;
}

// Ponto de referência do dado sintético (camadas_sinteticas.py); os testes de mapa e de fundo tocam em torno dele.
const [LON0, LAT0] = [-48.30, -10.75];

// Roda `funcao(mapa, argumento)` dentro da página, com o mapa do elemento `[data-mapa]`.
const noMapa = (pagina, funcao, argumento) => pagina.evaluate(`(${funcao})(document.querySelector('[data-mapa]').mapa, ${JSON.stringify(argumento ?? null)})`);

// O mapa pode estar reenquadrando ou carregando fonte: tocar ou ler o estilo só depois de `loaded()`.
async function esperarOcioso(pagina) {
  await pagina.waitForFunction(() => {
    const mapa = document.querySelector('[data-mapa]').mapa;
    return mapa && mapa.loaded() && !mapa.isMoving();
  });
}

// Clica na tela no ponto [lon, lat] do mapa.
async function tocar(pagina, [lon, lat]) {
  // O mapa fica 120 px abaixo do topo sticky (56 px): sem essa folga, em 320 px o toque cai no topo e não chega ao mapa.
  await pagina.evaluate(() => { const topo = document.querySelector('[data-mapa]').getBoundingClientRect().top; window.scrollBy(0, topo - 120); });
  await esperarOcioso(pagina);
  const alvo = await pagina.evaluate(([x, y]) => {
    const elemento = document.querySelector('[data-mapa]');
    const ponto = elemento.mapa.project([x, y]);
    const caixa = elemento.getBoundingClientRect();
    return { x: caixa.left + ponto.x, y: caixa.top + ponto.y };
  }, [lon, lat]);
  await pagina.mouse.click(alvo.x, alvo.y);
  // O toque pode mover a vista (abaixo de 48 rem a folha centraliza o ponto tocado): espera a vista assentar antes do próximo passo, senão
  // um `jumpTo` do teste roda no meio da animação e a animação o desfaz.
  await esperarOcioso(pagina);
}

// Cenário de estudo, revisão e histórico (spec 015). Ficava copiado em `revisao.spec.js`, `historico.spec.js` e
// `estudos.spec.js`; a duplicação reprovava o Quality Gate do SonarQube Cloud na PR #130 (17,9% em código novo, limite
// 3%). Uma definição só, parametrizada pela URL de cada arquivo.
function nomeUnico(prefixo, informacoes) {
  return `${prefixo} ${informacoes.project.name} ${Date.now()}`;
}

async function capturar(pagina, nome) {
  const diretorio = process.env.PHATI_CAPTURAS_DIR || test.info().outputPath('capturas');
  fs.mkdirSync(diretorio, { recursive: true });
  await pagina.screenshot({ path: path.join(diretorio, `${nome}-${test.info().project.name}.png`), fullPage: true });
}

async function conferirTela(pagina) {
  await semRolagemHorizontal(pagina);
  await acessivel(pagina);
}

const PISO_DE_MOVIMENTO_MS = 0.01;

// Elementos cuja transição ou animação passa do piso de movimento (ms). Sem `reduce`, há pelo menos um botão com
// transição; com `reduce`, nenhum elemento pode passar do piso. Traz a classe e as durações para o diagnóstico.
async function movimentoAcimaDoPiso(pagina, piso = PISO_DE_MOVIMENTO_MS) {
  return pagina.evaluate((limite) => {
    const emMilissegundos = (duracao) => {
      const numero = Number.parseFloat(duracao);
      if (!Number.isFinite(numero)) return 0;
      const fator = duracao.trim().endsWith('ms') ? 1 : 1000;
      return numero * fator;
    };
    const achados = [];
    for (const elemento of document.querySelectorAll('*')) {
      const estilo = getComputedStyle(elemento);
      const duracoes = [...estilo.transitionDuration.split(','), ...estilo.animationDuration.split(',')].map(emMilissegundos);
      if (duracoes.some((duracao) => duracao > limite)) {
        achados.push(`${elemento.tagName.toLowerCase()}.${String(elemento.className).split(' ')[0] || ''}: ${duracoes.join('ms,')}ms`);
      }
    }
    return achados;
  }, piso);
}

async function criarTipo(pagina, urlTipos, nome, descricao) {
  await pagina.goto(urlTipos);
  await pagina.getByRole('link', { name: 'Criar tipo de estudo' }).click();
  await expect(pagina.getByRole('heading', { name: 'Novo tipo de estudo', level: 1 })).toBeVisible();
  await pagina.getByLabel('Nome do tipo').fill(nome);
  await pagina.getByLabel('Descrição').fill(descricao);
  await pagina.getByRole('button', { name: 'Criar tipo' }).click();
  await expect(pagina.getByRole('heading', { name: nome, level: 1, exact: true })).toBeVisible();
}

async function criarFazenda(pagina, urlEmpresa, nome) {
  await pagina.goto(urlEmpresa);
  await pagina.locator('summary[aria-label="Mais ações"]').click();
  await pagina.locator('.ag-mais-acoes-lista').getByRole('link', { name: 'Cadastrar fazenda' }).click();
  await pagina.getByLabel('Nome da fazenda').fill(nome);
  await pagina.getByRole('button', { name: 'Cadastrar fazenda' }).click();
  await expect(pagina.getByRole('heading', { name: nome, level: 1, exact: true })).toBeVisible();
  return pagina.url().match(/fazenda\/(\d+)\//)[1];
}

async function criarEstudo(pagina, urlFazenda, nome, tipo) {
  await pagina.goto(urlFazenda);
  await pagina.getByRole('link', { name: 'Novo estudo' }).click();
  await expect(pagina.getByRole('heading', { name: 'Novo estudo', level: 1 })).toBeVisible();
  await pagina.getByLabel('Nome do estudo').fill(nome);
  await pagina.getByLabel('Tipo de estudo').selectOption({ label: tipo });
  await pagina.getByRole('button', { name: 'Criar estudo' }).click();
  await expect(pagina.getByRole('heading', { name: nome, level: 1, exact: true })).toBeVisible();
  return pagina.url().match(/estudo\/(\d+)(?:\?|$)/)[1];
}

async function definirSenha(pagina, cpf, temporaria, senha) {
  await pagina.context().clearCookies();
  await entrar(pagina, cpf, temporaria);
  await expect(pagina.getByRole('heading', { name: 'Trocar senha', level: 1 })).toBeVisible();
  await pagina.getByLabel('Senha atual').fill(temporaria);
  await pagina.getByLabel('Senha nova', { exact: true }).fill(senha);
  await pagina.getByLabel('Repita a senha nova').fill(senha);
  await pagina.getByRole('button', { name: 'Salvar senha' }).click();
  await expect(pagina.getByText(/Senha alterada/)).toBeVisible();
}

async function criarEmpresaComAdministrador(pagina, { nomeEmpresa, nomeAdministrador, email, cpf, prefixoSenha }) {
  await entrar(pagina, lerDados().plataforma.cpf);
  await pagina.goto('/empresas/nova');
  await pagina.getByLabel('Nome da empresa').fill(nomeEmpresa);
  await pagina.getByLabel('Nome do primeiro Administrador').fill(nomeAdministrador);
  await pagina.getByLabel('E-mail do Administrador').fill(email);
  await pagina.getByLabel('CPF do Administrador').fill(cpf);
  await pagina.getByRole('button', { name: 'Criar empresa' }).click();
  const temporaria = (await pagina.locator('strong.ag-mono').textContent()).trim();
  await pagina.getByRole('link', { name: 'Abrir a empresa' }).click();
  const empresaId = pagina.url().match(/empresa\/(\d+)\//)[1];
  const senha = `${prefixoSenha}-${crypto.randomBytes(12).toString('hex')}`;
  await definirSenha(pagina, cpf, temporaria, senha);
  return { empresaId, admin: { cpf, senha } };
}

// Contexto extra com a base e o viewport do projeto corrente: o celular 320×568 vale também para a segunda sessão.
async function novoContexto(browser) {
  const { baseURL, viewport } = test.info().project.use;
  return browser.newContext({ baseURL, viewport });
}

// Base comum das specs de revisão e histórico (spec 015): empresa, primeiro Administrador, sessão e tipo de estudo.
// Ficava copiada no `beforeAll` das duas specs; o SonarQube Cloud reprovou a duplicação na PR #130 (4,4% em código
// novo, limite 3%). `rotulo` nomeia empresa, pessoa, e-mail e tipo; `prefixoSenha` distingue a senha gerada.
async function prepararEmpresaComTipo(browser, informacoes, { rotulo, prefixoSenha, descricaoDoTipo }) {
  const baseURL = process.env.PHATI_URL_NAVEGADOR || 'http://127.0.0.1:8080';
  const contexto = await browser.newContext({ baseURL, viewport: informacoes.project.use.viewport });
  const pagina = await contexto.newPage();
  const projeto = informacoes.project.name;
  // CPF aleatório de 9 dígitos, por projeto: o cadastro recusa CPF repetido entre as rodadas.
  const cpf = cpfSintetico(crypto.randomInt(100000000, 900000000));
  const criada = await criarEmpresaComAdministrador(pagina, {
    nomeEmpresa: `Empresa ${rotulo} ${projeto} ${Date.now()}`,
    nomeAdministrador: `Administrador ${rotulo}`,
    email: `${rotulo.toLowerCase()}-${projeto}-${Date.now()}@exemplo.test`,
    cpf,
    prefixoSenha,
  });
  await entrar(pagina, criada.admin.cpf, criada.admin.senha);
  const tipo = `Tipo ${rotulo} ${projeto} ${Date.now()}`;
  await criarTipo(pagina, `/empresa/${criada.empresaId}/tipos-de-estudo/`, tipo, descricaoDoTipo);
  return { contexto, pagina, empresaId: Number(criada.empresaId), admin: criada.admin, tipo };
}

// Acesso negado por URL direta: 404 e sem texto técnico no corpo de CADA resposta (PR #130, Sourcery, média: a espera
// depois do laço só olhava a última URL e deixava passar vazamento nas anteriores).
async function conferirRotaNegada(pagina, caminho) {
  const resposta = await pagina.goto(caminho);
  expect(resposta.status(), caminho).toBe(404);
  expect(await resposta.text(), `texto técnico em ${caminho}`).not.toContain('object (');
}

module.exports = {
  LON0,
  LAT0,
  novoContexto,
  noMapa,
  esperarOcioso,
  tocar,
  ehExterna,
  observarRequisicoesExternas,
  get dados() {
    return lerDados();
  },
  turmaDe,
  entrar,
  semRolagemHorizontal,
  acessivel,
  acessivelComMenuAberto,
  caberNoBotao,
  TEXTO_LONGO,
  abrirMenu,
  cpfSintetico,
  nomeUnico,
  capturar,
  conferirTela,
  movimentoAcimaDoPiso,
  criarTipo,
  criarFazenda,
  criarEstudo,
  definirSenha,
  criarEmpresaComAdministrador,
  prepararEmpresaComTipo,
  conferirRotaNegada,
};
