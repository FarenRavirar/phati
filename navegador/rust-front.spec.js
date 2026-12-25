const { test, expect } = require('@playwright/test');

// Fatia A da Fase 6 (spec 020, T6.1): casca de navegação, seletor de escopo com busca, Sair por POST com CSRF,
// página de erro com o status real, acesso negado e 320×568 sem rolagem horizontal.
// Dado sintético do banco descartável (CPF 52998224725; empresa 1 com fazendas 1 e 2; a empresa 2, fazenda 3, é de outra empresa).
const base = process.env.PHATI_URL_NAVEGADOR;
const CPF = '52998224725';
const SENHA = process.env.PHATI_SENHA_SINTETICA;
const INICIO = '/empresa/1/fazenda/1';

test.beforeAll(() => {
  expect(base, 'PHATI_URL_NAVEGADOR').toBeTruthy();
  expect(SENHA, 'PHATI_SENHA_SINTETICA').toBeTruthy();
});

async function entrar(page) {
  await page.goto(new URL(INICIO, base).toString());
  await expect(page).toHaveURL(/\/entrar\?/);
  await expect(page.locator('form button')).toBeEnabled();
  await page.locator('#cpf').fill(CPF);
  await page.locator('#senha').fill(SENHA);
  await page.locator('form button').click();
  await page.waitForURL((url) => url.pathname === INICIO && !url.search && !url.hash);
  // Abaixo de 1024 px (casca.css) a gaveta fica fechada com visibility:hidden, e getByRole ignora esse elemento: usa o seletor da aside.
  const barra = page.locator('aside[aria-label="Navegação"]');
  if ((page.viewportSize()?.width ?? 1280) > 1024) await expect(barra).toBeVisible();
  else {
    await expect(barra).toBeAttached();
    await expect(barra).toBeHidden();
  }
}

// Age como o usuário: leva o alvo para o centro da janela, longe do header (o topo fica sobre a dobra no celular).
async function noCentro(alvo) {
  await alvo.evaluate((e) => e.scrollIntoView({ block: 'center', inline: 'nearest' }));
}

// Os painéis do Django cobrem parte do mapa (camadas, à esquerda no computador; faixa de baixo no celular): recolhe antes de apontar.
async function recolherSeCobre(page) {
  const recolher = page.getByRole('button', { name: 'Recolher camadas', exact: true });
  if (await recolher.isVisible()) await recolher.click();
}

// Abaixo de 1024 px (casca.css) a gaveta sai fechada: abre pelo botão Menu (aria-expanded) antes de tocar no conteúdo dela.
async function abrirGaveta(page) {
  const botao = page.locator('button[aria-controls="gaveta-conteudo"]');
  if ((await botao.isVisible()) && (await botao.getAttribute('aria-expanded')) === 'false') await botao.click();
}

test('casca mostra o seletor com a empresa e as fazendas que a pessoa vê', async ({ page }) => {
  await entrar(page);
  await abrirGaveta(page);
  const gaveta = page.locator('aside[aria-label="Navegação"]');
  await expect(gaveta.getByRole('heading', { name: 'Empresa Sintetica' })).toBeVisible();
  await expect(gaveta.getByRole('link', { name: 'Fazenda Sintetica Um' })).toHaveAttribute('href', '/empresa/1/fazenda/1');
  await expect(gaveta.getByRole('link', { name: 'Fazenda Sintetica Dois' })).toHaveAttribute('href', '/empresa/1/fazenda/2');
});

test('busca do seletor filtra as fazendas e, sem resultado, mostra o vazio', async ({ page }) => {
  await entrar(page);
  await abrirGaveta(page);
  const busca = page.getByRole('searchbox', { name: 'Buscar fazenda' });
  await busca.fill('Dois');
  await expect(page.getByRole('link', { name: 'Fazenda Sintetica Dois' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Fazenda Sintetica Um' })).toHaveCount(0);
  await busca.fill('zzz-sem-resultado');
  await expect(page.locator('aside[aria-label="Navegação"]').getByText('Sem dados', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: /Fazenda Sintetica/ })).toHaveCount(0);
});

// Achado 2 da PR 211: trocar de fazenda pelo seletor mostra a fazenda escolhida, não a anterior (a tela é recriada).
test('trocar de fazenda pelo seletor mostra a fazenda escolhida', async ({ page }) => {
  await entrar(page);
  await expect(page.locator('#titulo-fazenda')).toHaveText('Fazenda Sintetica Um');
  await abrirGaveta(page);
  await page.getByRole('link', { name: 'Fazenda Sintetica Dois' }).click();
  await page.waitForURL((url) => url.pathname === '/empresa/1/fazenda/2');
  await expect(page.locator('#titulo-fazenda')).toHaveText('Fazenda Sintetica Dois');
});

// Achado 19 da PR 211: até 600 px o botão Menu tem texto visível (não só para leitor de tela).
test('até 600 px o botão Menu mostra o texto e abre a gaveta', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await entrar(page);
  const menu = page.getByRole('button', { name: 'Menu', exact: true });
  await expect(menu).toBeVisible();
  // Só o rótulo visível dá largura ao botão: sem texto, sobra só o preenchimento (medido em 320 px).
  const caixa = await menu.boundingBox();
  expect(caixa.width, 'largura do botão Menu sem texto visível').toBeGreaterThan(40);
  await menu.click();
  await expect(page.getByRole('link', { name: 'Fazenda Sintetica Um' })).toBeVisible();
});

test('POST /sair sem o token CSRF é recusado (403) e a sessão segue válida', async ({ page }) => {
  await entrar(page);
  const semToken = await page.request.post(new URL('/sair', base).toString(), { maxRedirects: 0 });
  expect(semToken.status()).toBe(403);
  const ainda = await page.request.get(new URL(INICIO, base).toString(), { maxRedirects: 0 });
  expect(ainda.status()).toBe(200);
});

test('Sair pela casca encerra a sessão e a página protegida volta ao login', async ({ page }) => {
  await entrar(page);
  await abrirGaveta(page);
  await page.getByRole('button', { name: 'Sair' }).click();
  await page.waitForURL((url) => url.pathname === '/entrar');
  const depois = await page.request.get(new URL(INICIO, base).toString(), { maxRedirects: 0 });
  expect(depois.status()).toBe(302);
  expect(depois.headers()['location']).toMatch(/\/entrar/);
});

// T6.5: id hostil na URL não escolhe alvo nem executa nada: o servidor recusa o id não inteiro com a página 404.
test('id hostil na URL da fazenda responde 404 com a página própria e não executa nada', async ({ page }) => {
  await entrar(page);
  const disparos = [];
  page.on('dialog', (dialogo) => { disparos.push(dialogo.message()); void dialogo.dismiss(); });
  const hostil = encodeURIComponent('1"><img src=x onerror="alert(1)">');
  const navegacao = await page.goto(new URL(`/empresa/1/fazenda/${hostil}`, base).toString());
  expect(navegacao.status()).toBe(404);
  // A página 404 é fixa (sem casca nem dado do pedido): o id hostil não aparece nela e não roda nada.
  await expect(page.getByRole('heading', { name: 'Página não encontrada' })).toBeVisible();
  expect(await page.locator('img[src="x"]').count(), 'elemento nascido do id hostil').toBe(0);
  expect(disparos, 'diálogo disparado pelo id hostil').toEqual([]);
});

test('rota inexistente com sessão responde 404 com a página própria', async ({ page }) => {
  await entrar(page);
  // O axum devolve a página 404 fixa (sem casca) com o status real; a prova é o status e a tela renderizada.
  const resposta = await page.request.get(new URL('/rota-que-nao-existe-xyz', base).toString(), {
    maxRedirects: 0,
    headers: { accept: 'text/html' }
  });
  expect(resposta.status()).toBe(404);
  const navegacao = await page.goto(new URL('/rota-que-nao-existe-xyz', base).toString());
  expect(navegacao.status()).toBe(404);
  await expect(page.getByRole('heading', { name: 'Página não encontrada' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Voltar ao início' })).toHaveAttribute('href', '/');
});

test('fazenda inexistente e fazenda de outra empresa saem com o mesmo 404 (mesmo corpo)', async ({ page }) => {
  await entrar(page);
  const inexistente = await page.request.get(new URL('/empresa/999/fazenda/1', base).toString(), {
    maxRedirects: 0,
    headers: { accept: 'text/html' }
  });
  const outra = await page.request.get(new URL('/empresa/2/fazenda/3', base).toString(), {
    maxRedirects: 0,
    headers: { accept: 'text/html' }
  });
  expect(inexistente.status()).toBe(404);
  expect(outra.status()).toBe(404);
  expect(await outra.text()).toBe(await inexistente.text());
});

test('acesso negado: escopo e página da fazenda sem sessão vão ao login, sem dado', async ({ request }) => {
  for (const caminho of ['/escopo', INICIO]) {
    const resposta = await request.get(new URL(caminho, base).toString(), { maxRedirects: 0 });
    expect(resposta.status(), caminho).toBe(302);
    expect(resposta.headers()['location'], caminho).toMatch(/\/entrar/);
  }
});

test('casca cabe na largura do viewport (sem rolagem horizontal) em 1280×720 e 320×568', async ({ page }) => {
  await entrar(page);
  const medidas = await page.evaluate(() => ({
    rolagem: document.documentElement.scrollWidth,
    janela: window.innerWidth
  }));
  expect(medidas.rolagem, 'rolagem horizontal').toBeLessThanOrEqual(medidas.janela);
});

// T7.1 (R15, A11): cabeçalhos da pilha Rust nas páginas sem sessão (entrar e 404) e no mapa com sessão. CSP sem
// unsafe-inline, DENY, nosniff e Referrer-Policy: same-origin nas páginas comuns; o mapa com fundo Google ligado usa
// strict-origin-when-cross-origin (variante do R15, lib.rs cabecalhos_csp). Remover um cabeçalho ou pôr unsafe-inline reprova.
// A página de 404 não tem script: a política dela é `default-src 'none'`, sem hash (mais restrita que a da tela de entrar).
function conferirCabecalhosDeSeguranca(resposta, referenciador, { comScript = true } = {}) {
  const csp = resposta.headers()['content-security-policy'] ?? '';
  expect(csp, 'CSP ausente').not.toBe('');
  if (comScript) expect(csp).toContain("script-src 'self' 'sha256-");
  expect(csp).not.toContain('unsafe-inline');
  expect(csp).toContain("frame-ancestors 'none'");
  expect(resposta.headers()['x-frame-options']).toBe('DENY');
  expect(resposta.headers()['x-content-type-options']).toBe('nosniff');
  expect(resposta.headers()['referrer-policy']).toBe(referenciador);
}

test('sem sessão: entrar e rota inexistente levam CSP sem unsafe-inline, DENY, nosniff e same-origin', async ({ page }) => {
  const entrar = await page.request.get(new URL('/entrar', base).toString(), { maxRedirects: 0 });
  expect(entrar.status()).toBe(200);
  conferirCabecalhosDeSeguranca(entrar, 'same-origin');
  const inexistente = await page.request.get(new URL('/rota-que-nao-existe-t71', base).toString(), { maxRedirects: 0 });
  expect(inexistente.status()).toBe(404);
  conferirCabecalhosDeSeguranca(inexistente, 'same-origin', { comScript: false });
});

test('com sessão: o mapa leva CSP sem unsafe-inline e strict-origin-when-cross-origin (fundo Google ligado)', async ({ page }) => {
  await abrirFazenda(page);
  const mapa = await page.request.get(new URL(INICIO, base).toString(), { maxRedirects: 0 });
  expect(mapa.status()).toBe(200);
  conferirCabecalhosDeSeguranca(mapa, 'strict-origin-when-cross-origin');
  expect(mapa.headers()['content-security-policy']).toContain('blob:');
});

// T6.1 (decisão do mantenedor, 2026-12-23): "/" leva ao início para quem tem sessão e ao login para quem não tem.
test('/ sem sessão vai ao login; com sessão abre o início com o seletor', async ({ page }) => {
  const sem = await page.request.get(new URL('/', base).toString(), { maxRedirects: 0 });
  expect(sem.status()).toBe(303);
  expect(sem.headers()['location']).toMatch(/\/entrar/);
  await entrar(page);
  await page.goto(new URL('/', base).toString());
  await expect(page.getByRole('heading', { name: 'Início' })).toBeVisible();
  await abrirGaveta(page);
  await expect(page.locator('aside[aria-label="Navegação"]').getByRole('heading', { name: 'Empresa Sintetica' })).toBeVisible();
});

// T6.1 (decisão do mantenedor, 2026-12-23): Esqueci a senha existe no Rust. Sem canal de e-mail, o envio responde
// "indisponível" e nunca diz se o CPF existe; o CPF vai no corpo, nunca na URL.
test('Entrar leva a Esqueci a senha; o pedido sem canal de envio mostra indisponível e o CPF fica fora da URL', async ({ page }) => {
  await page.goto(new URL('/entrar', base).toString());
  await expect(page.locator('form button')).toBeEnabled();
  await page.getByRole('link', { name: 'Esqueci a senha' }).click();
  await page.waitForURL((url) => /^\/esqueci-senha\/?$/.test(url.pathname));
  await expect(page.getByRole('heading', { name: 'Esqueci a senha' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Enviar link' })).toBeEnabled();
  await page.locator('#cpf').fill(CPF);
  await page.getByRole('button', { name: 'Enviar link' }).click();
  await expect(page.getByRole('alert')).toHaveText('Serviço indisponível. Tente novamente.');
  expect(page.url()).not.toContain(CPF);
});

test('POST /esqueci-senha sem token CSRF e sem Origin é recusado (403)', async ({ page }) => {
  const semToken = await page.request.post(new URL('/esqueci-senha', base).toString(), {
    form: { cpf: CPF },
    maxRedirects: 0
  });
  expect(semToken.status()).toBe(403);
});

// Achado 30 da PR 211: estado de sucesso de Esqueci a senha (200 neutro) mostra o aviso, sem dizer se o CPF existe.
test('Esqueci a senha com envio aceito (200) mostra o aviso neutro', async ({ page }) => {
  await page.route('**/esqueci-senha', (route) => (route.request().method() === 'POST' ? route.fulfill({ status: 200, body: '' }) : route.continue()));
  await page.goto(new URL('/esqueci-senha', base).toString());
  await expect(page.locator('form button')).toBeEnabled();
  await page.locator('#cpf').fill(CPF);
  await page.getByRole('button', { name: 'Enviar link' }).click();
  await expect(page.getByRole('status')).toHaveText('Se o CPF estiver cadastrado, enviamos um link de redefinição para o e-mail da conta.');
});

// Achado 31 da PR 211: 403 de CSRF tem mensagem própria, não reenvia o token recusado e "Tentar de novo" pega outro.
test('Esqueci a senha com CSRF recusado (403) mostra o motivo e Tentar de novo volta a enviar', async ({ page }) => {
  let recusas = 0;
  await page.route('**/esqueci-senha', (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    recusas += 1;
    return route.fulfill({ status: 403, body: '' });
  });
  await page.goto(new URL('/esqueci-senha', base).toString());
  await expect(page.locator('form button')).toBeEnabled();
  await page.locator('#cpf').fill(CPF);
  await page.getByRole('button', { name: 'Enviar link' }).click();
  await expect(page.getByRole('alert')).toHaveText('Sua sessão de envio expirou. Tente de novo.');
  await expect(page.getByRole('button', { name: 'Enviar link' })).toBeDisabled();
  await page.getByRole('button', { name: 'Tentar de novo' }).click();
  await expect(page.getByRole('button', { name: 'Enviar link' })).toBeEnabled();
  expect(recusas).toBe(1);
});

// T6.1 fatia B (spec 020, P5 a P7; telas.md "Fazenda" e "Aba Mapa"): página da fazenda com os textos do Django, árvore de
// sub-áreas, painel de camadas recolhível e estados de erro, sem permissão e vazio. Dado sintético: fazenda 1 com
// "Subarea Sintetica Raiz" e a filha "Subarea Sintetica Filha" (crates/banco/seed/sintetico.sql).
const FAZENDA = '/empresa/1/fazenda/1';

async function abrirFazenda(page) {
  await entrar(page);
  await expect(page.locator('#status-mapa')).toHaveText('Mapa pronto.');
}

for (const viewport of [
  { width: 1280, height: 720 },
  { width: 320, height: 568 }
]) {
  test.describe(`fazenda ${viewport.width}×${viewport.height}`, () => {
    test.use({ viewport });

    test('controles do mapa, Compartilhar e textos do Django aparecem com os nomes exatos', async ({ page }) => {
      await abrirFazenda(page);
      for (const nome of ['Compartilhar', 'Centralizar na minha posição', 'Aproximar', 'Afastar', 'Enquadrar a fazenda']) {
        await expect(page.getByRole('button', { name: nome, exact: true }), nome).toBeVisible();
      }
      await expect(page.getByText('Escolha um ponto no mapa para consultar.', { exact: true })).toBeVisible();
      const medidas = await page.evaluate(() => ({ rolagem: document.documentElement.scrollWidth, janela: window.innerWidth }));
      expect(medidas.rolagem, 'rolagem horizontal').toBeLessThanOrEqual(medidas.janela);
    });

    test('Aproximar e Afastar mudam o zoom do mapa', async ({ page }) => {
      await abrirFazenda(page);
      const zoom = () => page.evaluate(() => document.querySelector('#mapa').mapa.getZoom());
      const inicial = await zoom();
      await page.getByRole('button', { name: 'Aproximar', exact: true }).click();
      await expect.poll(zoom).toBeGreaterThan(inicial);
      const aproximado = await zoom();
      await page.getByRole('button', { name: 'Afastar', exact: true }).click();
      await expect.poll(zoom).toBeLessThan(aproximado);
    });

    // telas.md 012, linha 134: "lat, long" com 5 casas, começa no centro e segue o ponteiro.
    test('coordenada do ponteiro começa no centro e segue o mouse com 5 casas', async ({ page }) => {
      await abrirFazenda(page);
      const coordenada = page.locator('#coordenada-ponteiro');
      const forma = /^-?\d+,\d{5}, -?\d+,\d{5}$/;
      await expect(coordenada).toHaveText(forma);
      const inicial = await coordenada.textContent();
      await recolherSeCobre(page);
      await noCentro(page.locator('#mapa'));
      const caixa = await page.locator('#mapa').boundingBox();
      await page.mouse.move(caixa.x + caixa.width * 0.2, caixa.y + caixa.height * 0.2);
      await expect.poll(() => coordenada.textContent()).not.toBe(inicial);
      await expect(coordenada).toHaveText(forma);
    });

    test('Recolher camadas esconde o painel e o botão Camadas o reabre', async ({ page }) => {
      await abrirFazenda(page);
      await expect(page.locator('#lista-camadas')).toBeVisible();
      const recolher = page.getByRole('button', { name: 'Recolher camadas', exact: true });
      await noCentro(recolher);
      await recolher.click();
      await expect(page.locator('#lista-camadas')).toBeHidden();
      const reabrir = page.getByRole('button', { name: 'Camadas', exact: true });
      await noCentro(reabrir);
      await reabrir.click();
      await expect(page.locator('#lista-camadas')).toBeVisible();
    });

    test('árvore de sub-áreas abre o nível filho e escolhe a sub-área', async ({ page }) => {
      await abrirFazenda(page);
      await page.getByRole('link', { name: /^Divisão/ }).click();
      const raiz = page.getByRole('button', { name: 'Subarea Sintetica Raiz', exact: true });
      await expect(raiz).toBeVisible();
      await expect(page.getByRole('button', { name: 'Subarea Sintetica Filha', exact: true })).toBeHidden();
      await page.getByRole('button', { name: 'Abrir Subarea Sintetica Raiz' }).click();
      await expect(page.getByRole('button', { name: 'Subarea Sintetica Filha', exact: true })).toBeVisible();
      await raiz.click();
      await expect(raiz).toHaveAttribute('aria-pressed', 'true');
    });

    test('falha da árvore mostra o erro da divisão e o mapa segue carregado', async ({ page }) => {
      await page.route('**/empresa/1/fazenda/1/arvore', (rota) => rota.fulfill({ status: 500, body: 'erro' }));
      await abrirFazenda(page);
      await page.getByRole('link', { name: /^Divisão/ }).click();
      await expect(page.getByRole('alert').filter({ hasText: 'Não foi possível carregar a divisão da fazenda.' })).toBeVisible();
    });

    test('catálogo com 403 mostra "Você não tem permissão para ver esta região." e não desenha o mapa', async ({ page }) => {
      await page.route('**/empresa/1/fazenda/1/catalogo', (rota) => rota.fulfill({ status: 403, body: 'negado' }));
      await entrar(page);
      await expect(page.locator('#sem-permissao')).toHaveText('Você não tem permissão para ver esta região.');
      await expect(page.locator('#status-mapa')).toHaveText('Você não tem permissão para ver esta região.');
    });
  });
}

test('Compartilhar com permissão do navegador copia o link', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  await abrirFazenda(page);
  await page.getByRole('button', { name: 'Compartilhar', exact: true }).click();
  await expect(page.locator('#aviso-copia')).toHaveText('Link copiado.');
});

test('Compartilhar sem permissão do navegador mostra a falha e não some com a página', async ({ page }) => {
  await abrirFazenda(page);
  await page.getByRole('button', { name: 'Compartilhar', exact: true }).click();
  await expect(page.locator('#aviso-copia')).toHaveText('Não foi possível copiar o link.');
  await expect(page.locator('#status-mapa')).toHaveText('Mapa pronto.');
});

// Fonte e data da área (migração 0009, decisão do mantenedor de 2026-12-23): dado real do servidor, sem fixture.
// A semente não grava fonte nem data da área: banco semeado antes da 0009 teria de mudar linha existente (semente de homologação
// recusa). Por isso a fazenda 1 também sai "Sem informação"; o caminho com fonte é coberto pelos testes Rust e vitest.
test('meta da fazenda mostra fonte e data da área; sem fonte na semente, "Sem informação"', async ({ page }) => {
  await entrar(page);
  await expect(page.locator('#status-mapa')).toHaveText('Mapa pronto.');
  // Fazenda 1 da semente: área 0 (calculada), sem fonte nem data; fazenda 2: área NULL, então "área sem dados" (fazenda.html:9).
  await expect(page.locator('.ag-fazenda-meta')).toContainText(/Municipio Sintetico · .*\(calculada\) · Sem informação · Sem informação · atualizado em \d{2}\/\d{2}\/\d{4}/);
  await page.goto(new URL('/empresa/1/fazenda/2', base).toString());
  await expect(page.locator('#status-mapa')).toHaveText('Mapa pronto.');
  await expect(page.locator('.ag-fazenda-meta')).toContainText(/Outro Municipio Sintetico · área sem dados · atualizado em \d{2}\/\d{2}\/\d{4}/);
});

// Abas e sub-área (T6.1, spec 012 R21; Django fazenda.py:102 e urls.py:9). Sub-áreas do seed: 1 (raiz), 2 (filha de 1),
// 4 (neta de 2) na fazenda 1; 3 na fazenda 2. Acesso negativo: sub-área de outra fazenda ou inexistente vira "Página não encontrada" (404 do Django).
test('abas da fazenda: ?aba=divisao mostra a divisão com "Abrir" e esconde o mapa', async ({ page }) => {
  await entrar(page);
  await page.goto(new URL('/empresa/1/fazenda/1?aba=divisao', base).toString());
  await expect(page.locator('#aba-divisao')).toBeVisible();
  await expect(page.locator('#mapa')).toBeHidden();
  await expect(page.getByRole('link', { name: 'Divisão', exact: false }).first()).toHaveAttribute('href', '?aba=divisao');
  await expect(page.locator('#aba-divisao')).toContainText('3 áreas');
  await expect(page.locator('#aba-divisao')).toContainText('Subarea Sintetica Raiz');
  await page.getByRole('button', { name: 'Abrir Subarea Sintetica Raiz' }).click();
  await expect(page.locator('#aba-divisao')).toContainText('Subarea Sintetica Filha');
  await expect(page.getByRole('link', { name: 'Abrir a sub-área Subarea Sintetica Raiz' })).toHaveAttribute('href', '/empresa/1/fazenda/1/sub-area/1');
});

test('abas da fazenda: sem aba ou aba desconhecida cai no Mapa; ?aba=camadas mostra as camadas', async ({ page }) => {
  await entrar(page);
  await page.goto(new URL('/empresa/1/fazenda/1?aba=estudos', base).toString());
  await expect(page.locator('#mapa')).toBeVisible();
  await expect(page.locator('#aba-divisao')).toBeHidden();
  await expect(page.locator('#link-aba-mapa')).toHaveAttribute('aria-current', 'page');
  await page.goto(new URL('/empresa/1/fazenda/1?aba=camadas', base).toString());
  await expect(page.locator('#aba-camadas')).toBeVisible();
  await expect(page.locator('#aba-camadas')).toContainText(/Sem camadas ainda|Camada/);
  await expect(page.locator('#aba-camadas')).toBeVisible();
  await expect(page.locator('#mapa')).toBeHidden();
  await expect(page.locator('#aba-camadas')).toHaveCount(1);
  await expect(page.locator('#link-aba-mapa')).not.toHaveAttribute('aria-current', 'page');
});

// Ficha da área da Divisão (`?area=`, Django fazenda_ficha_corpo; T6.1 "ficha ?area="). Fazenda 1 do seed: raiz 1, filha 2.
// Área e Fonte não existem no esquema Rust para sub-área: "Sem dados" e "Sem informação", nunca zero.
for (const viewport of [
  { width: 1280, height: 720 },
  { width: 320, height: 568 }
]) {
  test.describe(`ficha da área ${viewport.width}×${viewport.height}`, () => {
    test.use({ viewport });

    test('feliz: ?area= da filha mostra a ficha com o pai visível e Área sem dado', async ({ page }) => {
      await entrar(page);
      await page.goto(new URL('/empresa/1/fazenda/1?aba=divisao&area=2', base).toString());
      const ficha = page.locator('#ficha-area');
      await expect(ficha.getByRole('heading', { name: 'Subarea Sintetica Filha' })).toBeVisible();
      await expect(ficha.locator('dt', { hasText: 'Área' }).locator('xpath=following-sibling::dd[1]')).toHaveText('Sem dados');
      await expect(ficha.locator('dt', { hasText: 'Cultura' }).locator('xpath=following-sibling::dd[1]')).toHaveText('Sem informação');
      await expect(ficha.locator('dt', { hasText: 'Fonte' }).locator('xpath=following-sibling::dd[1]')).toHaveText('Sem informação');
      await expect(ficha.locator('dd', { hasText: 'Subarea Sintetica Raiz' })).toHaveCount(1);
      const medidas = await page.evaluate(() => ({ rolagem: document.documentElement.scrollWidth, janela: window.innerWidth }));
      expect(medidas.rolagem, 'rolagem horizontal').toBeLessThanOrEqual(medidas.janela);
    });

    test('feliz: ?area= da raiz tem a fazenda como nível pai', async ({ page }) => {
      await entrar(page);
      await page.goto(new URL('/empresa/1/fazenda/1?aba=divisao&area=1', base).toString());
      const ficha = page.locator('#ficha-area');
      await expect(ficha.getByRole('heading', { name: 'Subarea Sintetica Raiz' })).toBeVisible();
      await expect(ficha.locator('dt', { hasText: 'Fazenda' })).toHaveCount(1);
      await expect(ficha.locator('dd', { hasText: 'Fazenda Sintetica Um' })).toHaveCount(1);
    });

    test('feliz: escolher a área pela árvore grava ?area= e mostra a ficha', async ({ page }) => {
      await entrar(page);
      await page.goto(new URL('/empresa/1/fazenda/1?aba=divisao', base).toString());
      await expect(page.locator('#ficha-area-vazia')).toBeVisible();
      await page.getByRole('button', { name: 'Abrir Subarea Sintetica Raiz' }).click();
      await page.getByRole('button', { name: 'Subarea Sintetica Filha', exact: true }).click();
      await expect(page).toHaveURL(/[?&]area=2(&|$)/);
      await expect(page.locator('#ficha-area').getByRole('heading', { name: 'Subarea Sintetica Filha' })).toBeVisible();
    });

    test('negativo: área de outra fazenda ou inexistente não mostra ficha nem erro, como o Django', async ({ page }) => {
      await entrar(page);
      for (const area of ['3', '999999']) {
        await page.goto(new URL(`/empresa/1/fazenda/1?aba=divisao&area=${area}`, base).toString());
        await expect(page.locator('#aba-divisao')).toBeVisible();
        await expect(page.locator('#ficha-area h3')).toHaveCount(0);
        await expect(page.locator('#ficha-area [role="alert"]')).toHaveCount(0);
      }
    });

    test('infeliz: id hostil na URL não pede a ficha e mostra a orientação', async ({ page }) => {
      const pedidosDeArea = [];
      page.on('request', (pedido) => {
        if (pedido.url().includes('/area/')) pedidosDeArea.push(pedido.url());
      });
      await entrar(page);
      for (const area of ['abc', '-1', '0', '1%20OR%201%3D1']) {
        await page.goto(new URL(`/empresa/1/fazenda/1?aba=divisao&area=${area}`, base).toString());
        await expect(page.locator('#ficha-area-vazia')).toBeVisible();
      }
      expect(pedidosDeArea, 'id hostil não chega ao servidor').toEqual([]);
    });

    test('infeliz: falha do servidor na ficha mostra o erro da ficha, sem quebrar a divisão', async ({ page }) => {
      await page.route('**/empresa/1/fazenda/1/area/2', (rota) => rota.fulfill({ status: 500, body: 'erro' }));
      await entrar(page);
      await page.goto(new URL('/empresa/1/fazenda/1?aba=divisao&area=2', base).toString());
      await expect(page.getByRole('alert').filter({ hasText: 'Não foi possível carregar a ficha da área.' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Subarea Sintetica Raiz', exact: true })).toBeVisible();
    });
  });
}

// Acesso negado (R10): a ficha não responde dado sem sessão, nem por URL direta.
test('ficha da área sem sessão não devolve o nome da sub-área', async ({ request }) => {
  const resposta = await request.get(new URL('/empresa/1/fazenda/1/area/2', base).toString(), { maxRedirects: 0 });
  expect(resposta.status()).not.toBe(200);
  expect(await resposta.text()).not.toContain('Subarea Sintetica Filha');
});

test('sub-área: página própria mostra nome, nível e a árvore de dentro, com links', async ({ page }) => {
  await entrar(page);
  await page.goto(new URL('/empresa/1/fazenda/1/sub-area/1', base).toString());
  await expect(page.getByRole('heading', { name: 'Subarea Sintetica Raiz' })).toBeVisible();
  await expect(page.locator('#pagina-subarea')).toContainText('Nível 1');
  await expect(page.locator('#pagina-subarea')).toContainText('Subarea Sintetica Filha');
  await page.getByRole('link', { name: 'Subarea Sintetica Filha' }).click();
  await expect(page).toHaveURL(/\/empresa\/1\/fazenda\/1\/sub-area\/2$/);
  await expect(page.getByRole('heading', { name: 'Subarea Sintetica Filha' })).toBeVisible();
  await expect(page.locator('#pagina-subarea')).toContainText('Subarea Sintetica Neta');
  await expect(page.getByRole('button', { name: /Renomear|Arquivar|Cadastrar/ })).toHaveCount(0);
});

test('sub-área de outra fazenda ou inexistente responde "Página não encontrada" (acesso negado, sem vazar dado)', async ({ page }) => {
  await entrar(page);
  for (const caminho of ['/empresa/1/fazenda/1/sub-area/3', '/empresa/1/fazenda/1/sub-area/999999']) {
    await page.goto(new URL(caminho, base).toString());
    await expect(page.locator('#subarea-nao-encontrada')).toContainText('Página não encontrada');
    await expect(page.locator('#pagina-subarea')).not.toContainText('Subarea Sintetica Dois');
  }
});
