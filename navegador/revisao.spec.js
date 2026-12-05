'use strict';
// Revisão do estudo (spec 015, R23, R18, A19, A37, A38; T6.1): abrir revisão, editar a revisão e o item, conferir
// como Curador, tornar vigente, recusar, retirar item e abrir nova revisão a partir da vigente e da substituída, nos
// dois tamanhos. O acesso negado usa um Técnico de verdade (convidado para a fazenda), não o CPF sem acesso: ele tem
// `ver` na fazenda e continua sem `ver_revisao_em_analise`, então a revisão em análise é 404 por URL direta.
// Dado sintético; empresa própria do arquivo, como em `estudos.spec.js`.
const { test, expect } = require('@playwright/test');
const {
  dados, entrar, cpfSintetico, nomeUnico, capturar, conferirTela, movimentoAcimaDoPiso, criarTipo,
  criarFazenda, criarEstudo, definirSenha, criarEmpresaComAdministrador, conferirRotaNegada,
} = require('./apoio.js');

let EMPRESA;
let ADMIN;
let TIPO;
let FAZENDA;
let CURADOR;
let TECNICO;

const urlEmpresa = () => `/empresa/${EMPRESA}/`;
const urlFazenda = (fazendaId, aba = 'estudos') => `${urlEmpresa()}fazenda/${fazendaId}/?aba=${aba}`;
const urlEstudo = (fazendaId, estudoId) => `${urlEmpresa()}fazenda/${fazendaId}/estudo/${estudoId}`;
const urlRevisao = (fazendaId, estudoId, numero) => `${urlEstudo(fazendaId, estudoId)}/revisoes/${numero}`;

function geojsonComMarcas() {
  return Buffer.from(JSON.stringify({
    type: 'FeatureCollection',
    features: [{
      type: 'Feature',
      properties: { talhao: 'Norte', cultura: 'Soja' },
      geometry: { type: 'Polygon', coordinates: [dados.camadas.fora] },
    }],
  }));
}

async function criarCamada(pagina, { sigla, nome }) {
  await pagina.getByRole('link', { name: 'Nova camada esperada' }).click();
  await expect(pagina.getByRole('heading', { name: 'Nova camada esperada', level: 1 })).toBeVisible();
  await pagina.getByLabel('Sigla', { exact: true }).fill(sigla);
  await pagina.getByLabel('Nome', { exact: true }).fill(nome);
  await pagina.getByLabel('Polígono', { exact: true }).check();
  await pagina.getByLabel('Obrigatoriedade').selectOption({ label: 'Obrigatória' });
  await pagina.getByLabel('Ordem de cadastro').fill('1');
  await pagina.getByLabel('Ordem de desenho').fill('1');
  await pagina.getByRole('button', { name: 'Criar camada' }).click();
  await expect(pagina.getByRole('row', { name: new RegExp(sigla) })).toBeVisible();
}

async function criarSubArea(pagina, fazendaId, nome) {
  await pagina.goto(urlFazenda(fazendaId, 'divisao'));
  await pagina.locator('summary[aria-label="Mais ações"]').click();
  await pagina.getByRole('link', { name: 'Cadastrar sub-área' }).first().click();
  await pagina.getByLabel('Nome de gleba').fill(nome);
  await pagina.getByRole('button', { name: 'Cadastrar gleba' }).click();
}

async function convidar(pagina, { nome, email, cpf, cargo }) {
  await pagina.goto(`${urlEmpresa()}pessoas/`);
  await pagina.getByRole('link', { name: 'Convidar pessoa' }).first().click();
  const dialogo = pagina.getByRole('dialog', { name: 'Convidar pessoa' });
  await expect(dialogo).toBeVisible();
  await dialogo.getByLabel('Nome', { exact: true }).fill(nome);
  await dialogo.getByLabel('E-mail').fill(email);
  await dialogo.getByLabel('CPF').fill(cpf);
  await dialogo.getByLabel('Cargo').selectOption({ label: cargo });
  await dialogo.getByLabel('Onde vale').selectOption({ label: FAZENDA_NOME });
  await dialogo.getByRole('button', { name: 'Enviar convite' }).click();
  await expect(pagina.getByRole('heading', { name: 'Convite enviado', level: 1 })).toBeVisible();
  return (await pagina.locator('strong.ag-mono').textContent()).trim();
}

let FAZENDA_NOME;

test.beforeAll(async ({ browser }, testInfo) => {
  const baseURL = process.env.PHATI_URL_NAVEGADOR || 'http://127.0.0.1:8080';
  const contexto = await browser.newContext({ baseURL });
  const pagina = await contexto.newPage();
  const projeto = testInfo.project.name;
  // CPF aleatório de 9 dígitos, por projeto: o cadastro recusa CPF repetido entre as rodadas.
  const cpf = cpfSintetico(100000000 + Math.floor(Math.random() * 800000000));
  const criada = await criarEmpresaComAdministrador(pagina, {
    nomeEmpresa: `Empresa Revisao ${projeto} ${Date.now()}`,
    nomeAdministrador: 'Administrador Revisao',
    email: `revisao-${projeto}-${Date.now()}@exemplo.test`,
    cpf,
    prefixoSenha: 'T61',
  });
  EMPRESA = Number(criada.empresaId);
  ADMIN = criada.admin;
  await entrar(pagina, ADMIN.cpf, ADMIN.senha);
  TIPO = `Tipo Revisao ${projeto} ${Date.now()}`;
  await criarTipo(pagina, `${urlEmpresa()}tipos-de-estudo/`, TIPO, 'Tipo sintético da revisão');
  await criarCamada(pagina, { sigla: 'REV', nome: 'Camada da revisão' });
  FAZENDA_NOME = `Fazenda Revisao ${projeto} ${Date.now()}`;
  const fazendaId = await criarFazenda(pagina, urlEmpresa(), FAZENDA_NOME);
  FAZENDA = Number(fazendaId);
  // Divisão por coluna liga cada feição ao nó com o mesmo nome do valor da coluna: o arquivo sintético usa `talhao = Norte`.
  await criarSubArea(pagina, fazendaId, 'Norte');

  const base = 100000000 + Math.floor(Math.random() * 800000000);
  const curadorTemporaria = await convidar(pagina, {
    nome: 'Curador Revisao', email: `curador-${projeto}-${Date.now()}@exemplo.test`,
    cpf: cpfSintetico(base), cargo: 'Curador',
  });
  const curadorSenha = `C61-${require('node:crypto').randomBytes(12).toString('hex')}`;
  await definirSenha(pagina, cpfSintetico(base), curadorTemporaria, curadorSenha);
  CURADOR = { cpf: cpfSintetico(base), senha: curadorSenha };

  await pagina.context().clearCookies();
  await entrar(pagina, ADMIN.cpf, ADMIN.senha);
  const tecnicoTemporaria = await convidar(pagina, {
    nome: 'Tecnico Revisao', email: `tecnico-${projeto}-${Date.now()}@exemplo.test`,
    cpf: cpfSintetico(base + 1), cargo: 'Técnico',
  });
  const tecnicoSenha = `T61-${require('node:crypto').randomBytes(12).toString('hex')}`;
  await definirSenha(pagina, cpfSintetico(base + 1), tecnicoTemporaria, tecnicoSenha);
  TECNICO = { cpf: cpfSintetico(base + 1), senha: tecnicoSenha };
  await contexto.close();
});

// Envio pela interface com divisão, limite e cultura, e a publicação que abre a revisão em análise.
async function publicarComMarcas(pagina, fazendaId, estudoId, nomeCamada) {
  await pagina.goto(urlEstudo(fazendaId, estudoId));
  await pagina.getByRole('link', { name: 'Enviar camada', exact: false }).first().click();
  await expect(pagina.locator('#formulario-envio')).toBeVisible();
  await pagina.locator('#campo_arquivo').setInputFiles({
    name: `revisao-${Date.now()}.geojson`, mimeType: 'application/geo+json', buffer: geojsonComMarcas(),
  });
  await pagina.locator('#enviar').click();
  await pagina.waitForURL(/\/camadas\/envio\/[0-9a-f-]{36}$/);
  const envioId = pagina.url().split('/').pop();
  await expect(pagina.locator('#previa-conteudo')).toBeVisible();
  await pagina.getByRole('link', { name: 'Ir para a publicação' }).click();
  await expect(pagina.locator('#formulario-publicacao')).toBeVisible();
  await expect(pagina.locator('#campo_coluna_no option', { hasText: 'talhao' })).toHaveCount(1);
  await pagina.locator('#campo_nome').fill(nomeCamada);
  await pagina.locator('#campo_origem').fill('Levantamento sintético do navegador');
  await pagina.locator('#campo_coluna_no').selectOption({ label: 'talhao' });
  await expect(pagina.locator('#campo_coluna_cultura')).toBeEnabled();
  await pagina.locator('#campo_coluna_cultura').selectOption({ label: 'cultura' });
  await pagina.locator('#campo_limite').selectOption({ label: 'Marcar como limite' });
  await pagina.locator('#campo_sistema_confirmado').check();
  await pagina.getByRole('button', { name: 'Publicar camada' }).click();
  await expect(pagina.locator('#publicacao-final')).toBeVisible();
  await expect(pagina.locator('#publicacao-final')).toContainText('Camada publicada');
  return envioId;
}

async function editarRevisao(pagina, fazendaId, estudoId, numero) {
  await pagina.goto(urlRevisao(fazendaId, estudoId, numero));
  await pagina.getByRole('link', { name: 'Editar resumo, motivação e referência' }).click();
  await expect(pagina.getByLabel('Resumo da mudança')).toBeVisible();
  await pagina.getByLabel('Resumo da mudança').fill('Primeira revisão sintética');
  await pagina.getByLabel('Motivação').fill('Ajuste sintético do navegador');
  await pagina.getByLabel('Referência da autorização').fill('Autorização sintética');
  await pagina.getByRole('button', { name: 'Salvar revisão' }).click();
  await expect(pagina).toHaveURL(/feito=revisao_editada/);
  await expect(pagina.getByText('Primeira revisão sintética')).toBeVisible();
}

async function decidir(pagina, fazendaId, estudoId, numero, { recusar = false, texto }) {
  await pagina.goto(urlRevisao(fazendaId, estudoId, numero));
  await pagina.getByRole('link', { name: recusar ? 'Recusar' : 'Tornar vigente', exact: true }).click();
  const dialogo = pagina.getByRole('dialog', { name: recusar ? 'Recusar revisão' : 'Tornar vigente' });
  await expect(dialogo).toBeVisible();
  await dialogo.getByLabel(recusar ? 'Motivo da recusa' : 'Justificativa').fill(texto);
  await dialogo.getByRole('button', { name: recusar ? 'Recusar' : 'Tornar vigente', exact: true }).click();
  await expect(pagina).toHaveURL(/feito=revisao_decidida/);
  await expect(pagina.getByRole('heading', { name: `Revisão ${numero}`, level: 1 })).toBeVisible();
}

test('revisão: editar, conferir como Curador, tornar vigente, nova a partir da vigente, retirar, recusar e nova a partir da substituída', async ({ page }, informacoes) => {
  await entrar(page, ADMIN.cpf, ADMIN.senha);
  const estudo = nomeUnico('Estudo Revisao', informacoes);
  const estudoId = await criarEstudo(page, urlFazenda(FAZENDA), estudo, TIPO);
  const camada = nomeUnico('Camada Revisao', informacoes);
  await publicarComMarcas(page, FAZENDA, estudoId, camada);

  // A janela do estudo mostra a revisão em análise e os atalhos.
  await page.goto(urlEstudo(FAZENDA, estudoId));
  await expect(page.getByText('Em análise', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Ver revisão em análise' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Aprovar revisão' })).toBeVisible();

  // Abrir a revisão: itens e as marcas do envio.
  await page.getByRole('link', { name: 'Ver revisão em análise' }).click();
  await expect(page.getByRole('heading', { name: 'Revisão 1', level: 1 })).toBeVisible();
  await expect(page.getByText('Em análise', { exact: true })).toBeVisible();
  const itens = page.getByRole('table', { name: 'Itens da revisão' });
  const linha = itens.getByRole('row', { name: new RegExp(camada) });
  await expect(linha).toContainText('Divisão: talhao');
  await expect(linha).toContainText('Limite da fazenda');
  await expect(linha).toContainText('Cultura: cultura');
  await conferirTela(page);
  await capturar(page, 'revisao-em-analise');

  // Editar o item: vínculo, limite, cultura e retirada da divisão.
  await linha.getByRole('link', { name: 'Editar item' }).click();
  await expect(page.getByRole('heading', { name: new RegExp(`Editar ${camada}`), level: 1 })).toBeVisible();
  await page.getByLabel('Camada esperada').selectOption({ label: 'Não prevista' });
  await page.getByLabel('Limite da fazenda').selectOption({ label: 'Sem limite' });
  await page.getByLabel('Coluna de cultura').selectOption({ label: 'Sem coluna de cultura' });
  await page.getByLabel('Divisão da fazenda').selectOption({ label: 'Retirar divisão' });
  await page.getByRole('button', { name: 'Salvar item' }).click();
  await expect(page).toHaveURL(/feito=item_editado/);
  await expect(page.getByRole('heading', { name: 'Revisão 1', level: 1 })).toBeVisible();
  await expect(linha).toContainText('Sem marcas');
  await expect(linha).toContainText('Não prevista');

  // Aprovação exige resumo: edita a revisão antes de decidir.
  await editarRevisao(page, FAZENDA, estudoId, 1);

  // Conferência do Curador: aparece Conferir, não aparece Tornar vigente nem Recusar.
  await page.context().clearCookies();
  await entrar(page, CURADOR.cpf, CURADOR.senha);
  await page.goto(urlRevisao(FAZENDA, estudoId, 1));
  await expect(page.getByRole('link', { name: 'Conferir', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Tornar vigente', exact: true })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Recusar', exact: true })).toHaveCount(0);
  await conferirTela(page);
  await page.getByRole('link', { name: 'Conferir', exact: true }).click();
  const dialogoConferir = page.getByRole('dialog', { name: 'Conferir revisão' });
  await expect(dialogoConferir).toBeVisible();
  await dialogoConferir.getByLabel('Observação da conferência').fill('Conferência sintética do Curador');
  await dialogoConferir.getByRole('button', { name: 'Conferir', exact: true }).click();
  await expect(page.getByText('Conferência sintética do Curador')).toBeVisible();

  // Administrador torna a revisão 1 vigente.
  await page.context().clearCookies();
  await entrar(page, ADMIN.cpf, ADMIN.senha);
  await decidir(page, FAZENDA, estudoId, 1, { texto: 'Aprovação sintética da revisão 1' });
  await expect(page.getByText('Vigente', { exact: true })).toBeVisible();
  await expect(page.getByText('Aprovação sintética da revisão 1')).toBeVisible();

  // Nova revisão a partir da vigente: base e precedente apontam para a 1.
  await page.getByRole('link', { name: 'Nova revisão a partir desta' }).click();
  await expect(page.getByRole('heading', { name: 'Nova revisão a partir da revisão 1?', level: 1 })).toBeVisible();
  await page.getByRole('button', { name: 'Abrir nova revisão' }).click();
  await expect(page).toHaveURL(/feito=revisao_aberta/);
  await expect(page.getByRole('heading', { name: 'Revisão 2', level: 1 })).toBeVisible();
  await expect(page.getByText('Base: Revisão 1')).toBeVisible();
  await expect(page.getByText('Precedente: Revisão 1')).toBeVisible();

  // Retirar o item da revisão 2: fica sem itens.
  await page.getByRole('link', { name: 'Retirar camada', exact: true }).first().click();
  await expect(page.getByRole('heading', { name: new RegExp(`Retirar a camada`), level: 1 })).toBeVisible();
  await page.getByRole('button', { name: 'Retirar camada', exact: true }).click();
  await expect(page).toHaveURL(/feito=item_retirado/);
  await expect(page.getByRole('heading', { name: 'Revisão 2', level: 1 })).toBeVisible();
  await expect(page.getByText('Sem itens')).toBeVisible();

  // Recusar a revisão 2: motivo fica registrado (arquivada).
  await decidir(page, FAZENDA, estudoId, 2, { recusar: true, texto: 'Recusa sintética da revisão 2' });
  await expect(page.getByText('Arquivada', { exact: true })).toBeVisible();
  await expect(page.getByText('Recusa sintética da revisão 2')).toBeVisible();

  // Nova a partir da vigente (1), aprovar: a 1 vira substituída e a 3 vigente.
  await page.goto(urlRevisao(FAZENDA, estudoId, 1));
  await page.getByRole('link', { name: 'Nova revisão a partir desta' }).click();
  await page.getByRole('button', { name: 'Abrir nova revisão' }).click();
  await expect(page.getByRole('heading', { name: 'Revisão 3', level: 1 })).toBeVisible();
  await editarRevisao(page, FAZENDA, estudoId, 3);
  await decidir(page, FAZENDA, estudoId, 3, { texto: 'Aprovação sintética da revisão 3' });
  await page.goto(urlRevisao(FAZENDA, estudoId, 1));
  await expect(page.getByText('Substituída', { exact: true })).toBeVisible();

  // Nova a partir da substituída (1): abre a revisão 4 em análise, com base 1 e precedente 3.
  await page.getByRole('link', { name: 'Nova revisão a partir desta' }).click();
  await expect(page.getByRole('heading', { name: 'Nova revisão a partir da revisão 1?', level: 1 })).toBeVisible();
  await page.getByRole('button', { name: 'Abrir nova revisão' }).click();
  await expect(page.getByRole('heading', { name: 'Revisão 4', level: 1 })).toBeVisible();
  await expect(page.getByText('Base: Revisão 1')).toBeVisible();
  await expect(page.getByText('Precedente: Revisão 3')).toBeVisible();
  await conferirTela(page);
});

test('acesso negado: Técnico com ver na fazenda recebe 404 na revisão em análise por URL direta', async ({ page }, informacoes) => {
  await entrar(page, ADMIN.cpf, ADMIN.senha);
  const estudo = nomeUnico('Estudo Negado', informacoes);
  const estudoId = await criarEstudo(page, urlFazenda(FAZENDA), estudo, TIPO);
  await publicarComMarcas(page, FAZENDA, estudoId, nomeUnico('Camada Negada', informacoes));

  // Captura os destinos reais do item enquanto o Administrador enxerga a revisão. Fixar `/itens/1/...` batia no 404 de
  // `_item_da_revisao` (o item 1 é da carga sintética de `popular_sintetico`), não na autorização: o teste podia passar
  // mesmo se a permissão do Técnico regredisse (PR #130, Codex P1 e Sourcery médio).
  await page.goto(urlRevisao(FAZENDA, estudoId, 1));
  const editarItem = await page.getByRole('link', { name: 'Editar item' }).first().getAttribute('href');
  const retirarItem = await page.getByRole('link', { name: 'Retirar camada', exact: true }).first().getAttribute('href');

  await page.context().clearCookies();
  await entrar(page, TECNICO.cpf, TECNICO.senha);

  // A janela abre: ele tem `ver` na fazenda; sem vigente, vê o aviso e nenhum atalho de revisão.
  const janela = await page.goto(urlEstudo(FAZENDA, estudoId));
  expect(janela.status()).toBe(200);
  await expect(page.getByText('Sem revisão vigente').first()).toBeVisible();
  await expect(page.getByRole('link', { name: 'Ver revisão em análise' })).toHaveCount(0);

  // A revisão em análise não existe para ele: 404 por URL direta, em todas as ações. `conferirRotaNegada` olha o corpo
  // de cada resposta (PR #130, Sourcery médio): a espera depois do laço só via a última URL e deixava vazar texto técnico
  // numa página anterior.
  const revisao1 = urlRevisao(FAZENDA, estudoId, 1);
  const acoes = ['/tornar-vigente', '/recusar', '/conferir', '/editar'];
  for (const caminho of [revisao1, ...acoes.map((acao) => `${revisao1}${acao}`), `${revisao1}/nova`, editarItem, retirarItem]) {
    await conferirRotaNegada(page, caminho);
  }

  // As ações de escrita também negam por POST; o laço de GET não exercitava o método (PR #130, Sourcery médio).
  const token = (await page.context().cookies()).find((cookie) => cookie.name === 'csrftoken')?.value;
  expect(token, 'cookie csrftoken depois do login do Técnico').toBeTruthy();
  for (const caminho of [...acoes.map((acao) => `${revisao1}${acao}`), editarItem, retirarItem]) {
    const resposta = await page.request.post(caminho, { headers: { 'X-CSRFToken': token }, form: {} });
    expect(resposta.status(), `POST ${caminho}`).toBe(404);
    expect(await resposta.text(), `texto técnico no POST ${caminho}`).not.toContain('object (');
  }

  // O histórico abre, mas sem a revisão em análise.
  const historico = await page.goto(`${urlEstudo(FAZENDA, estudoId)}/historico`);
  expect(historico.status()).toBe(200);
  await expect(page.getByText('Sem revisões')).toBeVisible();
});

test('acessibilidade: axe com contraste, reduced motion, sem rolagem em 320 e capturas', async ({ page }, informacoes) => {
  await entrar(page, ADMIN.cpf, ADMIN.senha);
  const estudo = nomeUnico('Estudo Acessivel', informacoes);
  const estudoId = await criarEstudo(page, urlFazenda(FAZENDA), estudo, TIPO);
  await publicarComMarcas(page, FAZENDA, estudoId, nomeUnico('Camada Acessivel', informacoes));

  await page.goto(urlEstudo(FAZENDA, estudoId));
  await conferirTela(page);
  await capturar(page, 'estudo-em-analise');
  expect((await movimentoAcimaDoPiso(page)).length, 'sem reduce, a página tem transição').toBeGreaterThan(0);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(await movimentoAcimaDoPiso(page), 'movimento acima do piso com reducedMotion: reduce').toEqual([]);

  await page.goto(urlRevisao(FAZENDA, estudoId, 1));
  await conferirTela(page);
  await capturar(page, 'revisao-acessivel');
  expect(await movimentoAcimaDoPiso(page)).toEqual([]);

  const historico = urlEstudo(FAZENDA, estudoId).replace(/\/estudo\/(\d+)$/, '/estudo/$1/historico');
  await page.goto(historico);
  await conferirTela(page);
  await capturar(page, 'historico-acessivel');
  expect(await movimentoAcimaDoPiso(page)).toEqual([]);

  // Estado arquivado da revisão: recusa e confere a página e o histórico.
  await decidir(page, FAZENDA, estudoId, 1, { recusar: true, texto: 'Recusa sintética acessível' });
  await expect(page.getByText('Motivo da recusa')).toBeVisible();
  await conferirTela(page);
  // Nome próprio: `historico.spec.js` também captura a revisão arquivada, e um `PHATI_CAPTURAS_DIR` compartilhado
  // sobrescrevia a evidência da outra spec (PR #130, Sourcery baixo).
  await capturar(page, 'revisao-recusada');
  await page.goto(historico);
  await expect(page.getByText('Arquivada', { exact: true })).toBeVisible();
  await conferirTela(page);
});
