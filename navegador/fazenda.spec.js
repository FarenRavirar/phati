'use strict';
// Página da fazenda (R11): nome, empresa, árvore em leitura, estado vazio de camadas; acesso negado por URL direta.
const { test, expect } = require('@playwright/test');
const { dados, novoContexto, entrar, semRolagemHorizontal, acessivel, abrirMenu, caberNoBotao, TEXTO_LONGO, conferirTela, capturar } = require('./apoio.js');

const url = (empresa, fazenda) => `/empresa/${empresa}/fazenda/${fazenda}/`;

// Anexos, "Mais ações" e armazenamento na ficha da fazenda (016 T7.1; R7, R21, R24, R26; telas §1, §8, §9 e §10).
const URL_A1 = url(dados.empresa_a, dados.fazendas_a[0]);
const URL_A3 = url(dados.empresa_a, dados.fazendas_a[2]);
const MENSAGEM_DE_BLOQUEIO = 'Cota de armazenamento da fazenda excedida';
// Entrada do menu "Mais ações" no DOM: o servidor só a renderiza para quem tem a ação, então a checagem não depende de o menu estar aberto.
const entradaDoMenu = (pagina, rotulo) => pagina.locator('.ag-mais-acoes-lista a', { hasText: new RegExp(`^${rotulo}$`) });

test('mostra nome, empresa, árvore de três níveis e a região de camadas', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  await page.goto(url(dados.empresa_a, dados.fazendas_a[0]));
  await expect(page.getByRole('heading', { name: 'Fazenda Inventada A1', level: 1 })).toBeVisible();
  // O nome da empresa fica no seletor de escopo da sidebar (fora de <main>); em 320 a sidebar é a gaveta, então abre antes.
  await abrirMenu(page);
  await expect(page.locator('.ag-escopo').getByText('Empresa Inventada A')).toBeVisible();
  // A gaveta aberta cobre a página (spec 012, R15): Esc a fecha e devolve o foco ao botão antes de tocar nas abas. Em 1280 não há gaveta.
  if (await page.locator('[data-abrir-menu]').isVisible()) {
    await page.keyboard.press('Escape');
    await expect(page.locator('[data-abrir-menu]')).toBeFocused();
  }
  // A árvore é da aba Divisão (spec 012, R21); a aba Mapa é a padrão e leva as camadas.
  const abas = page.getByRole('navigation', { name: 'Seções da fazenda' });
  await abas.getByRole('link', { name: 'Divisão' }).click();
  for (const nome of ['Talhao 1', 'Gleba 1', 'Lote 1']) await expect(page.getByText(nome)).toBeVisible();
  await abas.getByRole('link', { name: 'Mapa' }).click();
  // Com a flag do mapa ligada (job `navegador`) as camadas chegam e o "Sem camadas ainda." some; sem a flag ele fica (test_mapa.py).
  await expect(page.getByRole('heading', { name: 'Camadas', level: 2 })).toBeVisible();
  await abrirMenu(page);
  await expect(page.getByRole('link', { name: 'Fazendas', exact: true })).toHaveAttribute('aria-current', 'true');
  await semRolagemHorizontal(page);
  await acessivel(page);
});

test('painel, controles e coordenadas do mapa não se sobrepõem, a ficha não cobre o painel acima de 48 rem, e o painel recolhe (R11, R22)', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  await page.goto(url(dados.empresa_a, dados.fazendas_a[0]));
  // As camadas chegam depois da página e o painel cresce: medir as caixas antes disso dá layout de transição (intermitente na suíte inteira).
  await expect(page.locator('[data-mapa]')).toHaveAttribute('data-mapa-pronto', 'sim');
  await expect(page.locator('.ag-camadas [data-camada]').first()).toBeVisible();
  // A ficha só aparece com um toque no mapa; aqui ela é exposta só para medir a sobreposição (o toque real está em mapa.spec.js).
  await page.evaluate(() => { document.querySelector('[data-ficha-flutuante]').hidden = false; });
  // As coordenadas estão dentro do grupo de controles: compara-se cada uma com o painel, e o grupo com a ficha (o grupo contém as coordenadas).
  const seletores = { painel: '.ag-camadas', controles: '.ag-mapa-controles', coordenadas: '.ag-mapa-coordenadas', ficha: '[data-ficha-flutuante]' };
  const caixas = {};
  for (const [nome, seletor] of Object.entries(seletores)) {
    await expect(page.locator(seletor)).toBeVisible();
    caixas[nome] = await page.locator(seletor).boundingBox();
  }
  // Em tela estreita a ficha é uma folha por cima do painel e dos controles (telas §4, linha 140): essa sobreposição é o desenho, e a
  // geometria da folha é medida em mapa.spec.js. Aqui só o que deve ficar separado: painel, controles e coordenadas.
  const estreito = (page.viewportSize()?.width ?? 1280) <= 768;
  const pares = estreito
    ? [['painel', 'controles'], ['painel', 'coordenadas']]
    : [['painel', 'controles'], ['painel', 'coordenadas'], ['painel', 'ficha'], ['controles', 'ficha']];
  for (const [primeiro, segundo] of pares) {
    {
      const a = caixas[primeiro];
      const b = caixas[segundo];
      const separadas = a.x + a.width <= b.x + 0.5 || b.x + b.width <= a.x + 0.5 || a.y + a.height <= b.y + 0.5 || b.y + b.height <= a.y + 0.5;
      expect(separadas, `${primeiro} e ${segundo} se sobrepõem`).toBe(true);
    }
  }
  // A ficha exposta acima cobre o painel em tela estreita: fecha-a antes de usar o painel (é o que a pessoa faria).
  await page.getByRole('button', { name: 'Fechar ficha' }).click();
  await page.getByRole('button', { name: 'Recolher camadas' }).click();
  await expect(page.locator('.ag-camadas')).toBeHidden();
  await page.getByRole('button', { name: 'Camadas', exact: true }).click();
  await expect(page.locator('.ag-camadas [data-camada]').first()).toBeVisible();
  await semRolagemHorizontal(page);
  await acessivel(page);
});

test('botão de resultado da consulta quebra texto longo e cabe no painel (regressão, nowrap do pacote)', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  await page.goto(url(dados.empresa_a, dados.fazendas_a[0]));
  // A ficha flutuante nasce oculta: expõe-a para medir o botão no painel (o toque real está em mapa.spec.js).
  await page.evaluate(() => { document.querySelector('[data-ficha-flutuante]').hidden = false; });
  const regiao = page.locator('[data-conteudo-de="consulta"]');
  await expect(page.locator('[data-ficha-flutuante]')).toBeVisible();
  // Mesma marcação que mapa.js monta para cada resultado (`ag-botao consulta-botao`); o texto longo é o caso que o painel precisa aguentar.
  await regiao.evaluate((r, textos) => {
    const lista = document.createElement('ul');
    lista.className = 'lista-consulta';
    for (const texto of textos) {
      const item = document.createElement('li');
      item.className = 'consulta-item';
      const b = document.createElement('button');
      b.className = 'ag-botao consulta-botao';
      b.type = 'button';
      b.dataset.variante = 'secundario';
      b.dataset.tamanho = 'md';
      b.textContent = texto;
      item.append(b);
      lista.append(item);
    }
    r.append(lista);
  }, ['Curto', TEXTO_LONGO]);
  // O botão de camada (`ag-botao botao-camada`, mapa.js) segue a mesma regra: mínimo de 44 px mesmo com o texto curto.
  await regiao.evaluate((r) => {
    const b = document.createElement('button');
    b.className = 'ag-botao botao-camada';
    b.type = 'button';
    b.dataset.variante = 'secundario';
    b.dataset.tamanho = 'md';
    b.textContent = 'Curta';
    r.append(b);
  });
  const botoes = regiao.locator('.consulta-botao');
  const curto = await caberNoBotao(botoes.nth(0));
  const longo = await caberNoBotao(botoes.nth(1));
  const camada = await caberNoBotao(regiao.locator('.botao-camada'));
  expect(camada.altura, 'botão de camada abaixo de 44 px').toBeGreaterThanOrEqual(44);
  expect(curto.altura, 'botão curto fica no mínimo de 44 px').toBeCloseTo(44, 0);
  expect(longo.altura, 'botão longo não fica abaixo de 44 px').toBeGreaterThanOrEqual(44);
  const painel = await page.locator('[data-ficha-flutuante]').boundingBox();
  const caixa = await botoes.nth(1).boundingBox();
  expect(caixa.width, 'botão longo passa da largura da ficha').toBeLessThanOrEqual(painel.width + 0.5);
  await semRolagemHorizontal(page);
});

test('Compartilhar copia o endereço da fazenda e confirma em Aviso (R31)', async ({ page }) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await entrar(page, dados.administradora_a.cpf);
  await page.goto(url(dados.empresa_a, dados.fazendas_a[0]));
  await page.getByRole('button', { name: 'Compartilhar' }).click();
  await expect(page.getByText('Link copiado.')).toBeVisible();
  const copiado = await page.evaluate(() => navigator.clipboard.readText());
  expect(copiado).toContain(`/empresa/${dados.empresa_a}/fazenda/${dados.fazendas_a[0]}/`);
});

test('fazenda de outra empresa dá 404 sem revelar nome (URL direta)', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  const resposta = await page.goto(url(dados.empresa_b, dados.fazenda_b));
  expect(resposta.status()).toBe(404);
  await expect(page.getByText('Inventada B')).toHaveCount(0);
});

test('pessoa sem acesso recebe 404 na fazenda existente (URL direta)', async ({ page }) => {
  await entrar(page, dados.sem_acesso.cpf);
  const resposta = await page.goto(url(dados.empresa_a, dados.fazendas_a[0]));
  expect(resposta.status()).toBe(404);
  await expect(page.getByText('Inventada A')).toHaveCount(0);
});

// Regressão do topo (spec 012, R13; axe color-contrast): com o mapa rolado por baixo do topo, o topo tem de ser sólido. Com 92% de branco,
// a trilha em texto terciário ficava a 4,31:1 sobre o mapa tingido. Antes da correção este teste falha.
test('topo sólido com o mapa rolado por baixo dele: a trilha segue legível (axe, R13)', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  await page.goto(url(dados.empresa_a, dados.fazendas_a[1]));
  await expect(page.locator('[data-mapa]')).toHaveAttribute('data-mapa-pronto', 'sim');
  await page.locator('[data-mapa]').evaluate((mapa) => mapa.scrollIntoView({ block: 'start' }));
  const fundo = await page.locator('.ag-topo').evaluate((topo) => getComputedStyle(topo).backgroundColor);
  expect(fundo, 'topo com transparência deixa o mapa tingir a trilha').toBe('rgb(255, 255, 255)');
  await acessivel(page);
});

// Abas Camadas e Divisão (spec 012, R23; telas.md §4): a tabela ou o vazio, e a ficha da área escolhida pelo nó.
test('aba Camadas traz o título do painel e a Divisão mostra a ficha da área escolhida, sem sobrepor (R23)', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  await page.goto(`${url(dados.empresa_a, dados.fazendas_a[0])}?aba=camadas`);
  await expect(page.getByRole('heading', { name: 'Camadas da fazenda', level: 2 })).toBeVisible();
  await expect(page.getByText(/Sem camadas ainda|Feições/).first()).toBeVisible(); // tabela com a coluna Feições ou o vazio
  await semRolagemHorizontal(page);
  await acessivel(page);
  await page.goto(`${url(dados.empresa_a, dados.fazendas_a[0])}?aba=divisao`);
  await expect(page.getByText('Escolha uma área na árvore para ver a ficha, as fontes e as ressalvas.')).toBeVisible();
  await page.getByRole('link', { name: /^Gleba 1/ }).click(); // o nó escolhe a área; o nome acessível traz também "Sem dados" (a área)
  await expect(page.locator('.ag-ficha-area')).toBeVisible();
  await expect(page.locator('.ag-ficha-area dd', { hasText: 'Sem dados' }).first()).toBeVisible(); // área sem vigência: "Sem dados"
  await expect(page.getByRole('link', { name: 'Abrir', exact: true })).toBeVisible();
  await semRolagemHorizontal(page);
  await acessivel(page);
});

// Árvore da Divisão (spec 012, telas.md §4, linha 147): a seta recolhe sem trocar de página; a tecla recolhe e abre; o nome escolhe
// (troca a URL) e o nó escolhido chega recolhido. Sem JS a árvore fica aberta (`test_fazenda.py`, marcação server-side).
test('árvore da Divisão: a seta e a tecla recolhem sem trocar de página, e o nome escolhe e chega recolhido (telas §4)', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  await page.goto(`${url(dados.empresa_a, dados.fazendas_a[0])}?aba=divisao`);
  const gleba = page.getByRole('link', { name: /^Gleba 1/ });
  await expect(page.getByText('Lote 1', { exact: true })).toBeVisible();
  await expect(gleba).toHaveAttribute('aria-expanded', 'true');
  // Seta do mouse: recolhe o ramo e fica na mesma página.
  const antes = page.url();
  await gleba.locator('.ag-arvore-seta').click();
  await expect(page.getByText('Lote 1', { exact: true })).toBeHidden();
  await expect(gleba).toHaveAttribute('aria-expanded', 'false');
  expect(page.url(), 'a seta não pode trocar de página').toBe(antes);
  await gleba.locator('.ag-arvore-seta').click();
  await expect(page.getByText('Lote 1', { exact: true })).toBeVisible();
  // Teclado: seta para a esquerda recolhe, para a direita abre.
  await gleba.focus();
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByText('Lote 1', { exact: true })).toBeHidden();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByText('Lote 1', { exact: true })).toBeVisible();
  // Nome: escolhe (a URL ganha `area=`) e o nó escolhido chega recolhido.
  await gleba.click();
  await expect(page).toHaveURL(/[?&]area=\d+/);
  await expect(page.getByRole('link', { name: /^Gleba 1/ })).toHaveAttribute('aria-current', 'true');
  await expect(page.getByText('Lote 1', { exact: true })).toBeHidden();
  await acessivel(page);
});

// --- Contagem de anexos na ficha e na lista de fazendas (decisão do mantenedor, 2026-12-06): só para quem baixa ---
// Compara a ficha com a lista para a mesma fazenda (sem número fixo do seed); quem não baixa não vê número nenhum (ausente ≠ zero).
const numeroDeAnexos = (texto) => texto.match(/(\d+) anexos?/)?.[1];

test('contagem de anexos: ficha e lista mostram o mesmo número a quem baixa, e nenhum número a quem não baixa', async ({ browser }) => {
  const casos = [
    { nome: 'Administradora da empresa', pessoa: dados.administradora_a, baixa: true },
    { nome: 'Técnico com baixar, sem categoria', pessoa: dados.papeis.tecnico_com_baixar, baixa: false },
    { nome: 'Técnico sem baixar', pessoa: dados.papeis.tecnico_sem_baixar, baixa: false },
  ];
  for (const caso of casos) {
    const contexto = await novoContexto(browser);
    try {
      const pagina = await contexto.newPage();
      await entrar(pagina, caso.pessoa.cpf);
      await pagina.goto(URL_A1);
      await expect(pagina.getByRole('heading', { name: 'Fazenda Inventada A1', level: 1 })).toBeVisible();
      const ficha = (await pagina.locator('.ag-painel-sub').allTextContents()).join(' ');
      // A lista é paginada (25) e ordenada por nome; outros specs criam fazendas antes de "Inventada" na empresa A. Por isso a busca (como em empresas.spec.js).
      await pagina.goto('/empresas/?busca=Inventada');
      const linha = pagina.locator('.ag-tabela tbody tr', { hasText: 'Fazenda Inventada A1' });
      await expect(linha).toHaveCount(1);
      const lista = (await linha.locator('.ag-celula-sub').allTextContents()).join(' ');
      if (caso.baixa) {
        expect(numeroDeAnexos(ficha), `ficha para ${caso.nome}`).toBeDefined();
        expect(numeroDeAnexos(lista), `lista para ${caso.nome}`).toBe(numeroDeAnexos(ficha));
      } else {
        expect(numeroDeAnexos(ficha), `ficha para ${caso.nome}`).toBeUndefined();
        expect(numeroDeAnexos(lista), `lista para ${caso.nome}`).toBeUndefined();
      }
    } finally {
      await contexto.close();
    }
  }
});

// --- Mais ações da fazenda: cada entrada só para quem tem a ação (R21, R24; telas §8 e §9) ---

const quemVeEntradas = [
  { nome: 'Administradora da empresa', pessoa: dados.administradora_a, armazenamento: true, categorias: true },
  { nome: 'Administrador só de fazenda', pessoa: dados.papeis.administrador_fazenda, armazenamento: false, categorias: true },
  { nome: 'Curador de fazenda', pessoa: dados.papeis.curador_fazenda, armazenamento: false, categorias: true },
  { nome: 'Técnico com baixar', pessoa: dados.papeis.tecnico_com_baixar, armazenamento: false, categorias: false },
  { nome: 'Técnico sem baixar', pessoa: dados.papeis.tecnico_sem_baixar, armazenamento: false, categorias: false },
];

test('Mais ações: "Armazenamento" só com ajustar_cota e "Categorias de documento" só com gerenciar_categoria (R21, R24)', async ({ browser }) => {
  for (const caso of quemVeEntradas) {
    const contexto = await novoContexto(browser);
    try {
      const pagina = await contexto.newPage();
      await entrar(pagina, caso.pessoa.cpf);
      await pagina.goto(URL_A1);
      await expect(pagina.getByRole('heading', { name: 'Fazenda Inventada A1', level: 1 })).toBeVisible();
      expect(await entradaDoMenu(pagina, 'Armazenamento').count(), `"Armazenamento" para ${caso.nome}`).toBe(caso.armazenamento ? 1 : 0);
      expect(await entradaDoMenu(pagina, 'Categorias de documento').count(), `"Categorias de documento" para ${caso.nome}`).toBe(caso.categorias ? 1 : 0);
    } finally {
      await contexto.close();
    }
  }
});

test('Mais ações: a entrada "Armazenamento" abre a tela de armazenamento da empresa (telas §9)', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  await page.goto(URL_A1);
  const menu = page.locator('details.ag-mais-acoes').filter({ has: page.locator('.ag-mais-acoes-lista a', { hasText: /^Armazenamento$/ }) });
  await menu.locator('summary').click();
  await menu.getByRole('link', { name: 'Armazenamento', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Armazenamento', level: 1 })).toBeVisible();
  await conferirTela(page);
});

// --- Seção Anexos da ficha: só com baixar_documento e categoria (R7, R15; telas §1) ---

// A concessão do Técnico com baixar, no seed, não traz categoria de dado: `conceder` grava só as categorias pedidas (medido
// no `delegacao.py`, "Ninguém concede categoria que não tem"). Sem categoria a seção não sai, mesmo com `baixar_documento`.
test('seção Anexos: com baixar_documento e categoria aparece; sem categoria ou sem baixar_documento, a seção e a tabela não saem (R7, R15)', async ({ browser }) => {
  const contexto = await novoContexto(browser);
  try {
    const pagina = await contexto.newPage();
    await entrar(pagina, dados.administradora_a.cpf);
    await pagina.goto(URL_A1);
    await expect(pagina.getByRole('table', { name: 'Anexos', exact: true })).toContainText('Documento ativo sintético');
  } finally {
    await contexto.close();
  }
  for (const pessoa of [dados.papeis.tecnico_com_baixar, dados.papeis.tecnico_sem_baixar]) {
    const contexto2 = await novoContexto(browser);
    try {
      const pagina = await contexto2.newPage();
      await entrar(pagina, pessoa.cpf);
      await pagina.goto(URL_A1);
      await expect(pagina.getByRole('heading', { name: 'Fazenda Inventada A1', level: 1 })).toBeVisible();
      await expect(pagina.getByRole('table', { name: 'Anexos', exact: true })).toHaveCount(0);
      await expect(pagina.getByText('Documento ativo sintético')).toHaveCount(0);
      await expect(pagina.getByRole('link', { name: 'Enviar anexo', exact: true })).toHaveCount(0);
    } finally {
      await contexto2.close();
    }
  }
});

// Positivo do Técnico (016 T7.1): `baixar_documento` mais a categoria de dado na A3 mostra a seção. A revisão em análise fica
// de fora (A8: sem `ver_revisao_em_analise`) e a vigente aparece com o link de baixar.
test('seção Anexos da A3: Técnico com baixar_documento e categoria vê a seção e a revisão vigente, sem a em análise (R7, R8, A8)', async ({ page }) => {
  await entrar(page, dados.papeis.tecnico_com_categoria_a3.cpf);
  await page.goto(URL_A3);
  await expect(page.getByRole('heading', { name: 'Fazenda Inventada A3', level: 1 })).toBeVisible();
  const tabela = page.getByRole('table', { name: 'Anexos', exact: true });
  await expect(tabela).toBeVisible();
  await expect(tabela.locator('tbody tr').filter({ hasText: 'Anexo da revisão vigente' }).getByRole('link', { name: 'Baixar', exact: true })).toBeVisible();
  await expect(tabela.locator('tbody tr').filter({ hasText: 'Anexo da revisão em análise' })).toHaveCount(0);
  await conferirTela(page);
  await capturar(page, 'fazenda-a3-tecnico-com-categoria');
});

// --- A3 com cota abaixo do uso: o aviso não esconde o download (A22, A23; telas §9) ---

test('A3 com cota abaixo do uso: o download segue na ficha e o envio novo é bloqueado na hora de enviar (A22, A23)', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  await page.goto(URL_A3);
  await expect(page.getByRole('heading', { name: 'Fazenda Inventada A3', level: 1 })).toBeVisible();
  // O download da revisão vigente (fora do envio) continua na lista da ficha, com o link de baixar.
  const linhaVigente = page.getByRole('table', { name: 'Anexos', exact: true }).locator('tbody tr').filter({ hasText: 'Anexo da revisão vigente' });
  await expect(linhaVigente.getByRole('link', { name: 'Baixar', exact: true })).toHaveAttribute('href', `/anexos/${dados.documentos.vigente_a3}/baixar`);
  await expect(page.getByRole('link', { name: 'Enviar anexo', exact: true })).toBeVisible();

  // O bloqueio aparece no envio, e não apaga nem esconde nada da ficha.
  await page.goto(`${URL_A3}documentos`);
  await page.getByLabel('Categoria do documento').selectOption({ label: 'Categoria sintética' });
  await page.getByLabel('Categoria do dado').selectOption({ label: 'Dado sintético' });
  await page.locator('#arquivo').setInputFiles({ name: 'bloqueado-sintetico.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n% sintetico\n') });
  await page.locator('#enviar-anexo').click();
  await expect(page.getByText(MENSAGEM_DE_BLOQUEIO)).toBeVisible();
  // A cota da A3 é de 1 byte e o uso são KiB: a mensagem lê os dois em MB exato (R25). Antes da correção saía "uso 0 MB de 0 MB".
  await expect(page.getByRole('alert')).toContainText(/uso 0,\d+ MB de 0,000001 MB/);
  await page.goto(URL_A3);
  await expect(linhaVigente.getByRole('link', { name: 'Baixar', exact: true })).toBeVisible();
  await conferirTela(page);
  await capturar(page, 'fazenda-a3-cota-abaixo');
});

// --- Entrada global de armazenamento na lista de fazendas: só a plataforma (R26; telas §10) ---

test('fazendas: "Armazenamento da plataforma" aparece só para o Administrador da plataforma, e a entrada leva à tela global', async ({ page }) => {
  await entrar(page, dados.plataforma.cpf);
  await page.goto('/empresas/');
  const menu = page.locator('details.ag-mais-acoes').filter({ has: page.locator('.ag-mais-acoes-lista a', { hasText: /^Armazenamento da plataforma$/ }) });
  await menu.locator('summary').click();
  await menu.getByRole('link', { name: 'Armazenamento da plataforma', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Armazenamento da plataforma', level: 1 })).toBeVisible();
  await conferirTela(page);
});

test('fazendas: o Administrador da empresa não vê "Armazenamento da plataforma" (R26, A23)', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  const resposta = await page.goto('/empresas/');
  expect(resposta.status()).toBe(200);
  await expect(entradaDoMenu(page, 'Armazenamento da plataforma')).toHaveCount(0);
});
