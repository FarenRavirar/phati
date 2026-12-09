'use strict';
// Anexo por link do Google Drive (016 T7B.8; R17, R29, R30, R31, R32, R33; A28, A29, A30; decisões 25 e 26).
// O link é só texto guardado: o servidor não o acessa. O 302 da rota local é conferido sem seguir o redirecionamento, e
// nenhum teste clica em "Abrir no Drive", para não sair para a internet a partir do navegador de teste.
const { test, expect } = require('@playwright/test');
const { dados, novoContexto, entrar, conferirTela, conferirRotaNegada, criarFazenda, capturar, nomeUnico } = require('./apoio.js');

const URL_EMPRESA = `/empresa/${dados.empresa_a}/`;
const urlFazenda = (fazendaId) => `/empresa/${dados.empresa_a}/fazenda/${fazendaId}/`;
const urlEnvio = (fazendaId) => `${urlFazenda(fazendaId)}documentos`;
const LINK = 'https://drive.google.com/file/d/ID_SINTETICO/view';
const HOST_DO_DRIVE = 'drive.google.com';  // R31: o host do Drive não vai ao HTML da lista nem da ficha

// Tabela de anexos da fazenda (legenda "Anexos", telas §1). A linha se acha pelo nome de exibição, que é único por teste.
const tabelaDeAnexos = (pagina) => pagina.getByRole('table', { name: 'Anexos', exact: true });
const linhaDoAnexo = (pagina, trecho) => tabelaDeAnexos(pagina).locator('tbody tr').filter({ hasText: trecho });

async function fazendaDoTeste(pagina, informacoes) {
  return criarFazenda(pagina, URL_EMPRESA, nomeUnico('Fazenda Drive', informacoes));
}

// Envio de link pela tela de envio (R29): sem arquivo, com o nome de exibição e as categorias sintéticas.
async function enviarLink(pagina, fazendaId, nome, link = LINK) {
  await pagina.goto(urlEnvio(fazendaId));
  await pagina.locator('#link').fill(link);
  await pagina.locator('#nome_exibicao').fill(nome);
  await pagina.getByLabel('Categoria do documento').selectOption({ label: 'Categoria sintética' });
  await pagina.getByLabel('Categoria do dado').selectOption({ label: 'Dado sintético' });
  await pagina.locator('#enviar-anexo').click();
  await expect(pagina.getByText('Anexo enviado.')).toBeVisible();
}

// Caminho da rota local do link (`/anexos/<uuid>/baixar`), lido do "Abrir no Drive" da linha.
async function rotaDoLink(linha) {
  return linha.getByRole('link', { name: 'Abrir no Drive', exact: true }).getAttribute('href');
}

test('envio de link: selo "Google Drive" e ação "Abrir no Drive" na lista, sem a URL do Drive no HTML (R29, R33, A28)', async ({ page }, informacoes) => {
  await entrar(page, dados.administradora_a.cpf);
  const fazenda = await fazendaDoTeste(page, informacoes);
  const nome = nomeUnico('Laudo Drive', informacoes);
  await enviarLink(page, fazenda, nome);
  const linha = linhaDoAnexo(page, nome);
  await expect(linha.getByText('Google Drive', { exact: true }).filter({ visible: true })).toBeVisible();
  await expect(linha.getByRole('link', { name: 'Abrir no Drive', exact: true })).toBeVisible();
  await expect(linha.getByRole('link', { name: 'Baixar', exact: true })).toHaveCount(0);
  expect(await page.content(), 'host do Drive no HTML da lista').not.toContain(HOST_DO_DRIVE);
  await conferirTela(page);
  await capturar(page, 'anexos-drive-lista');
});

test('"Abrir no Drive" vai à rota local e responde 302 com o link gravado, sem seguir o redirecionamento (R31, A28)', async ({ page }, informacoes) => {
  await entrar(page, dados.administradora_a.cpf);
  const fazenda = await fazendaDoTeste(page, informacoes);
  const nome = nomeUnico('Abrir Drive', informacoes);
  await enviarLink(page, fazenda, nome);
  const destino = await rotaDoLink(linhaDoAnexo(page, nome));
  expect(destino).toMatch(/^\/anexos\/[0-9a-f-]{36}\/baixar$/);
  const resposta = await page.request.get(destino, { maxRedirects: 0 });
  expect(resposta.status()).toBe(302);
  expect(resposta.headers().location).toBe(LINK);
});

test('link de anexo é negado por URL direta a quem não tem "baixar_documento" (404, sem 302) (R7, R31)', async ({ page, browser }, informacoes) => {
  // Fazenda A3: o técnico sem baixar tem a fazenda e a categoria de dado, então o 404 vem só da falta de `baixar_documento`.
  const fazenda = dados.fazendas_a[2];
  await entrar(page, dados.administradora_a.cpf);
  const nome = nomeUnico('Negado Drive', informacoes);
  await enviarLink(page, fazenda, nome);
  const destino = await rotaDoLink(linhaDoAnexo(page, nome));

  const contexto = await novoContexto(browser);
  try {
    const sem = await contexto.newPage();
    await entrar(sem, dados.papeis.tecnico_sem_baixar_a3.cpf);
    // Antes da tentativa negada: a fazenda abre para essa pessoa (200), então o acesso existe e só o download falta.
    const acesso = await sem.goto(urlFazenda(fazenda));
    expect(acesso.status()).toBe(200);
    await expect(tabelaDeAnexos(sem)).toHaveCount(0);  // sem `baixar_documento` a seção de anexos não existe
    await conferirRotaNegada(sem, destino);
  } finally {
    await contexto.close();
  }
});

test('eliminar link pelo Administrador da empresa: texto de que o Drive não é tocado, justificativa e linha "Eliminado" sem link (R32, A29)', async ({ page }, informacoes) => {
  await entrar(page, dados.administradora_a.cpf);
  const fazenda = await fazendaDoTeste(page, informacoes);
  const nome = nomeUnico('Eliminar Drive', informacoes);
  await enviarLink(page, fazenda, nome);

  await linhaDoAnexo(page, nome).getByRole('link', { name: 'Eliminar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Eliminar anexo?', level: 1 })).toBeVisible();
  await expect(page.getByText('o arquivo no Google Drive não é apagado pelo phati', { exact: false })).toBeVisible();
  // Caminho infeliz: sem justificativa o campo é `required`, então nada é eliminado e o diálogo segue aberto.
  await page.getByRole('button', { name: 'Eliminar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Eliminar anexo?', level: 1 })).toBeVisible();
  await expect(page.getByText('Anexo eliminado.')).toHaveCount(0);
  await page.getByLabel('Justificativa', { exact: true }).fill('Teste sintético de eliminação de link');
  await page.getByRole('button', { name: 'Eliminar', exact: true }).click();
  await expect(page.getByText('Anexo eliminado.')).toBeVisible();

  const eliminado = linhaDoAnexo(page, 'Anexo eliminado');
  await expect(eliminado.getByText('Eliminado', { exact: true }).filter({ visible: true })).toBeVisible();
  await expect(eliminado.getByRole('link')).toHaveCount(0);
  await expect(page.getByText(nome)).toHaveCount(0);
  expect(await page.content(), 'host do Drive depois da eliminação').not.toContain(HOST_DO_DRIVE);
  await conferirTela(page);
});

test('administrador de fazenda não vê "Eliminar" de link e recebe 404 na rota de eliminação (R23, A29)', async ({ page, browser }, informacoes) => {
  // Fazenda A1: a concessão do administrador de fazenda é nela, então a linha do link aparece para ele.
  const fazenda = dados.fazendas_a[0];
  await entrar(page, dados.administradora_a.cpf);
  const nome = nomeUnico('Sem eliminar Drive', informacoes);
  await enviarLink(page, fazenda, nome);
  const destino = await rotaDoLink(linhaDoAnexo(page, nome));
  const id = destino.replace(/\/baixar$/, '');

  const contexto = await novoContexto(browser);
  try {
    const sem = await contexto.newPage();
    await entrar(sem, dados.papeis.administrador_fazenda.cpf);
    await sem.goto(urlFazenda(fazenda));
    const linha = linhaDoAnexo(sem, nome);
    await expect(linha).toHaveCount(1);  // a linha aparece antes de checar a ausência de "Eliminar"
    await expect(linha.getByRole('link', { name: 'Eliminar', exact: true })).toHaveCount(0);
    await conferirRotaNegada(sem, `${id}/eliminar`);
  } finally {
    await contexto.close();
  }
});

test('link recusado aparece no campo do link, não no aviso geral; o link digitado volta ao campo (R30, telas §3)', async ({ page }, informacoes) => {
  await entrar(page, dados.administradora_a.cpf);
  const fazenda = await fazendaDoTeste(page, informacoes);
  await page.goto(urlEnvio(fazenda));
  await page.locator('#link').fill('http://drive.google.com/x');
  await page.locator('#nome_exibicao').fill('Link recusado');
  await page.getByLabel('Categoria do documento').selectOption({ label: 'Categoria sintética' });
  await page.getByLabel('Categoria do dado').selectOption({ label: 'Dado sintético' });
  await page.locator('#enviar-anexo').click();

  const campoDoLink = page.locator('.ag-campo', { has: page.locator('#link') });
  await expect(campoDoLink.getByText('O link precisa começar por https://.')).toBeVisible();
  await expect(page.locator('#link')).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('#link')).toHaveValue('http://drive.google.com/x');
  await conferirTela(page);

  await page.goto(urlFazenda(fazenda));
  await expect(page.getByText('Nenhum anexo', { exact: true })).toBeVisible();
});

test('tela de envio com o campo de link: sem rolagem horizontal e acessível (R17, A28)', async ({ page }, informacoes) => {
  await entrar(page, dados.administradora_a.cpf);
  const fazenda = await fazendaDoTeste(page, informacoes);
  await page.goto(urlEnvio(fazenda));
  await expect(page.locator('#link')).toBeVisible();
  await expect(page.getByText('Aceita Google Drive, Documentos, Planilhas, Apresentações e Formulários (inclui forms.gle).')).toBeVisible();
  await conferirTela(page);
  await capturar(page, 'anexos-drive-envio');
});
