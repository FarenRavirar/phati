const { test, expect } = require('@playwright/test');

// Telas da spec 021 (trocar senha, Pessoas aba Todas, redefinir senha, convites com onde, link Cadastrar empresa) com as
// rotas de API interceptadas (page.route): roda sem o backend Rust novo. Os contratos vêm de crates/web (i e k).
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

// Depois do waitForResponse: corpo terminado e um quadro renderizado, para a tela processar a resposta antes da conferência.
async function esperarProcessar(page, resposta) {
  await (await resposta).finished();
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve(null))));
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

// Sessão real antes de cada tela: o servidor Rust redireciona /trocar-senha, /pessoas e /pessoas/convidar sem sessão (para
// /entrar), e a navegação HTML não é interceptada. Só as chamadas de API ficam simuladas. Conta sintética da semente
// (pessoa 9020, administrador de plataforma), a mesma de navegador/rust-empresa-nova.spec.js; a senha vem do harness.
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
    await page.route('**/trocar-senha', (route) => {
      const req = route.request();
      if (req.method() === 'GET' && ehApi(req)) return json(route, 200, { csrf_token: 'tok-sintetico', temporaria: true });
      if (req.method() === 'POST') return route.fulfill({ status: 204 });
      return route.continue();
    });
    await page.route('**/entrar**', (route) => {
      if (ehApi(route.request())) return json(route, 200, { csrf_token: 'tok-sintetico' });
      return route.continue();
    });
    await page.goto('/trocar-senha');
    await page.waitForLoadState('networkidle');
    await expect(page.getByText('Sua senha é temporária. Escolha uma senha nova para continuar.', { exact: true })).toBeVisible();
    await page.getByLabel('Senha atual', { exact: true }).fill('senha-antiga-sintetica-1');
    await page.getByLabel('Senha nova', { exact: true }).fill('senha-nova-sintetica-muito-forte-1');
    await page.getByLabel('Repita a senha nova').fill('senha-nova-sintetica-muito-forte-1');
    await page.getByRole('button', { name: 'Salvar senha' }).click();
    await page.waitForURL(/\/entrar\/?\?trocada=1/);
    await expect(page.getByText('Senha alterada. Entre de novo com a senha nova.')).toBeVisible();
    await capturar(page, 'trocar-senha-ok');
  });

  test('infeliz: senha atual errada mostra o texto do Django e senhas diferentes param antes do envio', async ({ page }) => {
    await page.route('**/trocar-senha', (route) => {
      const req = route.request();
      if (req.method() === 'GET' && ehApi(req)) return json(route, 200, { csrf_token: 'tok-sintetico', temporaria: false });
      if (req.method() === 'POST') return json(route, 400, { erro: 'senha_atual_incorreta' });
      return route.continue();
    });
    await page.goto('/trocar-senha');
    await page.waitForLoadState('networkidle');
    await expect(page.getByText('Sua senha é temporária. Escolha uma senha nova para continuar.', { exact: true })).toHaveCount(0);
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
    await page.route(/\/pessoas\?/, (route) => {
      if (!ehApi(route.request())) return route.continue();
      return json(route, 200, { itens: [pessoaAna], pagina: 1, limite: 25, total: 1, pode_convidar: false, empresa_nome: 'Empresa Sintetica' });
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

  test('resposta atrasada de outra empresa não substitui a lista da empresa escolhida', async ({ page }) => {
    let liberarEmpresa3;
    await page.route(/\/pessoas\?/, async (route) => {
      if (!ehApi(route.request())) return route.continue();
      const empresa = new URL(route.request().url()).searchParams.get('empresa');
      if (empresa === '3') {
        await new Promise((resolver) => { liberarEmpresa3 = resolver; });
        return json(route, 200, { ...convidarLista(false), itens: [{ ...pessoaAna, nome: 'Resposta Empresa Antiga' }], empresa_nome: 'Empresa Antiga' });
      }
      return json(route, 200, { ...convidarLista(false), itens: [{ ...pessoaAna, nome: 'Resposta Empresa Atual' }], empresa_nome: 'Empresa Atual' });
    });
    await page.route('**/escopo', (route) => json(route, 200, []));
    await page.goto('/pessoas?empresa=3');
    await expect.poll(() => Boolean(liberarEmpresa3)).toBe(true);
    const respostaAntiga = page.waitForResponse((resposta) => new URL(resposta.url()).searchParams.get('empresa') === '3');
    await page.evaluate(() => { window.history.pushState({}, '', '/pessoas?empresa=4'); window.dispatchEvent(new PopStateEvent('popstate')); });
    await expect(page.getByText('Resposta Empresa Atual')).toBeVisible();
    liberarEmpresa3();
    await esperarProcessar(page, respostaAntiga);
    await expect(page.getByText('Resposta Empresa Antiga')).toHaveCount(0);
    await expect(page.getByText('Resposta Empresa Atual')).toBeVisible();
    await semRolagemHorizontal(page);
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

// Convidar pessoa (/pessoas/convidar): o botão de entrada e o formulário dependem do `pode_convidar` do servidor, e o
// POST /convites é simulado. Dado sintético: nomes, CPF e e-mail fictícios (.test/.invalid), sem dado de cliente.
const convidarLista = (podeConvidar, empresaNome = 'Empresa Sintetica') => ({
  itens: [pessoaAna],
  pagina: 1,
  limite: 25,
  total: 1,
  pode_convidar: podeConvidar,
  empresa_nome: empresaNome
});

const cargosSinteticos = [
  { id: 2, nome: 'Técnico', nivel: 2, de_base: true, versao: 1 },
  { id: 3, nome: 'Curador', nivel: 3, de_base: true, versao: 1 }
];
const categoriasSinteticas = [{ id: 21, nome: 'Categoria sintetica' }, { id: 22, nome: 'Categoria sintetica B' }];

// Rotas comuns à tela de convite: pessoas (autoridade), opções do servidor e token CSRF.
async function rotasDoConvite(page, { podeConvidar, convite }) {
  await page.route(/\/pessoas\?/, (route) => {
    if (!ehApi(route.request())) return route.continue();
    const empresa = new URL(route.request().url()).searchParams.get('empresa');
    return json(route, 200, convidarLista(podeConvidar, `Empresa ${empresa} sintetica`));
  });
  await page.route(/\/convites\/opcoes\?empresa=\d+/, (route) => json(route, 200, {
    cargos: cargosSinteticos.map((cargo) => ({ id: cargo.id, nome: cargo.nome, base: cargo.nome })),
    lugares: [
      { fazenda_id: null, sub_area_id: null, onde: "Empresa inteira" },
      { fazenda_id: 11, sub_area_id: null, onde: "Fazenda Sintetica" },
      { fazenda_id: 11, sub_area_id: 111, onde: "Subárea Sintética" }
    ],
    categorias: categoriasSinteticas,
    combinacoes: [
      { cargo_id: 2, fazenda_id: null, sub_area_id: null, fim_limite: null, categorias: [21] },
      { cargo_id: 2, fazenda_id: null, sub_area_id: null, fim_limite: null, categorias: [22] },
      { cargo_id: 2, fazenda_id: 11, sub_area_id: null, fim_limite: null, categorias: [21] },
      { cargo_id: 2, fazenda_id: 11, sub_area_id: 111, fim_limite: null, categorias: [21, 22] },
      { cargo_id: 3, fazenda_id: null, sub_area_id: null, fim_limite: null, categorias: [] },
      { cargo_id: 3, fazenda_id: 11, sub_area_id: null, fim_limite: null, categorias: [] }
    ]
  }));
  await page.route('**/entrar**', (route) => {
    if (ehApi(route.request())) return json(route, 200, { csrf_token: 'tok-sintetico' });
    return route.continue();
  });
  await page.route('**/convites', (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    return convite(route);
  });
}

function preencherFormulario(page, { nome = 'Ana Sintetica', cpf = '00000000000' } = {}) {
  return (async () => {
    await page.getByLabel('Nome', { exact: true }).fill(nome);
    await page.getByLabel('E-mail', { exact: true }).fill('ana.sintetica@exemplo.test');
    await page.getByLabel('CPF', { exact: true }).fill(cpf);
    await page.getByLabel('Cargo', { exact: true }).selectOption({ label: 'Técnico' });
    await page.getByLabel('Onde vale', { exact: true }).selectOption({ label: 'Fazenda Sintetica' });
    await page.getByLabel('Último dia do acesso', { exact: true }).fill('2027-05-20');
  })();
}

test.describe('convidar pessoa (/pessoas/convidar)', () => {
  test.beforeEach(async ({ page }) => {
    await entrar(page);
  });

  test('sem cargo escolhido: "Onde vale" mostra o vazio e todos os lugares, como no Django, sem laço no $effect', async ({ page }) => {
    const erros = [];
    let envios = 0;
    page.on('pageerror', (erro) => erros.push(erro.message));
    await rotasDoConvite(page, {
      podeConvidar: true,
      convite: (route) => {
        envios += 1;
        return json(route, 201, { pendente: true });
      }
    });
    await page.goto('/pessoas/convidar?empresa=3');
    const onde = page.getByLabel('Onde vale', { exact: true });
    const cargo = page.getByLabel('Cargo', { exact: true });
    await expect(onde).toBeVisible();
    await expect(cargo).toHaveValue('');
    await expect(onde).toHaveValue('');
    await expect(onde.locator('option')).toHaveText([
      'Escolha uma opção',
      'Empresa inteira',
      'Fazenda Sintetica',
      'Subárea Sintética'
    ]);
    await cargo.selectOption({ label: 'Técnico' });
    await onde.selectOption({ label: 'Subárea Sintética' });
    await expect(onde).toHaveValue('sub-11-111');
    await cargo.selectOption({ label: 'Curador' });
    await expect(onde.locator('option')).toHaveText([
      'Escolha uma opção',
      'Empresa inteira',
      'Fazenda Sintetica'
    ]);
    await expect(onde).toHaveValue('');
    await page.getByLabel('Nome', { exact: true }).fill('Ana Sintetica');
    await page.getByLabel('E-mail', { exact: true }).fill('ana.sintetica@exemplo.test');
    await page.getByLabel('CPF', { exact: true }).fill('00000000000');
    await page.getByRole('button', { name: 'Enviar convite' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Escolha onde o acesso vale.' })).toBeVisible();
    expect(envios).toBe(0);
    expect(erros).toEqual([]);
  });

  test('caminho feliz: o botão aparece com pode_convidar, o POST leva o corpo certo e a tela confirma o convite', async ({ page }) => {
    let corpoEnviado = null;
    await rotasDoConvite(page, {
      podeConvidar: true,
      convite: (route) => {
        corpoEnviado = route.request().postDataJSON();
        return json(route, 201, { pendente: false, id: 90, concessao_id: 91 });
      }
    });
    await page.goto('/pessoas?empresa=3');
    await expect(page.getByRole('link', { name: 'Convidar pessoa' })).toBeVisible();
    await page.getByRole('link', { name: 'Convidar pessoa' }).click();
    await page.waitForURL(/\/pessoas\/convidar\/?\?empresa=3/);
    await expect(page.getByRole('heading', { name: 'Convidar pessoa' })).toBeVisible();
    await preencherFormulario(page);
    await page.getByLabel('Categoria sintetica', { exact: true }).check();
    await page.getByLabel('Onde vale', { exact: true }).selectOption({ label: 'Empresa inteira' });
    await expect(page.getByLabel('Categoria sintetica', { exact: true })).toBeChecked();
    await page.getByRole('button', { name: 'Enviar convite' }).click();
    await expect(page.getByRole('status')).toContainText('Convite enviado. A pessoa recebe por e-mail o link para criar a senha.');
    expect(corpoEnviado).toMatchObject({
      nome: 'Ana Sintetica',
      cargo_id: 2,
      empresa_id: 3,
      fazenda_id: null,
      categorias: [21],
      fim: '2027-05-21T00:00:00-03:00'
    });
    await semRolagemHorizontal(page);
    await capturar(page, 'convidar-ok');
  });

  test('trocar cargo remove categorias incompatíveis com aviso e o POST reflete o novo cargo e lugar', async ({ page }) => {
    let corpoEnviado = null;
    await rotasDoConvite(page, {
      podeConvidar: true,
      convite: (route) => {
        corpoEnviado = route.request().postDataJSON();
        return json(route, 201, { pendente: true });
      }
    });
    await page.goto('/pessoas/convidar?empresa=3');
    await preencherFormulario(page);
    await page.getByLabel('Categoria sintetica', { exact: true }).check();
    await page.getByLabel('Cargo', { exact: true }).selectOption({ label: 'Curador' });
    await expect(page.getByRole('status')).toContainText('removeu categorias');
    await expect(page.getByLabel('Categoria sintetica', { exact: true })).toHaveCount(0);
    await page.getByLabel('Onde vale', { exact: true }).selectOption({ label: 'Empresa inteira' });
    await page.getByRole('button', { name: 'Enviar convite' }).click();
    await expect(page.getByRole('status')).toContainText('Convite enviado.');
    expect(corpoEnviado).toMatchObject({ cargo_id: 3, empresa_id: 3, fazenda_id: null, categorias: [] });
  });

  test('concessões distintas: preserva seleção permitida e desabilita combinação incompatível; troca de empresa limpa o aviso', async ({ page }) => {
    await rotasDoConvite(page, { podeConvidar: true, convite: (route) => json(route, 201, { pendente: true }) });
    let chamadasOpcoes = 0;
    page.on('request', (request) => { if (request.url().includes('/convites/opcoes?empresa=3')) chamadasOpcoes += 1; });
    await page.goto('/pessoas/convidar?empresa=3');
    await page.getByLabel('Cargo', { exact: true }).selectOption({ label: 'Técnico' });
    await page.getByLabel('Onde vale', { exact: true }).selectOption({ label: 'Empresa inteira' });
    await page.getByLabel('Categoria sintetica', { exact: true }).check();
    await expect(page.getByLabel('Categoria sintetica', { exact: true })).toBeChecked();
    await expect(page.getByLabel('Categoria sintetica B', { exact: true })).toBeDisabled();
    await expect(page.getByText('Uma categoria fica desabilitada quando ela não pode ser concedida junto com as já marcadas.')).toBeVisible();
    await page.getByLabel('Categoria sintetica', { exact: true }).uncheck();
    await page.getByLabel('Categoria sintetica B', { exact: true }).check();
    await expect(page.getByLabel('Categoria sintetica B', { exact: true })).toBeChecked();
    await page.getByLabel('Onde vale', { exact: true }).selectOption({ label: 'Subárea Sintética' });
    await expect(page.getByText('Uma categoria fica desabilitada quando ela não pode ser concedida junto com as já marcadas.')).toBeVisible();
    await page.getByLabel('Categoria sintetica', { exact: true }).check();
    await expect(page.getByLabel('Categoria sintetica B', { exact: true })).toBeChecked();
    await page.getByLabel('Onde vale', { exact: true }).selectOption({ label: 'Fazenda Sintetica' });
    await expect(page.getByLabel('Categoria sintetica', { exact: true })).toBeChecked();
    await expect(page.getByLabel('Categoria sintetica B', { exact: true })).toHaveCount(0);
    expect(chamadasOpcoes).toBe(1);
    await page.getByLabel('Cargo', { exact: true }).selectOption({ label: 'Curador' });
    await expect(page.getByRole('status')).toContainText('removeu categorias');
    await page.evaluate(() => { window.history.pushState({}, '', '/pessoas/convidar?empresa=4'); window.dispatchEvent(new PopStateEvent('popstate')); });
    await expect(page.getByText('Empresa 4 sintetica')).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: 'removeu categorias' })).toHaveCount(0);
  });

  test('empresa ausente ou inválida mostra não encontrado sem chamar APIs', async ({ page }) => {
    let chamadas = 0;
    page.on('request', (request) => {
      if (request.url().includes('/pessoas?') || request.url().includes('/convites/opcoes?')) chamadas += 1;
    });
    await page.goto('/pessoas/convidar?empresa=0');
    await expect(page.getByText('Página não encontrada. Esta página não existe ou você não tem acesso a ela.')).toBeVisible();
    expect(chamadas).toBe(0);
  });

  test('abrir descarta opções atrasadas de outra empresa', async ({ page }) => {
    let liberarEmpresa3;
    await page.route(/\/pessoas\?/, (route) => {
      if (!ehApi(route.request())) return route.continue();
      const id = new URL(route.request().url()).searchParams.get('empresa');
      return json(route, 200, convidarLista(true, `Empresa ${id} sintetica`));
    });
    await page.route(/\/convites\/opcoes\?empresa=\d+/, async (route) => {
      const id = new URL(route.request().url()).searchParams.get('empresa');
      if (id === '3') await new Promise((resolver) => { liberarEmpresa3 = resolver; });
      return json(route, 200, {
        cargos: cargosSinteticos.map((cargo) => ({ id: cargo.id, nome: cargo.nome, base: cargo.nome })),
        lugares: [{ fazenda_id: null, sub_area_id: null, onde: `Empresa ${id}` }],
        categorias: categoriasSinteticas,
        combinacoes: []
      });
    });
    await page.goto('/pessoas/convidar?empresa=3');
    await expect.poll(() => Boolean(liberarEmpresa3)).toBe(true);
    await page.evaluate(() => { window.history.pushState({}, '', '/pessoas/convidar?empresa=4'); window.dispatchEvent(new PopStateEvent('popstate')); });
    await expect(page.getByText('Empresa 4 sintetica')).toBeVisible();
    const respostaOpcoes3 = page.waitForResponse((resposta) => new URL(resposta.url()).pathname === '/convites/opcoes' && new URL(resposta.url()).searchParams.get('empresa') === '3');
    liberarEmpresa3();
    await esperarProcessar(page, respostaOpcoes3);
    await expect(page.getByRole('option', { name: 'Empresa 4' })).toHaveCount(1);
    await expect(page.getByRole('option', { name: 'Empresa 3' })).toHaveCount(0);
    await expect(page.getByText('Empresa 3 sintetica')).toHaveCount(0);
  });

  test('resposta atrasada de pessoas não abre opções da empresa antiga', async ({ page }) => {
    let liberarPessoasEmpresa3;
    let chamadasOpcoesEmpresa3 = 0;
    await page.route(/\/pessoas\?/, async (route) => {
      if (!ehApi(route.request())) return route.continue();
      const id = new URL(route.request().url()).searchParams.get('empresa');
      if (id === '3') await new Promise((resolver) => { liberarPessoasEmpresa3 = resolver; });
      return json(route, 200, convidarLista(true, `Empresa ${id} sintetica`));
    });
    await page.route(/\/convites\/opcoes\?empresa=\d+/, (route) => {
      if (new URL(route.request().url()).searchParams.get('empresa') === '3') chamadasOpcoesEmpresa3 += 1;
      return json(route, 200, {
      cargos: cargosSinteticos.map((cargo) => ({ id: cargo.id, nome: cargo.nome, base: cargo.nome })),
      lugares: [{ fazenda_id: null, sub_area_id: null, onde: `Empresa ${new URL(route.request().url()).searchParams.get('empresa')}` }],
      categorias: categoriasSinteticas,
      combinacoes: []
    });
    });
    await page.goto('/pessoas/convidar?empresa=3');
    await expect.poll(() => Boolean(liberarPessoasEmpresa3)).toBe(true);
    const respostaPessoas3 = page.waitForResponse((resposta) => new URL(resposta.url()).pathname === '/pessoas' && new URL(resposta.url()).searchParams.get('empresa') === '3');
    await page.evaluate(() => { window.history.pushState({}, '', '/pessoas/convidar?empresa=4'); window.dispatchEvent(new PopStateEvent('popstate')); });
    await expect(page.getByText('Empresa 4 sintetica')).toBeVisible();
    liberarPessoasEmpresa3();
    await esperarProcessar(page, respostaPessoas3);
    await expect(page.getByRole('option', { name: 'Empresa 4' })).toHaveCount(1);
    await expect(page.getByRole('option', { name: 'Empresa 3' })).toHaveCount(0);
    expect(chamadasOpcoesEmpresa3).toBe(0);
  });

  test('infeliz: sem pode_convidar não há botão na lista e a URL direta mostra acesso negado, sem formulário', async ({ page }) => {
    await rotasDoConvite(page, { podeConvidar: false, convite: (route) => route.fulfill({ status: 500 }) });
    await page.goto('/pessoas?empresa=3');
    await expect(page.getByText('Ana Sintetica')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Convidar pessoa' })).toHaveCount(0);
    await page.goto('/pessoas/convidar?empresa=3');
    await expect(page.getByText('Acesso negado')).toBeVisible();
    await expect(page.getByLabel('CPF', { exact: true })).toHaveCount(0);
    await semRolagemHorizontal(page);
    await capturar(page, 'convidar-negado');
  });

  test('infeliz: 404 do servidor mostra o texto do Django e o formulário fica com os valores digitados', async ({ page }) => {
    await rotasDoConvite(page, { podeConvidar: true, convite: (route) => json(route, 404, {}) });
    await page.goto('/pessoas/convidar?empresa=3');
    await preencherFormulario(page);
    await page.getByRole('button', { name: 'Enviar convite' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Você não pode conceder este cargo neste lugar.' })).toBeVisible();
    await expect(page.getByLabel('Nome', { exact: true })).toHaveValue('Ana Sintetica');
    await semRolagemHorizontal(page);
  });

  test('infeliz: validação antes do envio (CPF vazio e fim antes do início) não manda POST', async ({ page }) => {
    let envios = 0;
    await rotasDoConvite(page, {
      podeConvidar: true,
      convite: (route) => {
        envios += 1;
        return json(route, 201, { pendente: true });
      }
    });
    await page.goto('/pessoas/convidar?empresa=3');
    await page.getByRole('button', { name: 'Enviar convite' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Informe o CPF.' })).toBeVisible();
    await page.getByLabel('CPF', { exact: true }).fill('00000000000');
    await page.getByLabel('Início do acesso', { exact: true }).fill('2027-05-10');
    await page.getByLabel('Último dia do acesso', { exact: true }).fill('2027-05-09');
    await page.getByLabel('Cargo', { exact: true }).selectOption({ label: 'Técnico' });
    await page.getByRole('button', { name: 'Enviar convite' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'O fim precisa ser depois do início.' })).toBeVisible();
    expect(envios).toBe(0);
    await semRolagemHorizontal(page);
  });

  test('infeliz: falha de rede mostra o aviso genérico; o texto de erro não some sozinho', async ({ page }) => {
    await rotasDoConvite(page, { podeConvidar: true, convite: (route) => route.abort() });
    await page.goto('/pessoas/convidar?empresa=3');
    await preencherFormulario(page);
    await page.getByRole('button', { name: 'Enviar convite' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Não foi possível enviar o convite. Tente de novo.' })).toBeVisible();
    await semRolagemHorizontal(page);
  });

  test('infeliz: duplo envio manda um POST só e o botão fica desabilitado durante o envio', async ({ page }) => {
    let envios = 0;
    let liberarEnvio;
    await rotasDoConvite(page, {
      podeConvidar: true,
      convite: (route) => new Promise((resolver) => {
        envios += 1;
        liberarEnvio = () => resolver(json(route, 201, { pendente: true }));
      })
    });
    await page.goto('/pessoas/convidar?empresa=3');
    await preencherFormulario(page);
    const enviar = page.getByRole('button', { name: 'Enviar convite' });
    await enviar.click();
    await expect(enviar).toBeDisabled();
    await expect.poll(() => Boolean(liberarEnvio)).toBe(true);
    await enviar.click({ force: true });
    expect(envios).toBe(1);
    liberarEnvio();
    await expect(page.getByRole('status')).toContainText('Convite enviado.');
    expect(envios).toBe(1);
  });

  test('valor hostil: nome com HTML vai como texto, nunca como elemento, e nenhum diálogo de script abre', async ({ page }) => {
    let corpoEnviado = null;
    let dialogo = false;
    page.on('dialog', (d) => {
      dialogo = true;
      return d.dismiss();
    });
    await rotasDoConvite(page, {
      podeConvidar: true,
      convite: (route) => {
        corpoEnviado = route.request().postDataJSON();
        return json(route, 201, { pendente: true });
      }
    });
    await page.goto('/pessoas/convidar?empresa=3');
    await preencherFormulario(page, { nome: '<img src=x onerror=alert(1)>' });
    await page.getByRole('button', { name: 'Enviar convite' }).click();
    await expect(page.getByRole('status')).toContainText('Convite enviado.');
    expect(corpoEnviado.nome).toBe('<img src=x onerror=alert(1)>');
    await expect(page.locator('img[src="x"]')).toHaveCount(0);
    expect(dialogo).toBe(false);
    await semRolagemHorizontal(page);
  });
});
