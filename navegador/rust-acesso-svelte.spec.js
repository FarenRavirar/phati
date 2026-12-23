'use strict';
// Login do SvelteKit (T5.9.6, paridade P1 e P2 da 020; T5.9.1 tirou o SSR e a casca mora em /entrar): chama a API do axum por JSON.
// Dado sintético (CPF 52998224725 e senha-correta, o mesmo da fixture de crates/web/tests/common). Roda só com PHATI_ALVO_RUST=1.
const { test, expect } = require('@playwright/test');

const base = process.env.PHATI_URL_NAVEGADOR;
const CPF = '52998224725';
const SENHA = process.env.PHATI_SENHA_SINTETICA;
const TELA = '/entrar';

test.beforeAll(() => {
  expect(base, 'PHATI_URL_NAVEGADOR').toBeTruthy();
  expect(SENHA, 'PHATI_SENHA_SINTETICA').toBeTruthy();
});

// Violação de CSP vai ao console do navegador: a prova é que nenhuma aparece na tela de login.
function coletarViolacoesDeCsp(page) {
  const violacoes = [];
  page.on('console', (mensagem) => {
    if (/content security policy|Content-Security-Policy/i.test(mensagem.text())) violacoes.push(mensagem.text());
  });
  return violacoes;
}

async function preencher(page, cpf, senha) {
  await page.waitForLoadState('networkidle'); // hidratação antes do submit (antes dela o envio é o POST nativo, sem JS)
  await page.getByLabel('CPF', { exact: true }).fill(cpf);
  await page.getByLabel('Senha', { exact: true }).fill(senha);
  await page.getByRole('button', { name: 'Entrar' }).click();
}

test('carrega com título, texto da paridade e link Esqueci a senha, sem rolagem horizontal', async ({ page }) => {
  const violacoes = coletarViolacoesDeCsp(page);
  await page.goto(TELA);
  await expect(page.getByRole('heading', { name: 'Entrar', level: 1 })).toBeVisible();
  await expect(page.getByText('Use seu CPF e a senha da sua conta AgriOn.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Esqueci a senha' })).toHaveAttribute('href', '/esqueci-senha');
  const cabe = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  expect(cabe, 'a página rola na horizontal').toBe(true);
  expect(violacoes, 'violações de CSP na tela de login').toEqual([]);
});

test('entra com CPF e senha certos e cai no destino (/painel)', async ({ page }) => {
  await page.goto(TELA);
  await preencher(page, CPF, SENHA);
  await page.waitForURL(/\/painel$/);
  await expect(page.getByText('painel')).toBeVisible();
});

test('a sessão vai em cookie HttpOnly e SameSite=Lax (atributos da R3)', async ({ page }) => {
  await page.goto(TELA);
  await preencher(page, CPF, SENHA);
  await page.waitForURL(/\/painel$/);
  const cookie = (await page.context().cookies()).find((c) => c.name === 'phati_sessao');
  expect(cookie, 'cookie phati_sessao').toBeTruthy();
  expect(cookie.httpOnly).toBe(true);
  expect(cookie.sameSite).toBe('Lax');
});

// Só CPFs que não são o da conta de teste: senha errada na conta real conta falha e bloqueia o login das outras provas.
test('CPF inválido e CPF válido inexistente mostram a mesma mensagem e não entram (erro neutro)', async ({ page }) => {
  await page.goto(TELA);
  await preencher(page, '00000000000', 'senha-qualquer-errada');
  await expect(page.getByRole('alert')).toHaveText('CPF ou senha incorretos.');
  await expect(page).toHaveURL(/\/entrar$/);
  const mensagemCpfInvalido = await page.getByRole('alert').innerText();

  await preencher(page, '11144477735', 'senha-qualquer-errada');
  await expect(page.getByRole('alert')).toHaveText(mensagemCpfInvalido);
  await expect(page).toHaveURL(/\/entrar$/);
});

test('campo vazio mostra o aviso e não envia', async ({ page }) => {
  await page.goto(TELA);
  await page.waitForLoadState('networkidle');
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('alert')).toHaveText('Informe CPF e senha para entrar.');
  await expect(page).toHaveURL(/\/entrar$/);
});

// Falha só no primeiro GET /entrar com Accept JSON (o token da montagem); a navegação do documento (text/html) passa.
test('falha ao pegar o token mostra alerta e Tentar de novo; depois dela o envio habilita', async ({ page }) => {
  let falhas = 0;
  await page.route('**/entrar', (rota) => {
    const pedido = rota.request();
    const json = (pedido.headers().accept ?? '').includes('application/json');
    if (falhas === 0 && json && pedido.method() === 'GET') {
      falhas += 1;
      return rota.abort();
    }
    return rota.continue();
  });
  await page.goto(TELA);
  await expect(page.getByRole('alert')).toHaveText('Serviço indisponível. Tente novamente.');
  await expect(page.getByRole('button', { name: 'Entrar' })).toBeDisabled();
  await page.getByRole('button', { name: 'Tentar de novo' }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Entrar' })).toBeEnabled();
  expect(falhas, 'uma falha injetada').toBe(1);
});

test('aviso de sessão vencida aparece na tela (paridade P1)', async ({ page }) => {
  await page.goto(`${TELA}?aviso=sessao_expirada`);
  await expect(page.getByRole('status')).toHaveText('Sua sessão expirou.');
});

test('destino interno é respeitado e destino externo é ignorado pelo servidor', async ({ page }) => {
  await page.goto(`${TELA}?proximo=${encodeURIComponent('/painel?aba=mapa')}`);
  await preencher(page, CPF, SENHA);
  await page.waitForURL(/\/painel\?aba=mapa$/);

  await page.context().clearCookies();
  await page.goto(`${TELA}?proximo=${encodeURIComponent('https://externo.exemplo/')}`);
  await preencher(page, CPF, SENHA);
  await page.waitForURL(/\/painel$/);
  expect(new URL(page.url()).host).toBe(new URL(base).host);
});

test('sem sessão, a página protegida manda ao login (acesso negado)', async ({ request }) => {
  const resposta = await request.get(new URL('/painel', base).toString(), { maxRedirects: 0 });
  expect(resposta.status()).toBe(303);
  expect(resposta.headers().location).toMatch(/^\/entrar\?aviso=sessao_expirada/);
});

test('sair é POST com CSRF: sem token é negado, com token encerra a sessão', async ({ page }) => {
  await page.goto(TELA);
  await preencher(page, CPF, SENHA);
  await page.waitForURL(/\/painel$/);

  const semToken = await page.request.post(new URL('/sair', base).toString(), {
    headers: { origin: new URL(base).origin },
    maxRedirects: 0,
  });
  expect(semToken.status()).toBe(403);
  expect((await page.request.get(new URL('/painel', base).toString(), { maxRedirects: 0 })).status()).toBe(200);

  const token = (
    await (await page.request.get(new URL('/entrar', base).toString(), { headers: { Accept: 'application/json' } })).json()
  ).csrf_token;
  const comToken = await page.request.post(new URL('/sair', base).toString(), {
    headers: { origin: new URL(base).origin, 'x-csrf-token': token },
    maxRedirects: 0,
  });
  expect(comToken.status()).toBe(303);
  const depois = await page.request.get(new URL('/painel', base).toString(), { maxRedirects: 0 });
  expect(depois.status()).toBe(303);
});
