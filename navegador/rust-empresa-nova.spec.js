const { test, expect } = require('@playwright/test');
const path = require('path');
const { violacoes } = require('./axe');

// Nova empresa (spec 021, tela /empresas/nova) contra a pilha Rust real (axum + PostgreSQL), sem API simulada.
// Dado sintético: a conta de plataforma é a pessoa 9020 (navegador/rust-empresa-nova-seed.sql); a pessoa sem plataforma
// é a 1 (CPF 52998224725, da semente). Cada criação usa nome, e-mail e CPF do administrador gerados neste run, então o
// spec roda de novo e nos dois projetos contra o mesmo banco sem colidir.

const base = process.env.PHATI_URL_NAVEGADOR;
const SENHA = process.env.PHATI_SENHA_SINTETICA;
const CPF_PLATAFORMA = '11144477735'; // pessoa 9020 (seed)
const CPF_SEM_PLATAFORMA = '52998224725'; // pessoa 1 (semente), sem administrador de plataforma
const TELA_LOGIN = '/entrar';
const NOVA = '/empresas/nova';

test.beforeAll(() => {
  expect(base, 'PHATI_URL_NAVEGADOR').toBeTruthy();
  expect(SENHA, 'PHATI_SENHA_SINTETICA').toBeTruthy();
});

// CPF com dígitos verificadores válidos, gerado a cada chamada (o servidor recusa CPF duplicado).
function gerarCpf() {
  let base9;
  do {
    base9 = Array.from({ length: 9 }, () => Math.floor(Math.random() * 10));
  } while (new Set(base9).size === 1);
  for (const tamanho of [9, 10]) {
    let soma = 0;
    for (let i = 0; i < tamanho; i++) soma += base9[i] * (tamanho + 1 - i);
    base9.push((soma * 10) % 11 % 10);
  }
  return base9.join('');
}

// Sufixo único por execução e projeto: nome e e-mail de empresa não colidem entre rodadas.
function sufixo() {
  return `${test.info().project.name.startsWith('celular') ? 'c' : 'p'}${Date.now()}`;
}

async function entrar(page, cpf) {
  await page.goto(TELA_LOGIN);
  await page.waitForLoadState('networkidle'); // hidratação antes do submit (antes dela o envio é o POST nativo, sem JS)
  await page.getByLabel('CPF', { exact: true }).fill(cpf);
  await page.getByLabel('Senha', { exact: true }).fill(SENHA);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await page.waitForURL(/\/painel$/);
}

async function semRolagemHorizontal(page) {
  const cabe = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  expect(cabe, 'rolagem horizontal').toBe(true);
}

// Captura opcional: só grava se PHATI_CAPTURAS_EMPRESA_NOVA apontar para uma pasta existente.
async function capturar(page, nome) {
  const pasta = process.env.PHATI_CAPTURAS_EMPRESA_NOVA;
  if (!pasta) return;
  await page.screenshot({ path: path.join(pasta, `${test.info().project.name}-${nome}.png`), fullPage: true });
}

async function preencher(page, { nome, administrador, email, cpf }) {
  await page.getByLabel('Nome da empresa', { exact: true }).fill(nome);
  await page.getByLabel('Nome do primeiro Administrador', { exact: true }).fill(administrador);
  await page.getByLabel('E-mail do Administrador', { exact: true }).fill(email);
  await page.getByLabel('CPF do Administrador', { exact: true }).fill(cpf);
}

test('o Administrador da plataforma abre Nova empresa, cria a empresa e vê Empresa criada', async ({ page }) => {
  const s = sufixo();
  const dados = {
    nome: `Empresa Nova Sintetica ${s}`,
    administrador: `Administrador Novo ${s}`,
    email: `admin.${s}@exemplo.invalid`,
    cpf: gerarCpf(),
  };
  await entrar(page, CPF_PLATAFORMA);
  await page.goto(NOVA);
  await expect(page.getByRole('heading', { name: 'Nova empresa' })).toBeVisible();
  await expect(page.getByLabel('CPF do Administrador', { exact: true })).toBeVisible();
  await preencher(page, dados);
  expect(await violacoes(page), 'violações de acessibilidade no formulário').toEqual([]);
  await semRolagemHorizontal(page);
  await capturar(page, 'formulario');
  await page.getByRole('button', { name: 'Criar empresa' }).click();
  await expect(page.getByRole('heading', { name: 'Empresa criada' })).toBeVisible();
  await expect(page.getByText(`${dados.nome} foi criada. O primeiro Administrador é ${dados.administrador}.`)).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'O Administrador recebe por e-mail o link para criar a senha.' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Voltar ao Início' })).toHaveAttribute('href', '/inicio');
  expect(await violacoes(page), 'violações de acessibilidade na página criada').toEqual([]);
  await semRolagemHorizontal(page);
  await capturar(page, 'empresa-criada');
});

test('CPF inválido mostra o erro e mantém os valores digitados', async ({ page }) => {
  const s = sufixo();
  const valores = {
    nome: `Empresa Cpf Invalido ${s}`,
    administrador: `Administrador Cpf ${s}`,
    email: `cpf.${s}@exemplo.invalid`,
    cpf: '52998224724', // dígito verificador errado (o válido é 52998224725)
  };
  await entrar(page, CPF_PLATAFORMA);
  await page.goto(NOVA);
  await expect(page.getByLabel('CPF do Administrador', { exact: true })).toBeVisible();
  await preencher(page, valores);
  await page.getByRole('button', { name: 'Criar empresa' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'CPF inválido.' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Empresa criada' })).toHaveCount(0);
  await expect(page.getByLabel('Nome da empresa', { exact: true })).toHaveValue(valores.nome);
  await expect(page.getByLabel('Nome do primeiro Administrador', { exact: true })).toHaveValue(valores.administrador);
  await expect(page.getByLabel('E-mail do Administrador', { exact: true })).toHaveValue(valores.email);
  await expect(page.getByLabel('CPF do Administrador', { exact: true })).toHaveValue(valores.cpf);
  await semRolagemHorizontal(page);
});

test('pessoa sem plataforma vê Página não encontrada e nenhum formulário', async ({ page }) => {
  await entrar(page, CPF_SEM_PLATAFORMA);
  await page.goto(NOVA);
  await expect(page.getByRole('heading', { name: 'Página não encontrada' })).toBeVisible();
  await expect(page.getByRole('alert').filter({ hasText: 'Esta página não existe ou você não tem acesso a ela.' })).toBeVisible();
  await expect(page.locator('input[name="cpf_administrador"]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Criar empresa' })).toHaveCount(0);
  expect(await violacoes(page), 'violações de acessibilidade em Página não encontrada').toEqual([]);
  await semRolagemHorizontal(page);
});

// Um teste por URL: o redirect para /entrar é o que se confere (sem sessão, nenhum formulário é mostrado).
test('sem sessão, URL direta em Nova empresa vai a /entrar', async ({ page }) => {
  await page.goto(NOVA);
  await expect(page).toHaveURL(/\/entrar/);
  await expect(page.locator('input[name="cpf_administrador"]')).toHaveCount(0);
  await semRolagemHorizontal(page);
});
