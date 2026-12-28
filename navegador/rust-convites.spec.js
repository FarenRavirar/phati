const { test, expect } = require('@playwright/test');
const path = require('path');
const { violacoes } = require('./axe');

// Convites da Fase 2 da 021 contra a pilha Rust real (axum + PostgreSQL), sem API simulada: Início ("Convites para você")
// e /pessoas/convites/ (Convites pendentes). Dado sintético, semeado por navegador/rust-convites-seed.sql antes do spec.
// Cada uso (aceitar, recusar, cancelar, reenviar) tem convite próprio por projeto: o de computador usa a primeira letra
// e o de celular a segunda, então os dois projetos rodam contra o mesmo banco sem um tirar o dado do outro.
// A conta de login é própria deste spec (ver CPF abaixo), para o aceite não mexer no seletor dos outros rust-*.spec.js.

const base = process.env.PHATI_URL_NAVEGADOR;
const SENHA = process.env.PHATI_SENHA_SINTETICA;
// Conta própria deste spec (pessoa 9010 da semente): não é a pessoa de login dos outros rust-*, que não pode ganhar
// empresa nova a cada aceite.
const CPF = '39053344705';
const TELA_LOGIN = '/entrar';
const INICIO = '/'; // Início é a rota "/" (crates/web/src/lib.rs); /inicio/ é casca que o servidor não entrega (404 de propósito).
const CONVITES = '/pessoas/convites/';

test.beforeAll(() => {
  expect(base, 'PHATI_URL_NAVEGADOR').toBeTruthy();
  expect(SENHA, 'PHATI_SENHA_SINTETICA').toBeTruthy();
});

// Par do projeto: computador (1280x720) pega a primeira letra, celular (320x568) a segunda.
function convitePorProjeto(letras) {
  return test.info().project.name.startsWith('celular') ? letras[1] : letras[0];
}

// Aviso de resultado (role status). O Casca também tem um status, então o aviso se acha pelo texto.
function avisoDe(page, texto) {
  return page.getByRole('status').filter({ hasText: texto });
}

// Violação de CSP vai ao console do navegador: a prova é que nenhuma aparece nas telas de convites.
function vigiarCsp(page) {
  const violacoesCsp = [];
  page.on('console', (mensagem) => {
    if (/content security policy|Content-Security-Policy/i.test(mensagem.text())) violacoesCsp.push(mensagem.text());
  });
  return violacoesCsp;
}

async function entrar(page) {
  await page.goto(TELA_LOGIN);
  await page.waitForLoadState('networkidle'); // hidratação antes do submit (antes dela o envio é o POST nativo, sem JS)
  await page.getByLabel('CPF', { exact: true }).fill(CPF);
  await page.getByLabel('Senha', { exact: true }).fill(SENHA);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await page.waitForURL(/\/painel$/);
}

async function semRolagemHorizontal(page) {
  const cabe = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  expect(cabe, 'rolagem horizontal').toBe(true);
}

// Captura opcional para conferir a tela: só grava se PHATI_CAPTURAS_CONVITES apontar para uma pasta existente.
async function capturar(page, nome) {
  const pasta = process.env.PHATI_CAPTURAS_CONVITES;
  if (!pasta) return;
  await page.screenshot({ path: path.join(pasta, `${test.info().project.name}-${nome}.png`), fullPage: true });
}

test('Início mostra só os convites recebidos da pessoa, escapa o nome hostil e não mostra o alheio', async ({ page }) => {
  const cspViolacoes = vigiarCsp(page);
  await entrar(page);
  await page.goto(INICIO);
  await expect(page.getByRole('heading', { name: 'Convites para você' })).toBeVisible();
  // Cargo com <script> sai como texto: o script não roda (window.xssConvite fica indefinida). Este convite nunca é
  // respondido pelos testes, então a linha existe em qualquer projeto e em qualquer ordem de execução.
  await expect(page.getByText('<script>window.xssConvite = true</script>Cargo hostil sintetico')).toBeVisible();
  // Convite de outra pessoa: nem o cargo dele aparece para a pessoa de login.
  await expect(page.getByText('Cargo alheio sintetico')).toHaveCount(0);
  expect(await page.evaluate(() => window.xssConvite)).toBeUndefined();
  expect(cspViolacoes, 'violações de CSP em Início').toEqual([]);
  expect(await violacoes(page), 'violações de acessibilidade em Início').toEqual([]);
  // Respiro: o link "Convites pendentes (n)" não pode encostar no cartão de convites.
  const respiroInicio = await page.evaluate(() => {
    const link = document.querySelector('.link-convites').getBoundingClientRect();
    const cartao = document.querySelector('section.ag-painel').getBoundingClientRect();
    return link.top - cartao.bottom;
  });
  expect(respiroInicio, 'respiro entre o cartão e o link').toBeGreaterThanOrEqual(8);
  await semRolagemHorizontal(page);
  await capturar(page, 'inicio');
});

test('Aceitar um convite mostra o aviso com o nome da empresa e tira o convite da lista', async ({ page }) => {
  const cargo = convitePorProjeto(['Cargo recebido A', 'Cargo recebido B']);
  await entrar(page);
  await page.goto(INICIO);
  const linha = page.locator('li.ag-convite', { hasText: cargo });
  await linha.getByRole('button', { name: 'Aceitar' }).click();
  await expect(avisoDe(page, 'Convite aceito. A Organizacao Convites Recebidos já aparece no seletor.')).toBeVisible();
  await expect(linha).toHaveCount(0);
  // A empresa entrou no escopo da pessoa: /escopo (a mesma API que o seletor lê) devolve o nome dela.
  const escopo = await page.request.get('/escopo');
  expect(escopo.ok()).toBe(true);
  expect(await escopo.text()).toContain('Organizacao Convites Recebidos');
  await semRolagemHorizontal(page);
});

test('Recusar um convite mostra o aviso e tira o convite da lista', async ({ page }) => {
  const cargo = convitePorProjeto(['Cargo recebido C', 'Cargo recebido D']);
  await entrar(page);
  await page.goto(INICIO);
  const linha = page.locator('li.ag-convite', { hasText: cargo });
  await linha.getByRole('button', { name: 'Recusar' }).click();
  await expect(avisoDe(page, 'Convite recusado.')).toBeVisible();
  await expect(linha).toHaveCount(0);
});

test('o link Convites pendentes leva à lista de /pessoas/convites/', async ({ page }) => {
  await entrar(page);
  await page.goto(INICIO);
  await page.getByRole('link', { name: /Convites pendentes \(\d+\)/ }).click();
  await page.waitForURL(/\/pessoas\/convites\/$/);
  await expect(page.getByRole('navigation', { name: 'Seções de pessoas' })).toBeVisible();
});

// Um teste por URL: um segundo goto logo após o redirect para /entrar aborta a navegação (ERR_ABORTED, medido).
test('deslogado por URL direta em /pessoas/convites/ vai a /entrar sem mostrar convite', async ({ page }) => {
  await page.goto(CONVITES);
  await expect(page).toHaveURL(/\/entrar/);
  await expect(page.getByText('Leitura enviada A')).toHaveCount(0);
});

test('deslogado por URL direta em / vai a /entrar sem mostrar convite', async ({ page }) => {
  await page.goto(INICIO);
  await expect(page).toHaveURL(/\/entrar/);
  await expect(page.getByText('Convites para você')).toHaveCount(0);
  await expect(page.getByText('Cargo recebido A')).toHaveCount(0);
});

test('Convites pendentes lista os enviados, sem o alheio, e tem as abas no lugar', async ({ page }) => {
  const cspViolacoes = vigiarCsp(page);
  await entrar(page);
  await page.goto(CONVITES);
  await expect(page.getByRole('navigation', { name: 'Seções de pessoas' })).toContainText('Convites pendentes (');
  await expect(page.locator('li.ag-convite', { hasText: 'Leitura enviada E' })).toBeVisible();
  await expect(page.getByText('Cargo alheio sintetico')).toHaveCount(0);
  expect(cspViolacoes, 'violações de CSP em Convites pendentes').toEqual([]);
  expect(await violacoes(page), 'violações de acessibilidade em Convites pendentes').toEqual([]);
  // Respiro: a linha das abas não pode encostar na borda do cartão da lista.
  const respiroAbas = await page.evaluate(() => {
    const abas = document.querySelector('nav.abas-convites').getBoundingClientRect();
    const cartao = document.querySelector('section.ag-painel').getBoundingClientRect();
    return cartao.top - abas.bottom;
  });
  expect(respiroAbas, 'respiro entre as abas e o cartão').toBeGreaterThanOrEqual(8);
  await semRolagemHorizontal(page);
  await capturar(page, 'convites-enviados');
});

test('Cancelar um convite enviado mostra o aviso e tira o convite da lista', async ({ page }) => {
  const cargo = convitePorProjeto(['Leitura enviada A', 'Leitura enviada B']);
  await entrar(page);
  await page.goto(CONVITES);
  const linha = page.locator('li.ag-convite', { hasText: cargo });
  await linha.getByRole('button', { name: `Cancelar o convite de ${cargo}` }).click();
  await expect(avisoDe(page, 'Convite cancelado.')).toBeVisible();
  await expect(linha).toHaveCount(0);
});

test('Reenviar um convite enviado mostra o aviso de sucesso', async ({ page }) => {
  const cargo = convitePorProjeto(['Leitura enviada C', 'Leitura enviada D']);
  await entrar(page);
  await page.goto(CONVITES);
  await page.getByRole('button', { name: `Reenviar o convite de ${cargo}` }).click();
  await expect(avisoDe(page, 'Convite reenviado.')).toBeVisible();
});

test('Reenviar além do teto mostra o erro real da API, sem aviso de sucesso', async ({ page }) => {
  // Convite 9115 chega com 4 envios: o banco devolve reenvio_esgotado e a tela mostra essa mensagem.
  await entrar(page);
  await page.goto(CONVITES);
  await page.getByRole('button', { name: 'Reenviar o convite de Leitura enviada E' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Limite de reenvios do convite.' })).toBeVisible();
  await expect(avisoDe(page, 'Convite reenviado.')).toHaveCount(0);
});
