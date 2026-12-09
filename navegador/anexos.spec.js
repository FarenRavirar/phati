'use strict';
// Anexos e categorias de documento (016 T7.1; R4, R7, R9, R10, R14, R15, R17, R20, R21, R23, R27, R28; telas §1 a §8 e §11).
// O seed traz na A1 um documento ativo, um arquivado e um vencido (`dados.documentos`). Os testes que mudam estado criam
// anexos próprios numa fazenda nova, para o seed seguir como está para as outras specs. O envio, o download e a eliminação
// usam o adaptador em memória (`PHATI_ARMAZENAMENTO_TESTE=memoria`): o download sai por 302 para `falso.invalido`.
const { test, expect } = require('@playwright/test');
const { dados, novoContexto, entrar, conferirTela, conferirRotaNegada, criarFazenda, capturar, movimentoAcimaDoPiso, caberNoBotao, nomeUnico } = require('./apoio.js');

const URL_EMPRESA = `/empresa/${dados.empresa_a}/`;
const urlFazenda = (fazendaId) => `/empresa/${dados.empresa_a}/fazenda/${fazendaId}/`;
const urlEnvio = (fazendaId) => `${urlFazenda(fazendaId)}documentos`;
const URL_CATEGORIAS = `/empresa/${dados.empresa_a}/categorias-de-documento`;
const FAZENDA_A1 = dados.fazendas_a[0];
const ATIVO_A1 = dados.documentos.ativo_a1;
const ARQUIVADO_A1 = dados.documentos.arquivado_a1;
const VENCIDO_A1 = dados.documentos.vencido_a1;
const MENSAGEM_EXIF = 'A foto é guardada como veio, com EXIF/GPS e outros metadados.';

// Tabela de anexos da fazenda (legenda "Anexos", telas §1). Linha se acha pelo nome, que é trecho de texto da célula.
const tabelaDeAnexos = (pagina) => pagina.getByRole('table', { name: 'Anexos', exact: true });
const linhaDoAnexo = (pagina, trecho) => tabelaDeAnexos(pagina).locator('tbody tr').filter({ hasText: trecho });
const linhaDaCategoria = (pagina, trecho) => pagina.locator('tbody tr').filter({ hasText: trecho });

// Arquivo sintético com nome único: o nome é o de exibição na lista (R5). Só o cabeçalho `%PDF-` é necessário ao adaptador.
const arquivoSintetico = (rotulo) => ({
  name: `${rotulo}-${Date.now()}.pdf`,
  mimeType: 'application/pdf',
  buffer: Buffer.from('%PDF-1.4\n% sintetico\n'),
});

// Fazenda criada só para o teste: nasce sem anexo e sem cota, e o que ela muda não aparece nas fazendas do seed.
async function fazendaDoTeste(pagina, informacoes) {
  return criarFazenda(pagina, URL_EMPRESA, nomeUnico('Fazenda Anexos', informacoes));
}

// Envio real pela tela de envio da fazenda (R4): arquivo, categoria do documento, categoria do dado e "Enviar".
async function enviarAnexo(pagina, fazendaId, arquivo) {
  await pagina.goto(urlEnvio(fazendaId));
  await pagina.locator('#arquivo').setInputFiles(arquivo);
  await pagina.getByLabel('Categoria do documento').selectOption({ label: 'Categoria sintética' });
  await pagina.getByLabel('Categoria do dado').selectOption({ label: 'Dado sintético' });
  await pagina.locator('#enviar-anexo').click();
  await expect(pagina.getByText('Anexo enviado.')).toBeVisible();
}

// Id do anexo a partir do link "Baixar" da linha (`/anexos/<uuid>/baixar`).
async function idDoAnexo(linha) {
  const destino = await linha.getByRole('link', { name: 'Baixar', exact: true }).getAttribute('href');
  return destino.replace(/\/baixar$/, '');
}

// Lista em 320 px (defeito da homologação): categoria, validade e situação descem para a célula do nome e as três colunas saem, sem
// corte na tabela e com "Baixar" dentro da tela. Em 1280 px o resumo fica oculto e as colunas aparecem.
test('lista de anexos: em 320 px a categoria, a validade e a situação ficam no nome, sem corte; em 1280 px, colunas', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  await page.goto(urlFazenda(FAZENDA_A1));
  await semCorteNaTela(page, '.ag-tabela-wrap');
  const vencido = linhaDoAnexo(page, 'Documento vencido sintético');
  const resumo = vencido.locator('.ag-resumo-estreito');
  const colunaCategoria = vencido.locator('td.ag-coluna-larga').first();
  if (page.viewportSize().width <= 640) {
    await expect(resumo.getByText('Vencido', { exact: true })).toBeVisible();
    await expect(colunaCategoria).toBeHidden();
  } else {
    await expect(resumo).toBeHidden();
    await expect(colunaCategoria).toBeVisible();
  }
  await dentroDaTela(vencido.getByRole('link', { name: 'Baixar', exact: true }), page);
});

test('lista da A1 sem filtro: ativo, arquivado com selo e vencido com selo "Vencido"; sem miniatura (R17, A16)', async ({ page }, informacoes) => {
  await entrar(page, dados.administradora_a.cpf);
  await page.goto(urlFazenda(FAZENDA_A1));
  const tabela = tabelaDeAnexos(page);
  await expect(tabela).toBeVisible();
  await expect(linhaDoAnexo(page, 'Documento ativo sintético')).toBeVisible();
  const arquivado = linhaDoAnexo(page, 'Documento arquivado sintético');
  await expect(arquivado.getByText('Arquivado', { exact: true }).filter({ visible: true })).toBeVisible();
  await expect(arquivado.getByRole('link', { name: 'Baixar', exact: true })).toBeVisible();
  const vencido = linhaDoAnexo(page, 'Documento vencido sintético');
  await expect(vencido.getByText('Vencido', { exact: true }).filter({ visible: true })).toBeVisible();
  // Sem filtro: nenhum campo de busca nem de filtro no conteúdo (a busca global da casca fica fora de `main`). Sem miniatura: nenhuma imagem na tabela.
  await expect(page.getByRole('main').getByRole('searchbox')).toHaveCount(0);
  await expect(page.getByRole('main').getByLabel(/filtr/i)).toHaveCount(0);
  await expect(tabela.locator('img')).toHaveCount(0);
  await conferirTela(page);
  await capturar(page, 'anexos-lista');
});

// "Enviando…" não é observado aqui: com a resposta retida, a navegação do envio destrói o contexto antes da checagem (medido
// duas vezes). O estado fica no teste de unidade de `anexos.js` (`anexos.test.js`, "envio troca o texto para \"Enviando…\"").
test('envio: aviso de EXIF/GPS e sucesso com a linha na lista (R4, R20)', async ({ page }, informacoes) => {
  await entrar(page, dados.administradora_a.cpf);
  const fazenda = await fazendaDoTeste(page, informacoes);
  await page.goto(urlFazenda(fazenda));
  await expect(page.getByText('Nenhum anexo', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: 'Enviar anexo', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Enviar anexo', level: 1 })).toBeVisible();
  await expect(page.getByText(MENSAGEM_EXIF)).toBeVisible();

  const arquivo = arquivoSintetico('envio');
  await page.locator('#arquivo').setInputFiles(arquivo);
  await page.getByLabel('Categoria do documento').selectOption({ label: 'Categoria sintética' });
  await page.getByLabel('Categoria do dado').selectOption({ label: 'Dado sintético' });
  await page.locator('#enviar-anexo').click();
  await expect(page.getByText('Anexo enviado.')).toBeVisible();
  await expect(linhaDoAnexo(page, arquivo.name)).toBeVisible();
  await conferirTela(page);
  await capturar(page, 'anexos-envio-sucesso');
});

test('envio recusado: arquivo vazio e arquivo que não é do tipo declarado mostram aviso e não criam linha (R4)', async ({ page }, informacoes) => {
  await entrar(page, dados.administradora_a.cpf);
  const fazenda = await fazendaDoTeste(page, informacoes);
  await page.goto(urlEnvio(fazenda));
  // Texto de recusa do telas §3 para formato ou conteúdo (o servidor não distingue o motivo na tela).
  const recusa = page.getByRole('alert').filter({ hasText: 'Formato ou conteúdo não aceito. Envie PDF, JPG, PNG, DOCX ou XLSX.' });
  const vazio = { name: `vazio-${Date.now()}.pdf`, mimeType: 'application/pdf', buffer: Buffer.alloc(0) };
  await page.locator('#arquivo').setInputFiles(vazio);
  await page.getByLabel('Categoria do documento').selectOption({ label: 'Categoria sintética' });
  await page.getByLabel('Categoria do dado').selectOption({ label: 'Dado sintético' });
  await page.locator('#enviar-anexo').click();
  await expect(recusa).toBeVisible();

  // Texto puro com extensão .pdf: o conteúdo não confere com o tipo, então a recusa vem do servidor (sem linha criada).
  const falso = { name: `falso-${Date.now()}.pdf`, mimeType: 'application/pdf', buffer: Buffer.from('isto nao e um pdf') };
  await page.locator('#arquivo').setInputFiles(falso);
  await page.getByLabel('Categoria do documento').selectOption({ label: 'Categoria sintética' });
  await page.getByLabel('Categoria do dado').selectOption({ label: 'Dado sintético' });
  await page.locator('#enviar-anexo').click();
  await expect(recusa).toBeVisible();
  await page.goto(urlFazenda(fazenda));
  await expect(page.getByText('Nenhum anexo', { exact: true })).toBeVisible();
  await conferirTela(page);
});

test('arquivar: o anexo segue na lista com selo "Arquivado" e baixável; desarquivar tira o selo (R10, R27)', async ({ page }, informacoes) => {
  await entrar(page, dados.administradora_a.cpf);
  const fazenda = await fazendaDoTeste(page, informacoes);
  const arquivo = arquivoSintetico('arquivar');
  await enviarAnexo(page, fazenda, arquivo);

  await linhaDoAnexo(page, arquivo.name).getByRole('link', { name: 'Arquivar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Arquivar anexo?', level: 1 })).toBeVisible();
  await page.getByRole('button', { name: 'Arquivar', exact: true }).click();
  await expect(page.getByText('Anexo arquivado.')).toBeVisible();
  const arquivado = linhaDoAnexo(page, arquivo.name);
  await expect(arquivado.getByText('Arquivado', { exact: true }).filter({ visible: true })).toBeVisible();
  await expect(arquivado.getByRole('link', { name: 'Baixar', exact: true })).toBeVisible();

  await arquivado.getByRole('link', { name: 'Desarquivar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Desarquivar anexo?', level: 1 })).toBeVisible();
  await page.getByRole('button', { name: 'Desarquivar', exact: true }).click();
  await expect(page.getByText('Anexo desarquivado.')).toBeVisible();
  await expect(linhaDoAnexo(page, arquivo.name).getByText('Arquivado', { exact: true })).toHaveCount(0);
  await conferirTela(page);
  await capturar(page, 'anexos-arquivar');
});

test('validade: pré-preenchida, troca para data passada (selo "Vencido"), vazia vira "não informado"; arquivado também edita (R15, decisão 1)', async ({ page }, informacoes) => {
  await entrar(page, dados.administradora_a.cpf);
  const fazenda = await fazendaDoTeste(page, informacoes);
  const arquivo = arquivoSintetico('validade');
  await enviarAnexo(page, fazenda, arquivo);

  await linhaDoAnexo(page, arquivo.name).getByRole('link', { name: 'Editar validade', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Validade do anexo', level: 1 })).toBeVisible();
  await expect(page.locator('#validade_em')).toHaveValue(/^\d{4}-\d{2}-\d{2}$/);
  // Data de dois dias atrás (UTC): passada em qualquer fuso, então o selo "Vencido" vale.
  const antesDeOntem = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
  await page.locator('#validade_em').fill(antesDeOntem);
  await page.getByRole('button', { name: 'Salvar validade', exact: true }).click();
  await expect(page.getByText('Validade salva.')).toBeVisible();
  await expect(linhaDoAnexo(page, arquivo.name).getByText('Vencido', { exact: true }).filter({ visible: true })).toBeVisible();

  // Validade vazia é "não informado", nunca zero (R15).
  await linhaDoAnexo(page, arquivo.name).getByRole('link', { name: 'Editar validade', exact: true }).click();
  await page.locator('#validade_em').fill('');
  await page.getByRole('button', { name: 'Salvar validade', exact: true }).click();
  await expect(linhaDoAnexo(page, arquivo.name).locator('td').nth(2)).toHaveText('não informado');

  // Arquivado ainda tem "Editar validade" para quem define validade (decisão 1).
  await linhaDoAnexo(page, arquivo.name).getByRole('link', { name: 'Arquivar', exact: true }).click();
  await page.getByRole('button', { name: 'Arquivar', exact: true }).click();
  await expect(page.getByText('Anexo arquivado.')).toBeVisible();
  await expect(linhaDoAnexo(page, arquivo.name).getByRole('link', { name: 'Editar validade', exact: true })).toBeVisible();
});

test('download: link local com download e noopener, 302 para o adaptador e nenhuma URL da Cloudinary no HTML (R9, R14)', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  await page.goto(urlFazenda(FAZENDA_A1));
  const botao = linhaDoAnexo(page, 'Documento ativo sintético').getByRole('link', { name: 'Baixar', exact: true });
  await expect(botao).toHaveAttribute('download', '');
  await expect(botao).toHaveAttribute('rel', 'noopener');
  const destino = await botao.getAttribute('href');
  expect(destino).toMatch(/^\/anexos\/[0-9a-f-]{36}\/baixar$/);
  const html = await page.content();
  expect(html, 'URL da Cloudinary no HTML').not.toMatch(/cloudinary/i);
  expect(html, 'URL do adaptador no HTML').not.toContain('falso.invalido');
  // Sem seguir o redirecionamento: a rota local responde 302 para o destino do adaptador em memória.
  const resposta = await page.request.get(destino, { maxRedirects: 0 });
  expect(resposta.status()).toBe(302);
  expect(resposta.headers().location).toMatch(/^https:\/\/falso\.invalido\//);
});

test('ficha do anexo: dados, histórico com o envio e sem "documento_baixado" (R28)', async ({ page }, informacoes) => {
  await entrar(page, dados.administradora_a.cpf);
  const fazenda = await fazendaDoTeste(page, informacoes);
  const arquivo = arquivoSintetico('ficha');
  await enviarAnexo(page, fazenda, arquivo);
  await linhaDoAnexo(page, arquivo.name).getByRole('link', { name: arquivo.name }).click();
  await expect(page.getByRole('heading', { name: 'Dados do anexo', level: 2 })).toBeVisible();
  const historico = page.getByRole('table', { name: 'Histórico do anexo', exact: true });
  await expect(historico.locator('tbody tr').filter({ hasText: 'Enviado' })).toHaveCount(1);
  await expect(page.getByText('documento_baixado')).toHaveCount(0);
  await conferirTela(page);
  await semCorteNaTela(page, '.ag-tabela-wrap'); // 320 px: dados e histórico do anexo cabem sem rolar por dentro da tabela (defeito da homologação)
  await capturar(page, 'anexos-ficha');
});

test('eliminar: só o Administrador da empresa, com justificativa; a linha fica "Eliminado" sem nome, link ou download (R23, R28)', async ({ page }, informacoes) => {
  await entrar(page, dados.administradora_a.cpf);
  const fazenda = await fazendaDoTeste(page, informacoes);
  const arquivo = arquivoSintetico('eliminar');
  await enviarAnexo(page, fazenda, arquivo);
  const id = await idDoAnexo(linhaDoAnexo(page, arquivo.name));

  await linhaDoAnexo(page, arquivo.name).getByRole('link', { name: 'Eliminar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Eliminar anexo?', level: 1 })).toBeVisible();
  // Caminho infeliz: a justificativa é obrigatória no campo (`required`), então o navegador não envia vazio e nada é eliminado.
  // A recusa do servidor sem justificativa fica no pytest (`MENSAGEM_JUSTIFICATIVA`, ver o teste citado no relatório).
  await expect(page.getByLabel('Justificativa', { exact: true })).toHaveAttribute('required', '');
  await page.getByRole('button', { name: 'Eliminar', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Eliminar anexo?', level: 1 })).toBeVisible();
  await expect(page.getByText('Anexo eliminado.')).toHaveCount(0);
  await page.getByLabel('Justificativa', { exact: true }).fill('Teste sintético de eliminação');
  await page.getByRole('button', { name: 'Eliminar', exact: true }).click();
  await expect(page.getByText('Anexo eliminado.')).toBeVisible();

  const eliminado = linhaDoAnexo(page, 'Anexo eliminado');
  await expect(eliminado.getByText('Eliminado', { exact: true }).filter({ visible: true })).toBeVisible();
  await expect(eliminado.getByRole('link')).toHaveCount(0);
  await expect(page.getByText(arquivo.name)).toHaveCount(0);

  // Ficha do eliminado: histórico visível, sem nome, sem URL e sem download.
  await page.goto(id);
  await expect(page.getByRole('heading', { name: 'Anexo eliminado', level: 1 })).toBeVisible();
  const html = await page.content();
  expect(html, 'nome do arquivo na ficha do eliminado').not.toContain(arquivo.name);
  expect(html, 'URL do adaptador na ficha do eliminado').not.toContain('falso.invalido');
  expect(html, 'URL da Cloudinary na ficha do eliminado').not.toMatch(/cloudinary/i);
  await expect(page.getByRole('table', { name: 'Histórico do anexo', exact: true }).getByText('Eliminado', { exact: true })).toBeVisible();
  await conferirTela(page);
  await capturar(page, 'anexos-eliminado');
  await conferirRotaNegada(page, `${id}/baixar`);
});

// Administrador da plataforma também elimina (R23): o anexo é criado pelo Administrador da empresa e eliminado pela plataforma.
test('eliminar pelo Administrador da plataforma com justificativa; a linha fica "Eliminado" (R23)', async ({ browser }, informacoes) => {
  const contextoA = await novoContexto(browser);
  let fazenda;
  let arquivo;
  try {
    const paginaA = await contextoA.newPage();
    await entrar(paginaA, dados.administradora_a.cpf);
    fazenda = await fazendaDoTeste(paginaA, informacoes);
    arquivo = arquivoSintetico('plataforma');
    await enviarAnexo(paginaA, fazenda, arquivo);
  } finally {
    await contextoA.close();
  }

  const contextoPlataforma = await novoContexto(browser);
  try {
    const pagina = await contextoPlataforma.newPage();
    await entrar(pagina, dados.plataforma.cpf);
    await pagina.goto(urlFazenda(fazenda));
    await linhaDoAnexo(pagina, arquivo.name).getByRole('link', { name: 'Eliminar', exact: true }).click();
    await expect(pagina.getByRole('heading', { name: 'Eliminar anexo?', level: 1 })).toBeVisible();
    await pagina.getByLabel('Justificativa', { exact: true }).fill('Teste sintético de eliminação pela plataforma');
    await pagina.getByRole('button', { name: 'Eliminar', exact: true }).click();
    await expect(pagina.getByText('Anexo eliminado.')).toBeVisible();
    await expect(linhaDoAnexo(pagina, 'Anexo eliminado').getByText('Eliminado', { exact: true }).filter({ visible: true })).toBeVisible();
    await conferirTela(pagina);
  } finally {
    await contextoPlataforma.close();
  }
});

test('Administrador de fazenda não vê "Eliminar" e recebe 404 por URL direta; técnico sem baixar não vê a seção (R23, R15)', async ({ page }) => {
  await entrar(page, dados.papeis.administrador_fazenda.cpf);
  await page.goto(urlFazenda(FAZENDA_A1));
  await expect(page.getByRole('heading', { name: 'Fazenda Inventada A1', level: 1 })).toBeVisible();
  await expect(linhaDoAnexo(page, 'Documento arquivado sintético')).toBeVisible();
  await expect(linhaDoAnexo(page, 'Documento arquivado sintético').getByRole('link', { name: 'Eliminar', exact: true })).toHaveCount(0);
  await conferirRotaNegada(page, `/anexos/${ARQUIVADO_A1}/eliminar`);
});

test('técnico sem "baixar_documento" não vê a seção nem a contagem de anexos da fazenda (R7, telas §1)', async ({ page }) => {
  await entrar(page, dados.papeis.tecnico_sem_baixar.cpf);
  await page.goto(urlFazenda(FAZENDA_A1));
  await expect(page.getByRole('heading', { name: 'Fazenda Inventada A1', level: 1 })).toBeVisible();
  await expect(tabelaDeAnexos(page)).toHaveCount(0);
  await expect(page.getByText('Documento ativo sintético')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Anexos', exact: true })).toHaveCount(0);
});

test('sem permissão por URL direta (envio, ficha e download) = 404 para técnico sem baixar, sem acesso e curadores vencido e revogado (R7, R9)', async ({ browser }) => {
  const quem = [
    dados.papeis.tecnico_sem_baixar,
    dados.sem_acesso,
    dados.papeis.curador_vencido,
    dados.papeis.curador_revogado,
  ];
  for (const pessoa of quem) {
    // Contexto por pessoa: o login de outra conta não pode herdar a sessão anterior.
    const contexto = await novoContexto(browser);
    try {
      const pagina = await contexto.newPage();
      await entrar(pagina, pessoa.cpf);
      await conferirRotaNegada(pagina, urlEnvio(FAZENDA_A1));
      await conferirRotaNegada(pagina, `/anexos/${ATIVO_A1}`);
      await conferirRotaNegada(pagina, `/anexos/${ATIVO_A1}/baixar`);
    } finally {
      await contexto.close();
    }
  }
});

test('categorias: Administrador, curador de empresa e curador de fazenda criam, editam, arquivam e desarquivam; "não informado" sem validade usual (R15, R21)', async ({ browser }, informacoes) => {
  const quem = [dados.administradora_a, dados.papeis.curador_empresa, dados.papeis.curador_fazenda];
  for (const pessoa of quem) {
    const contexto = await novoContexto(browser);
    try {
      const pagina = await contexto.newPage();
      await entrar(pagina, pessoa.cpf);
      await pagina.goto(URL_CATEGORIAS);
      const nome = nomeUnico('Categoria teste', informacoes);
      await pagina.getByLabel('Nome da categoria').fill(nome);
      await pagina.getByRole('button', { name: 'Salvar categoria', exact: true }).click();
      await expect(pagina.getByText('Categoria criada.')).toBeVisible();
      await expect(linhaDaCategoria(pagina, nome).locator('td').nth(1)).toHaveText('não informado');

      await linhaDaCategoria(pagina, nome).getByRole('link', { name: 'Editar', exact: true }).click();
      const editado = `${nome} editada`;
      await pagina.getByLabel('Nome da categoria').fill(editado);
      await pagina.getByLabel('Validade usual em dias').fill('45');
      await pagina.getByRole('button', { name: 'Salvar categoria', exact: true }).click();
      await expect(pagina.getByText('Categoria salva.')).toBeVisible();
      await expect(linhaDaCategoria(pagina, editado).locator('td').nth(1)).toHaveText('45 dias');

      await linhaDaCategoria(pagina, editado).getByRole('link', { name: 'Arquivar', exact: true }).click();
      await pagina.getByRole('button', { name: 'Arquivar categoria', exact: true }).click();
      await expect(pagina.getByText('Categoria arquivada.')).toBeVisible();
      await expect(pagina.getByRole('heading', { name: 'Arquivadas', level: 2 })).toBeVisible();

      await linhaDaCategoria(pagina, editado).getByRole('link', { name: 'Desarquivar', exact: true }).click();
      await pagina.getByRole('button', { name: 'Desarquivar categoria', exact: true }).click();
      await expect(pagina.getByText('Categoria desarquivada.')).toBeVisible();
      await conferirTela(pagina);
    } finally {
      await contexto.close();
    }
  }
});

test('categorias negadas por URL direta (404): técnico, outra empresa, concessão vencida e revogada, sem acesso (R21)', async ({ browser }) => {
  const quem = [
    dados.papeis.tecnico_com_baixar,
    dados.administrador_b,
    dados.papeis.curador_vencido,
    dados.papeis.curador_revogado,
    dados.sem_acesso,
  ];
  for (const pessoa of quem) {
    const contexto = await novoContexto(browser);
    try {
      const pagina = await contexto.newPage();
      await entrar(pagina, pessoa.cpf);
      await conferirRotaNegada(pagina, URL_CATEGORIAS);
    } finally {
      await contexto.close();
    }
  }
});

// Curador com concessão só na fazenda arquivada (016 T7.1): o escopo arquivado nega a categoria (404), e a concessão segue
// gravada (R11). A ficha arquivada continua consultável (leitura, `ver`, R11), mas sem a ação de envio do escopo arquivado.
test('categoria em escopo arquivado negada: Curador só da fazenda arquivada recebe 404 em categorias; a ficha abre só para leitura, sem "Enviar anexo" (R21, R11)', async ({ page }) => {
  await entrar(page, dados.papeis.curador_arquivado.cpf);
  await conferirRotaNegada(page, URL_CATEGORIAS);
  expect((await page.goto(urlFazenda(dados.fazenda_arquivada))).status()).toBe(200);
  await expect(page.getByRole('heading', { name: 'Fazenda Inventada A4 arquivada', level: 1 })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Enviar anexo', exact: true })).toHaveCount(0);
});

test('axe, sem rolagem horizontal e reducedMotion zera o movimento nas telas de anexo e categoria; 320 px tem "Enviar anexo" de 44 px (A16)', async ({ page }, informacoes) => {
  await entrar(page, dados.administradora_a.cpf);
  for (const url of [urlFazenda(FAZENDA_A1), urlEnvio(FAZENDA_A1), URL_CATEGORIAS]) {
    await page.goto(url);
    await conferirTela(page);
  }
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const url of [urlFazenda(FAZENDA_A1), URL_CATEGORIAS]) {
    await page.goto(url);
    expect(await movimentoAcimaDoPiso(page), `movimento acima do piso com reducedMotion: reduce em ${url}`).toEqual([]);
  }
  await page.goto(urlFazenda(FAZENDA_A1));
  if (informacoes.project.name.startsWith('celular')) {
    const medida = await caberNoBotao(page.getByRole('link', { name: 'Enviar anexo', exact: true }));
    expect(medida.altura, 'Enviar anexo abaixo de 44 px em 320').toBeGreaterThanOrEqual(44);
  }
  await capturar(page, 'anexos-movimento-reduzido');
});

// Bloco que corta conteúdo na horizontal: rolagem interna (tabela `.ag-tabela-wrap` ou barra `.ag-abas`) escondendo colunas ou abas.
async function semCorteNaTela(pagina, seletor) {
  const cortes = await pagina.evaluate((s) => [...document.querySelectorAll(s)]
    .filter((bloco) => bloco.scrollWidth > bloco.clientWidth)
    .map((bloco) => bloco.querySelector('caption')?.textContent ?? bloco.className), seletor);
  expect(cortes, `bloco que corta conteúdo na horizontal (${seletor})`).toEqual([]);
}

// Ação dentro da largura da tela: a caixa do elemento cabe entre as bordas, sem depender de rolagem interna do bloco.
async function dentroDaTela(localizador, pagina) {
  const caixa = await localizador.boundingBox();
  expect(caixa, 'ação sem caixa na página').not.toBeNull();
  expect(caixa.x, 'ação cortada pela borda esquerda').toBeGreaterThanOrEqual(0);
  expect(caixa.x + caixa.width, 'ação cortada pela borda direita').toBeLessThanOrEqual(pagina.viewportSize().width);
}

// Telas estreitas (defeito 320×568 da homologação, 016 T6.4): aba "Estudos", lista, categorias de documento e ações cabem na tela
// sem rolar por dentro. Vale nos dois tamanhos: em 1280 px a tela tem folga e o teste passa do mesmo jeito.
test('abas, lista e categorias de documento cabem na tela, com "Editar" e "Arquivar" à vista (320 px)', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  await page.goto(urlFazenda(FAZENDA_A1));
  await semCorteNaTela(page, '.ag-abas');
  await dentroDaTela(page.getByRole('link', { name: /^Estudos/ }), page);
  await page.goto(URL_CATEGORIAS);
  await semCorteNaTela(page, '.ag-tabela-wrap');
  const acoes = page.locator('tbody .ag-celula-acoes a');
  expect(await acoes.count(), 'categoria sem ação de linha').toBeGreaterThan(0);
  for (const acao of await acoes.all()) await dentroDaTela(acao, page);
});

// Eliminação é do Administrador da empresa inteira ou da plataforma (R23, decisão 13): o de outra empresa não alcança o anexo da A1
// nem por URL direta. A checagem de POST (com CSRF) fica no pytest; aqui a tela e a ficha do anexo alheio dão 404 sem o nome.
test('eliminar, ficha e download de anexo alheio pelo Administrador de outra empresa: 404 por URL direta, sem o nome (R23, R7)', async ({ browser }) => {
  const contexto = await novoContexto(browser);
  try {
    const pagina = await contexto.newPage();
    await entrar(pagina, dados.administrador_b.cpf);
    for (const caminho of [`/anexos/${ATIVO_A1}/eliminar`, `/anexos/${ATIVO_A1}`, `/anexos/${ATIVO_A1}/baixar`]) {
      const resposta = await pagina.goto(caminho);
      expect(resposta.status(), caminho).toBe(404);
      expect(await resposta.text(), `nome do anexo em ${caminho}`).not.toContain('Documento ativo sintético');
    }
    await expect(pagina.getByText('Documento ativo sintético')).toHaveCount(0);
  } finally {
    await contexto.close();
  }
});

// Eliminação por POST, com CSRF válido, do Administrador de outra empresa: 404 e o anexo da A1 segue na lista do Administrador da A.
test('eliminar por POST com CSRF do Administrador de outra empresa: 404 e o anexo da A1 não sai (R23, R7)', async ({ browser }) => {
  const contextoB = await novoContexto(browser);
  try {
    const pagina = await contextoB.newPage();
    await entrar(pagina, dados.administrador_b.cpf);
    const token = (await pagina.context().cookies()).find((cookie) => cookie.name === 'csrftoken')?.value;
    expect(token, 'cookie csrftoken depois do login do Administrador de outra empresa').toBeTruthy();
    const resposta = await pagina.request.post(`/anexos/${ATIVO_A1}/eliminar`, {
      headers: { 'X-CSRFToken': token },
      form: { justificativa: 'Teste sintético de eliminação alheia' },
    });
    expect(resposta.status(), 'POST de eliminar de outra empresa').toBe(404);
    expect(await resposta.text(), 'nome do anexo na resposta do POST alheio').not.toContain('Documento ativo sintético');
  } finally {
    await contextoB.close();
  }

  const contextoA = await novoContexto(browser);
  try {
    const pagina = await contextoA.newPage();
    await entrar(pagina, dados.administradora_a.cpf);
    await pagina.goto(urlFazenda(FAZENDA_A1));
    const linha = linhaDoAnexo(pagina, 'Documento ativo sintético');
    await expect(linha.getByRole('link', { name: 'Baixar', exact: true })).toBeVisible();
    await expect(linha.getByText('Eliminado', { exact: true })).toHaveCount(0);
  } finally {
    await contextoA.close();
  }
});
