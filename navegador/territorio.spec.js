'use strict';
// Gestão do território (spec 003, R9 a R12, R30): criar, renomear, arquivar e desarquivar pelas telas, nos dois tamanhos,
// com axe e sem rolagem horizontal; e o acesso negado por URL direta. O Administrador da plataforma cria uma empresa
// própria de cada projeto e muda só ela: os dois projetos rodam ao mesmo tempo e os outros testes contam as fazendas
// das empresas A e B, que aqui nunca mudam.
const { test, expect } = require('@playwright/test');
const { dados, turmaDe, entrar, semRolagemHorizontal, acessivel, cpfSintetico } = require('./apoio.js');

async function conferirTela(pagina) {
  await semRolagemHorizontal(pagina);
  await acessivel(pagina);
}

test('plataforma cria empresa; o Administrador cadastra, nomeia níveis, renomeia, arquiva e desarquiva', async ({ page }, informacoes) => {
  const projeto = informacoes.project.name;
  const nome = `Fazenda E2E ${projeto}`;
  const renomeada = `${nome} renomeada`;
  await entrar(page, dados.plataforma.cpf);

  await page.goto('/empresas/nova');
  await expect(page.getByRole('heading', { name: 'Nova empresa', level: 1 })).toBeVisible();
  await conferirTela(page);
  await page.getByLabel('Nome da empresa').fill(`Empresa E2E ${projeto}`);
  await page.getByLabel('Nome do primeiro Administrador').fill('Administrador E2E');
  await page.getByLabel('E-mail do Administrador').fill(`e2e-${projeto}@exemplo.test`);
  await page.getByLabel('CPF do Administrador').fill(cpfSintetico(projeto.startsWith('computador') ? 700000001 : 700000002));
  await page.getByRole('button', { name: 'Criar empresa' }).click();
  await expect(page.getByRole('heading', { name: 'Empresa criada', level: 1 })).toBeVisible();
  await expect(page.getByText('Anote a senha temporária agora')).toBeVisible();
  await conferirTela(page);
  await page.getByRole('link', { name: 'Abrir a empresa' }).click();

  await page.locator('summary[aria-label="Mais ações"]').click();
  await page.locator('.ag-mais-acoes-lista').getByRole('link', { name: 'Nomes dos níveis da divisão' }).click();
  await expect(page.getByRole('heading', { name: 'Nomes dos níveis da divisão', level: 1 })).toBeVisible();
  await conferirTela(page);
  await page.getByLabel('Nome do nível 1').fill('Quadra');
  await page.getByRole('button', { name: 'Salvar nomes' }).click();

  await page.locator('summary[aria-label="Mais ações"]').click();
  await page.locator('.ag-mais-acoes-lista').getByRole('link', { name: 'Cadastrar fazenda' }).click();
  await expect(page.getByRole('heading', { name: 'Nova fazenda', level: 1 })).toBeVisible();
  await conferirTela(page);
  await page.getByLabel('Nome da fazenda').fill('   ');
  await page.getByRole('button', { name: 'Cadastrar fazenda' }).click();
  await expect(page.getByText(/Informe um nome/)).toBeVisible();
  await expect(page.getByLabel('Nome da fazenda')).toHaveAttribute('aria-invalid', 'true');
  await conferirTela(page);
  await page.getByLabel('Nome da fazenda').fill(nome);
  await page.getByRole('button', { name: 'Cadastrar fazenda' }).click();
  await expect(page.getByRole('heading', { name: nome, level: 1, exact: true })).toBeVisible();
  // A página abre na aba Mapa; a árvore e o "Sem sub-áreas" são da aba Divisão (spec 012, R21).
  await page.getByRole('navigation', { name: 'Seções da fazenda' }).getByRole('link', { name: 'Divisão' }).click();
  await expect(page.getByText('Sem sub-áreas cadastradas.')).toBeVisible();
  await conferirTela(page);

  await page.locator('summary[aria-label="Mais ações"]').click();
  await page.locator('.ag-mais-acoes-lista').getByRole('link', { name: 'Cadastrar sub-área' }).click();
  await expect(page.getByRole('heading', { name: 'Nova sub-área', level: 1 })).toBeVisible();
  await expect(page.getByLabel('Nome de quadra')).toBeVisible(); // o nome do nível configurado aparece na criação (R10)
  await conferirTela(page);
  await page.getByLabel('Nome de quadra').fill('Quadra E2E');
  await page.getByRole('button', { name: 'Cadastrar quadra' }).click();
  await page.getByRole('navigation', { name: 'Seções da fazenda' }).getByRole('link', { name: 'Divisão' }).click();
  await expect(page.getByRole('link', { name: 'Quadra E2E' })).toBeVisible();

  await page.getByRole('link', { name: 'Quadra E2E' }).click(); // o nó escolhe a área na própria aba (telas.md §4 Divisão)
  await expect(page.locator('.ag-ficha-area')).toBeVisible();
  await page.getByRole('link', { name: 'Abrir', exact: true }).click(); // "Abrir" da ficha leva à página da sub-área
  await expect(page.getByRole('heading', { name: 'Quadra E2E', level: 1, exact: true })).toBeVisible();
  await page.locator('summary[aria-label="Mais ações"]').click(); // as ações da sub-área ficam no "Mais ações" do cabeçalho
  await expect(page.getByRole('link', { name: 'Cadastrar dentro desta' })).toBeVisible();
  await conferirTela(page);
  await page.getByRole('link', { name: 'Voltar à fazenda' }).click();

  await page.locator('summary[aria-label="Mais ações"]').click();
  await page.locator('.ag-mais-acoes-lista').getByRole('link', { name: 'Renomear fazenda' }).click();
  await conferirTela(page);
  await page.getByLabel('Nome', { exact: true }).fill(renomeada);
  await page.getByRole('button', { name: 'Salvar nome' }).click();
  await expect(page.getByRole('heading', { name: renomeada, level: 1, exact: true })).toBeVisible();

  await page.locator('summary[aria-label="Mais ações"]').click();
  await page.locator('.ag-mais-acoes-lista').getByRole('link', { name: 'Arquivar fazenda' }).click();
  await expect(page.getByText('Nada é apagado.')).toBeVisible();
  await conferirTela(page);
  await page.getByRole('button', { name: 'Arquivar' }).click();
  await expect(page.getByText('Fazenda arquivada', { exact: true })).toBeVisible();
  await expect(page.getByText('Só leitura. Desarquive para editar.')).toBeVisible();
  await expect(page.locator('.ag-mais-acoes-lista').getByRole('link', { name: 'Renomear fazenda' })).toHaveCount(0);
  await conferirTela(page);

  await page.goto('/arquivadas/');
  await expect(page.getByRole('link', { name: renomeada })).toBeVisible();
  await conferirTela(page);

  // A lista de arquivadas é compartilhada pelos projetos e por rodadas antigas: o Desarquivar é o da linha desta fazenda.
  await page.getByRole('row').filter({ has: page.getByRole('link', { name: renomeada, exact: true }) }).getByRole('link', { name: 'Desarquivar' }).click();
  await page.getByRole('button', { name: 'Desarquivar' }).click();
  await expect(page.getByRole('heading', { name: renomeada, level: 1, exact: true })).toBeVisible(); // a página da fazenda, não a confirmação
  await expect(page.getByText('Fazenda arquivada', { exact: true })).toHaveCount(0);
  await page.locator('summary[aria-label="Mais ações"]').click();
  await expect(page.locator('.ag-mais-acoes-lista').getByRole('link', { name: 'Renomear fazenda' })).toBeVisible();
});

test('pessoa só de leitura não vê ações e recebe 403 por URL direta; sem acesso recebe 404', async ({ page }, informacoes) => {
  const turma = turmaDe(informacoes);
  const casa = `/empresa/${dados.empresa_a}/`;
  await entrar(page, turma.usuaria.cpf);
  await page.goto(`${casa}fazenda/${dados.fazendas_a[0]}/`);
  await expect(page.getByRole('link', { name: /^(Cadastrar|Renomear|Arquivar)/ })).toHaveCount(0);
  for (const caminho of ['fazenda/nova', 'editar', 'niveis', 'arquivar', `fazenda/${dados.fazendas_a[0]}/editar`]) {
    const resposta = await page.goto(`${casa}${caminho}`);
    expect(resposta.status(), caminho).toBe(403);
  }
  await page.context().clearCookies();
  await entrar(page, dados.sem_acesso.cpf);
  expect((await page.goto(`${casa}fazenda/nova`)).status()).toBe(404);
});

// Telas da T10.2 no molde AgriOn (spec 012, telas.md §7 e §10): formulário dentro do painel, confirmação de arquivar com botão
// de perigo e os efeitos em lista, arquivadas em tabela, senha temporária em `ag-mono`; nos dois tamanhos, com axe e sem
// rolagem horizontal. A pessoa de leitura recebe 403 por URL direta na tela de criar empresa.
test('telas de empresa e território no molde AgriOn: formulário no painel, arquivar com perigo, arquivadas em tabela', async ({ page }, informacoes) => {
  const projeto = informacoes.project.name;
  const computador = projeto.startsWith('computador');
  const rodada = 710000000 + (Date.now() % 9000000) * 2 + (computador ? 0 : 1);
  const empresa = `Empresa T102 ${projeto} ${rodada}`;
  const fazenda = `Fazenda T102 ${projeto} ${rodada}`;
  await entrar(page, dados.plataforma.cpf);

  await page.goto('/empresas/nova');
  await expect(page.locator('section.ag-painel form')).toBeVisible();
  await conferirTela(page);
  await page.getByLabel('Nome da empresa').fill(empresa);
  await page.getByLabel('Nome do primeiro Administrador').fill('Administrador T102');
  await page.getByLabel('E-mail do Administrador').fill(`t102-${projeto}-${rodada}@exemplo.test`);
  await page.getByLabel('CPF do Administrador').fill(cpfSintetico(rodada));
  await page.getByRole('button', { name: 'Criar empresa' }).click();
  await expect(page.getByRole('heading', { name: 'Empresa criada', level: 1 })).toBeVisible();
  // A senha temporária sai em `ag-mono` (telas.md §7): texto de oito caracteres ou mais, sem espaço.
  expect((await page.locator('strong.ag-mono').textContent()).trim().length).toBeGreaterThanOrEqual(8);
  await expect(page.locator('.ag-painel-acoes').getByRole('link', { name: 'Abrir a empresa' })).toBeVisible();
  await conferirTela(page);
  await page.getByRole('link', { name: 'Abrir a empresa' }).click();

  await page.locator('summary[aria-label="Mais ações"]').click();
  await page.locator('.ag-mais-acoes-lista').getByRole('link', { name: 'Cadastrar fazenda' }).click();
  await expect(page.locator('section.ag-painel form')).toBeVisible();
  await conferirTela(page);
  await page.getByLabel('Nome da fazenda').fill(fazenda);
  await page.getByRole('button', { name: 'Cadastrar fazenda' }).click();
  await expect(page.getByRole('heading', { name: fazenda, level: 1, exact: true })).toBeVisible();

  // Confirmação de arquivar: o botão de confirmar é o de perigo, e os efeitos saem em lista.
  await page.locator('summary[aria-label="Mais ações"]').click();
  await page.locator('.ag-mais-acoes-lista').getByRole('link', { name: 'Arquivar fazenda' }).click();
  const confirmar = page.getByRole('button', { name: 'Arquivar', exact: true });
  await expect(confirmar).toHaveAttribute('data-variante', 'perigo');
  // Fazenda recém-criada não tem sub-área nem convite: só a linha "Nada é apagado..." (decisão de 2026-12-01).
  await expect(page.locator('ul.ag-efeitos li')).toHaveCount(1);
  await conferirTela(page);
  await confirmar.click();
  await expect(page.getByText('Fazenda arquivada', { exact: true })).toBeVisible();

  // Arquivadas em tabela: a linha da fazenda traz o botão Desarquivar, e a página segue sem rolagem horizontal.
  await page.goto('/arquivadas/');
  const linha = page.getByRole('row', { name: new RegExp(fazenda) });
  await expect(linha.getByRole('link', { name: 'Desarquivar' })).toBeVisible();
  // Regressão (320 px): a coluna estreita não pode quebrar o texto do botão letra por letra; uma linha tem de caber.
  const altura = await linha.getByRole('link', { name: 'Desarquivar' }).evaluate((botao) => botao.getBoundingClientRect().height);
  expect(altura, 'o botão Desarquivar quebra o texto na coluna de ações').toBeLessThan(56);
  await conferirTela(page);

  // Pessoa de leitura: a tela de criar empresa é 403 por URL direta, com a sessão dela.
  await page.context().clearCookies();
  await entrar(page, turmaDe(informacoes).usuaria.cpf);
  expect((await page.goto('/empresas/nova')).status()).toBe(403);
});

// Regressões da T10.3 (spec 012, telas.md §10), dois defeitos de 320 px: o botão Desarquivar só aparecia depois de rolar a
// tabela, e a trilha de três níveis cortava sob o topo fixo de 56 px quando a sub-área tem nome longo. Cada projeto cria a
// própria empresa, então a rodada anterior não interfere.
async function criarEmpresaComFazenda(page, informacoes, fazenda) {
  const projeto = informacoes.project.name;
  const computador = projeto.startsWith('computador');
  const rodada = 720000000 + (Date.now() % 9000000) * 2 + (computador ? 0 : 1);
  const empresa = `Empresa T103 ${projeto} ${rodada}`;
  await entrar(page, dados.plataforma.cpf);
  await page.goto('/empresas/nova');
  await page.getByLabel('Nome da empresa').fill(empresa);
  await page.getByLabel('Nome do primeiro Administrador').fill('Administrador T103');
  await page.getByLabel('E-mail do Administrador').fill(`t103-${projeto}-${rodada}@exemplo.test`);
  await page.getByLabel('CPF do Administrador').fill(cpfSintetico(rodada));
  await page.getByRole('button', { name: 'Criar empresa' }).click();
  await page.getByRole('link', { name: 'Abrir a empresa' }).click();
  await page.locator('summary[aria-label="Mais ações"]').click();
  await page.locator('.ag-mais-acoes-lista').getByRole('link', { name: 'Cadastrar fazenda' }).click();
  await page.getByLabel('Nome da fazenda').fill(fazenda);
  await page.getByRole('button', { name: 'Cadastrar fazenda' }).click();
  await expect(page.getByRole('heading', { name: fazenda, level: 1, exact: true })).toBeVisible();
  return rodada;
}

test('arquivadas em 320 px: Desarquivar aparece sem rolar a tabela e sem perder a coluna', async ({ page }, informacoes) => {
  // O nome leva a hora: cada rodada arquiva uma fazenda nova, e a linha de uma rodada anterior não pode casar com a desta.
  const fazenda = `Fazenda T103 arquivada ${informacoes.project.name} ${Date.now()} com um nome longo para a tabela de Arquivadas`;
  await criarEmpresaComFazenda(page, informacoes, fazenda);
  await page.locator('summary[aria-label="Mais ações"]').click();
  await page.locator('.ag-mais-acoes-lista').getByRole('link', { name: 'Arquivar fazenda' }).click();
  await page.getByRole('button', { name: 'Arquivar', exact: true }).click();
  await expect(page.getByText('Fazenda arquivada', { exact: true })).toBeVisible();

  await page.goto('/arquivadas/');
  const desarquivar = page.getByRole('row', { name: new RegExp(fazenda) }).getByRole('link', { name: 'Desarquivar' });
  await expect(desarquivar).toBeVisible();
  // A tabela não rola na horizontal (o botão fica dentro da caixa) e o botão cabe na janela sem rolagem.
  const tabela = await page.locator('.ag-tabela-wrap').evaluate((caixa) => ({ rolagem: caixa.scrollWidth, largura: caixa.clientWidth }));
  expect(tabela.rolagem, 'a tabela de Arquivadas rola na horizontal e esconde o botão Desarquivar').toBeLessThanOrEqual(tabela.largura);
  const caixa = await desarquivar.boundingBox();
  expect(caixa.x + caixa.width, 'Desarquivar fica fora da janela').toBeLessThanOrEqual(page.viewportSize().width);
  await expect(page.getByRole('columnheader', { name: 'Tipo' })).toBeVisible();
  await conferirTela(page);
});

// Regressão (T10.3, 1280 px): o menu "Mais ações" aberto na aba Mapa ficava sob o painel de camadas do mapa (z-index 10, o mesmo
// do mapa), e o clique no item caía no mapa. Nenhum item aberto pode estar coberto por outro elemento.
test('o menu Mais ações da aba Mapa fica por cima do mapa: o item aberto não é coberto', async ({ page }, informacoes) => {
  await criarEmpresaComFazenda(page, informacoes, `Fazenda T103 menu ${informacoes.project.name} ${Date.now()}`);
  await page.locator('summary[aria-label="Mais ações"]').click();
  const item = page.locator('.ag-mais-acoes-lista').getByRole('link', { name: 'Arquivar fazenda' });
  await expect(item).toBeVisible();
  const coberto = await item.evaluate((el) => {
    const caixa = el.getBoundingClientRect();
    const topo = document.elementFromPoint(caixa.left + caixa.width / 2, caixa.top + caixa.height / 2);
    return !(topo === el || el.contains(topo));
  });
  expect(coberto, 'o mapa cobre o item Arquivar fazenda do menu aberto').toBe(false);
  await semRolagemHorizontal(page);
});

test('trilha de três níveis em 320 px: cabe sob o topo de 56 px e o nome completo segue no texto', async ({ page }, informacoes) => {
  const fazenda = `Fazenda T103 trilha ${informacoes.project.name}`;
  const quadra = `Quadra T103 ${informacoes.project.name} com um nome longo que não cabe na trilha do topo estreito`;
  await criarEmpresaComFazenda(page, informacoes, fazenda);
  await page.getByRole('navigation', { name: 'Seções da fazenda' }).getByRole('link', { name: 'Divisão' }).click();
  await page.locator('summary[aria-label="Mais ações"]').click();
  await page.locator('.ag-mais-acoes-lista').getByRole('link', { name: 'Cadastrar sub-área' }).click();
  await page.getByLabel('Nome de gleba').fill(quadra);
  await page.getByRole('button', { name: 'Cadastrar gleba' }).click();
  await page.getByRole('navigation', { name: 'Seções da fazenda' }).getByRole('link', { name: 'Divisão' }).click();
  await page.getByRole('link', { name: quadra }).click();
  await page.getByRole('link', { name: 'Abrir', exact: true }).click();
  await expect(page.getByRole('heading', { name: quadra, level: 1, exact: true })).toBeVisible();

  const topo = await page.locator('.ag-topo').boundingBox();
  const trilha = await page.locator('.ag-topo-trilha .ag-trilha').boundingBox();
  expect(trilha.y + trilha.height, 'a trilha passa do topo fixo e corta sob ele').toBeLessThanOrEqual(topo.y + topo.height);
  // Truncada com reticências: o nome inteiro continua no texto (leitor de tela e busca), só o visual é que corta.
  const atual = page.locator('.ag-topo-trilha [aria-current="page"]');
  await expect(atual).toHaveText(quadra);
  expect(await atual.evaluate((el) => getComputedStyle(el).textOverflow)).toBe('ellipsis');
  await conferirTela(page);
});
