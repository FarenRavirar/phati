const { test, expect } = require('@playwright/test');

// Telas da spec 021 (trocar senha, Pessoas aba Todas, redefinir senha, convites com onde, link Cadastrar empresa).
// Faz login real com a conta sintética da semente (exige o backend Rust no ar); só as chamadas de API que a tela
// pede ficam interceptadas (page.route). Os contratos vêm de crates/web (i e k).
// Só o que a própria tela pede é simulado; nada de dado real. Os dois tamanhos (projetos 1280x720 e 320x568 da config) rodam tudo.

const base = process.env.PHATI_URL_NAVEGADOR;

test.beforeAll(() => {
  expect(base, 'PHATI_URL_NAVEGADOR').toBeTruthy();
});

// Resposta JSON simulada: o status e o corpo que o contrato do servidor daria.
function json(route, status, corpo) {
  return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(corpo) });
}

// Chamada de API: pedido com Accept JSON (a navegação HTML da própria tela segue para o servidor de dev).
function ehApi(request) {
  return (request.headers()['accept'] || '').includes('application/json');
}

async function semRolagemHorizontal(page) {
  const cabe = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  expect(cabe, 'rolagem horizontal').toBe(true);
}

async function capturar(page, nome) {
  const pasta = process.env.PHATI_CAPTURAS_TELAS_021;
  if (!pasta) return;
  await page.screenshot({ path: `${pasta}/${test.info().project.name}-${nome}.png`, fullPage: true });
}

const pessoaAna = {
  id: 7,
  nome: 'Ana Sintetica',
  email: 'ana@exemplo.test',
  deve_trocar_senha: false,
  concessoes: [{ cargo: 'Técnico', tom: 'neutro', onde: 'Empresa inteira', comeca: null, fim: null }],
  situacao: 'Ativo',
  redefinir: true,
  conceder: false,
  tem_menu: true,
  ultimo_acesso: null
};

// Sessão real antes de cada tela: o servidor Rust redireciona /trocar-senha e /pessoas sem sessão (para /entrar), e a
// navegação HTML não é interceptada. Só as chamadas de API ficam simuladas. Conta sintética da semente (pessoa 9020,
// administrador de plataforma), a mesma de navegador/rust-empresa-nova.spec.js; a senha vem do harness.
const CPF_SINTETICO = '11144477735';
const SENHA_SINTETICA = process.env.PHATI_SENHA_SINTETICA;

async function entrar(page) {
  expect(SENHA_SINTETICA, 'PHATI_SENHA_SINTETICA').toBeTruthy();
  await page.goto('/entrar');
  await page.waitForLoadState('networkidle'); // hidratação antes do submit, como em rust-empresa-nova
  await page.getByLabel('CPF', { exact: true }).fill(CPF_SINTETICO);
  await page.getByLabel('Senha', { exact: true }).fill(SENHA_SINTETICA);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await page.waitForURL(/\/painel$/);
}

test.describe('trocar senha (/trocar-senha)', () => {
  test.beforeEach(async ({ page }) => {
    await entrar(page);
  });

  test('caminho feliz: troca com 204 leva ao login com o aviso de senha alterada', async ({ page }) => {
    await page.route('**/trocar-senha', async (route) => {
      const req = route.request();
      if (req.method() === 'GET' && ehApi(req)) return json(route, 200, { csrf_token: 'tok-sintetico' });
      if (req.method() === 'POST') return route.fulfill({ status: 204 });
      return route.continue();
    });
    await page.route('**/entrar**', (route) => {
      if (ehApi(route.request())) return json(route, 200, { csrf_token: 'tok-sintetico' });
      return route.continue();
    });
    await page.goto('/trocar-senha');
    await page.waitForLoadState('networkidle');
    await page.getByLabel('Senha atual', { exact: true }).fill('senha-antiga-sintetica-1');
    await page.getByLabel('Senha nova', { exact: true }).fill('senha-nova-sintetica-muito-forte-1');
    await page.getByLabel('Repita a senha nova').fill('senha-nova-sintetica-muito-forte-1');
    await page.getByRole('button', { name: 'Salvar senha' }).click();
    await page.waitForURL(/\/entrar\/?\?trocada=1/);
    await expect(page.getByText('Senha alterada. Entre de novo com a senha nova.')).toBeVisible();
    await capturar(page, 'trocar-senha-ok');
  });

  test('infeliz: senha atual errada mostra o texto do Django e senhas diferentes param antes do envio', async ({ page }) => {
    await page.route('**/trocar-senha', async (route) => {
      const req = route.request();
      if (req.method() === 'GET' && ehApi(req)) return json(route, 200, { csrf_token: 'tok-sintetico' });
      if (req.method() === 'POST') return json(route, 400, { erro: 'senha_atual_incorreta' });
      return route.continue();
    });
    await page.goto('/trocar-senha');
    await page.waitForLoadState('networkidle');
    await page.getByLabel('Senha atual', { exact: true }).fill('errada-sintetica-123456');
    await page.getByLabel('Senha nova', { exact: true }).fill('senha-nova-sintetica-muito-forte-1');
    await page.getByLabel('Repita a senha nova').fill('outra-senha-sintetica-diferente');
    await page.getByRole('button', { name: 'Salvar senha' }).click();
    await expect(page.getByRole('alert')).toHaveText('As senhas não são iguais.');
    await page.getByLabel('Repita a senha nova').fill('senha-nova-sintetica-muito-forte-1');
    await page.getByRole('button', { name: 'Salvar senha' }).click();
    await expect(page.getByRole('alert')).toHaveText('Senha atual incorreta.');
    await semRolagemHorizontal(page);
    await capturar(page, 'trocar-senha-erro');
  });
});

test.describe('pessoas (aba Todas)', () => {
  test.beforeEach(async ({ page }) => {
    await entrar(page);
  });

  test('caminho feliz: lista, coluna de último acesso com "Nunca entrou" e redefinir com confirmação', async ({ page }) => {
    await page.route(/\/pessoas\?/, async (route) => {
      if (!ehApi(route.request())) return route.continue();
      return json(route, 200, { itens: [pessoaAna], pagina: 1, limite: 25, total: 1 });
    });
    await page.route('**/entrar', (route) => {
      if (ehApi(route.request())) return json(route, 200, { csrf_token: 'tok-sintetico' });
      return route.continue();
    });
    await page.route('**/empresa/3/pessoas/7/redefinir-senha', (route) => route.fulfill({ status: 204 }));
    await page.route('**/escopo', (route) => json(route, 200, []));
    await page.goto('/pessoas?empresa=3');
    await expect(page.getByRole('heading', { name: 'Pessoas' })).toBeVisible();
    await expect(page.getByText('Ana Sintetica')).toBeVisible();
    await expect(page.getByText('Nunca entrou')).toBeVisible();
    await page.getByRole('button', { name: 'Redefinir senha de Ana Sintetica' }).click();
    await expect(page.getByRole('heading', { name: 'Redefinir a senha de Ana Sintetica?' })).toBeVisible();
    await page.getByRole('button', { name: 'Enviar link' }).click();
    await expect(page.getByRole('status')).toContainText('O pedido foi registrado.');
    await semRolagemHorizontal(page);
    await capturar(page, 'pessoas-ok');
  });

  test('infeliz: acesso negado (403) mostra a tela de acesso negado, sem lista; 320 px sem rolagem', async ({ page }) => {
    await page.route(/\/pessoas\?/, (route) => {
      if (!ehApi(route.request())) return route.continue();
      return route.fulfill({ status: 403 });
    });
    await page.route('**/escopo', (route) => json(route, 200, []));
    await page.goto('/pessoas?empresa=3');
    await expect(page.getByText('Acesso negado')).toBeVisible();
    await expect(page.getByRole('table')).toHaveCount(0);
    await semRolagemHorizontal(page);
    await capturar(page, 'pessoas-negado');
  });
});
