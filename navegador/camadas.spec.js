'use strict';
// Testes de navegador da tela de camadas do Administrador (008 T4.2; R18, R21; A8): envio, prévia e publicação, nos dois
// tamanhos exigidos (1280×720 e 320×568, em `playwright.config.js`). Dado inventado: o envio sai da API com um GeoJSON
// sintético, e os estados de erro e de carregamento vêm de `page.route`, então nenhum teste grava dado de negócio além do envio.
const fs = require('node:fs');
const { test, expect } = require('@playwright/test');
const { dados, entrar, semRolagemHorizontal, acessivel, turmaDe, cpfSintetico } = require('./apoio.js');

const ENVIO_INEXISTENTE = '00000000-0000-0000-0000-000000000001';
const ARQUIVO_SINTETICO = Buffer.from(JSON.stringify({
  type: 'FeatureCollection',
  features: [{ type: 'Feature', properties: { valor: 1 }, geometry: { type: 'Point', coordinates: [-48.3, -10.7] } }],
}));
const RESPOSTA_DA_PREVIA = {
  formato: 'GeoJSON', tipo: 'Point', sistema: 'WGS 84', origem_sistema: 'formato', transformacao: 'equivalencia',
  avisos: [], contagem: 1, colunas: ['<img src=x onerror="alert(1)">'], nos_sugeridos: [null],
  colunas_detalhe: [{ nome: '<img src=x onerror="alert(1)">', tipo: 'texto', preenchidas: 1 }],
};

const FAZENDA = dados.fazendas_a[0];
const urlDaFazenda = (sufixo) => `/empresa/${dados.empresa_a}/fazenda/${FAZENDA}/${sufixo}`;

async function conferirTela(pagina) {
  await semRolagemHorizontal(pagina);
  await acessivel(pagina);
}

// O envio nasce pela API, com o token CSRF da própria tela de envio (o mesmo que `camadas.js` usa).
async function criarEnvio(pagina, conteudo = ARQUIVO_SINTETICO) {
  await pagina.goto(urlDaFazenda('camadas/novo'));
  const token = await pagina.locator('#formulario-envio input[name="csrfmiddlewaretoken"]').inputValue();
  const resposta = await pagina.request.post(`/api/v1/fazendas/${FAZENDA}/envios`, {
    headers: { 'X-CSRFToken': token },
    multipart: { arquivo: { name: 'camada-sintetica.geojson', mimeType: 'application/geo+json', buffer: conteudo } },
  });
  expect(resposta.status()).toBe(201);
  return (await resposta.json()).envio_id;
}

// Responde só as leituras da prévia (GET); o resto segue para a rede real.
function mockarPrevia(pagina, responder) {
  return pagina.route(/\/api\/v1\/envios\/[^/]+$/, (rota) => {
    if (rota.request().method() !== 'GET') return rota.continue();
    return responder(rota);
  });
}

test('envio: a tela de escolha de arquivo aparece e passa no axe', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  await page.goto(urlDaFazenda('camadas/novo'));
  await expect(page.locator('#formulario-envio')).toBeVisible();
  await conferirTela(page);
});

test('prévia real: o envio criado pela API mostra o resumo', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  const envioId = await criarEnvio(page);
  await page.goto(urlDaFazenda(`camadas/envio/${envioId}`));
  await expect(page.locator('#previa-conteudo')).toBeVisible();
  await expect(page.locator('#previa-resumo')).toContainText('Feições');
  await conferirTela(page);
});

// Ponto e linha desenham na prévia sem erro (o mapa aceita os tipos GeoJSON, e o validador continua estrito).
const GEOMETRIAS_SINTETICAS = {
  ponto: { type: 'Point', coordinates: [-48.3, -10.7] },
  linha: { type: 'LineString', coordinates: [[-48.31, -10.71], [-48.29, -10.69], [-48.28, -10.68]] },
};
for (const [nome, geometria] of Object.entries(GEOMETRIAS_SINTETICAS)) {
  test(`${nome}: a prévia desenha no mapa sem erro na região de camadas`, async ({ page }) => {
    await entrar(page, dados.administradora_a.cpf);
    const conteudo = Buffer.from(JSON.stringify({ type: 'FeatureCollection', features: [{ type: 'Feature', properties: { valor: 1 }, geometry: geometria }] }));
    const envioId = await criarEnvio(page, conteudo);
    await page.goto(urlDaFazenda(`camadas/envio/${envioId}`));
    await expect(page.locator('[data-mapa-pronto]')).toHaveCount(1);
    await expect(page.locator('[data-estado-de="camadas"]')).not.toContainText('Não foi possível carregar as camadas.');
    await conferirTela(page);
  });
}

test('carregando: a prévia mostra o aviso enquanto a API não responde', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  const envioId = await criarEnvio(page);
  await mockarPrevia(page, () => {}); // a resposta nunca chega: o aviso de carregamento fica na tela
  await page.goto(urlDaFazenda(`camadas/envio/${envioId}`));
  await expect(page.getByText('Carregando a prévia…')).toBeVisible();
  await conferirTela(page);
});

// Caminho pela interface (T4.2, B): o formulário de envio, a prévia, a publicação e a versão criada. A fazenda A3 tem estudo
// (`popular_sintetico`); a A1 segue sem, para o estado vazio. Nome de camada com sufixo: a publicação recusa nome repetido.
const FAZENDA_COM_ESTUDO = dados.fazendas_a[2];
const urlDaFazendaComEstudo = (sufixo) => `/empresa/${dados.empresa_a}/fazenda/${FAZENDA_COM_ESTUDO}/${sufixo}`;
// Polígono fora de todo nó: fica na própria fazenda sem escolha. (O quadrado antigo cruzava os dois nós com áreas iguais,
// que agora é empate e exige escolha, R7; este fluxo testa o formulário, não a escolha de nó.)
const GEOJSON_DE_POLIGONO = Buffer.from(JSON.stringify({
  type: 'FeatureCollection',
  features: [{ type: 'Feature', properties: { valor: 1, obs: 'sintetico' }, geometry: { type: 'Polygon', coordinates: [dados.camadas.fora] } }],
}));

test('pela interface: envia o arquivo, vê a prévia, publica e a versão fica em análise', async ({ page }, informacoes) => {
  await entrar(page, dados.administradora_a.cpf);
  await page.goto(urlDaFazendaComEstudo('camadas/novo'));
  await page.locator('#campo_arquivo').setInputFiles({ name: 'camada-sintetica.geojson', mimeType: 'application/geo+json', buffer: GEOJSON_DE_POLIGONO });
  await page.locator('#enviar').click();
  await page.waitForURL(/\/camadas\/envio\/[0-9a-f-]{36}$/);
  await expect(page.locator('#previa-conteudo')).toBeVisible();
  await expect(page.locator('#previa-resumo')).toContainText('Feições');
  await expect(page.locator('[data-mapa-pronto]')).toHaveCount(1);
  await page.getByRole('link', { name: 'Ir para a publicação' }).click();
  await expect(page.locator('#formulario-publicacao')).toBeVisible();
  await page.locator('#campo_nome').fill(`Camada ${informacoes.project.name} ${Date.now()}`);
  await page.locator('#campo_tema').fill('Tema sintético'); // igual ao tema do estudo: a publicação recusa tema diferente
  await page.locator('#campo_origem').fill('Levantamento sintético');
  await page.locator('#campo_sistema_confirmado').check();
  await page.getByRole('button', { name: 'Publicar camada' }).click();
  await expect(page.locator('#publicacao-final')).toContainText('Camada publicada');
  await conferirTela(page);
});

// Arquivo recusado antes do envio (012 T7.3): o aviso sai na escolha, o arquivo não fica escolhido e "Ler arquivo" segue
// desabilitado. Nenhuma requisição chega à API, então a página não muda de endereço.
async function escolherArquivoInvalido(page, arquivo, mensagem) {
  await page.goto(urlDaFazendaComEstudo('camadas/novo'));
  await page.locator('#campo_arquivo').setInputFiles(arquivo);
  await expect(page.locator('#aviso-envio')).toBeVisible();
  await expect(page.locator('#aviso-envio .ag-aviso-texto')).toContainText(mensagem);
  await expect(page.locator('#arquivo-escolhido')).toBeHidden();
  await expect(page.locator('#enviar')).toBeDisabled();
  await expect(page).toHaveURL(/\/camadas\/novo$/);
  await expect(page.locator('#formulario-envio')).toBeVisible();
  await conferirTela(page);
}

test('envio inválido: arquivo vazio mostra o erro na tela, sem sair do formulário e sem rolagem', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  await escolherArquivoInvalido(page, { name: 'vazio.geojson', mimeType: 'application/geo+json', buffer: Buffer.from('') }, 'O arquivo está vazio');
});

test('envio inválido: tipo fora da lista (.shp solto) é recusado antes da API', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  await escolherArquivoInvalido(page, { name: 'camada.shp', mimeType: 'application/octet-stream', buffer: Buffer.from('sintetico') }, 'Formato de arquivo não aceito');
});

test('envio inválido: arquivo acima de 50 MB é recusado no navegador, sem ir à API', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  // 50 MiB + 1 byte, do limite de `LIMITES_PADRAO`. Acima de 50 MB o Playwright não aceita buffer: vai por arquivo no diretório do teste.
  const caminho = test.info().outputPath('grande.geojson');
  fs.writeFileSync(caminho, Buffer.alloc(50 * 1024 * 1024 + 1, 0x20));
  await escolherArquivoInvalido(page, caminho, 'O arquivo é grande demais');
});

test('envio: nome da camada segue ao servidor e aparece na prévia; arquivo escolhido pode ser removido', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  await page.goto(urlDaFazendaComEstudo('camadas/novo'));
  await page.locator('#campo_nome_camada').fill('APP 2026 sintetica');
  await page.locator('#campo_arquivo').setInputFiles({ name: 'camada-sintetica.geojson', mimeType: 'application/geo+json', buffer: GEOJSON_DE_POLIGONO });
  await expect(page.locator('#arquivo-nome')).toHaveText('camada-sintetica.geojson');
  await expect(page.locator('#enviar')).toBeEnabled();
  await page.locator('#remover-arquivo').click();
  await expect(page.locator('#zona-envio')).toBeVisible();
  await expect(page.locator('#enviar')).toBeDisabled();
  await page.locator('#campo_arquivo').setInputFiles({ name: 'camada-sintetica.geojson', mimeType: 'application/geo+json', buffer: GEOJSON_DE_POLIGONO });
  await page.locator('#enviar').click();
  await page.waitForURL(/\/camadas\/envio\/[0-9a-f-]{36}$/);
  await expect(page.locator('#previa-resumo')).toContainText('APP 2026 sintetica');
  await expect(page.locator('#previa-resumo')).toContainText(' ha'); // o GeoJSON é de polígono: a área somada vem preenchida, em hectares
  await conferirTela(page);
});

test('envio: Enter e Espaço pedem a escolha de arquivo, e arrastar um arquivo destaca a zona e o escolhe', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  await page.goto(urlDaFazendaComEstudo('camadas/novo'));
  await page.locator('#campo_arquivo').focus();
  // O contrato da tela é: Enter e Espaço pedem o clique no campo de arquivo. A janela do navegador depende do gesto do teclado e
  // falha de vez em quando até num input nativo (medido: 18 de 20 em página mínima, sem código do projeto), então o teste conta o clique.
  await page.evaluate(() => {
    window.cliquesDoCampo = 0;
    document.getElementById('campo_arquivo').addEventListener('click', () => { window.cliquesDoCampo += 1; });
  });
  await page.keyboard.press('Enter');
  await page.keyboard.press('Space');
  await expect.poll(() => page.evaluate(() => window.cliquesDoCampo)).toBe(2);
  await page.locator('#campo_arquivo').setInputFiles({ name: 'pelo-teclado.geojson', mimeType: 'application/geo+json', buffer: GEOJSON_DE_POLIGONO });
  await expect(page.locator('#arquivo-nome')).toHaveText('pelo-teclado.geojson');
  await page.locator('#remover-arquivo').click();
  const zona = page.locator('#zona-envio .ag-envio');
  await zona.dispatchEvent('dragover', { dataTransfer: await page.evaluateHandle(() => new DataTransfer()) });
  await expect(zona).toHaveAttribute('data-arrastando', '');
  const arrastado = await page.evaluateHandle(() => {
    const transferencia = new DataTransfer();
    transferencia.items.add(new File(['{"type":"FeatureCollection","features":[]}'], 'arrastado.geojson', { type: 'application/geo+json' }));
    return transferencia;
  });
  await zona.dispatchEvent('drop', { dataTransfer: arrastado });
  await expect(page.locator('#arquivo-nome')).toHaveText('arrastado.geojson');
  await expect(zona).not.toHaveAttribute('data-arrastando', '');
  await conferirTela(page);
});

// Revisão de nós (R7, T4.1): a feição que cruza dois nós aparece na lista com a sugestão; a fora de todos os nós fica na
// própria fazenda sem escolha. As coordenadas vêm do seed (`dados.camadas`), não do spec.
function geojsonDeRevisao(aneis) {
  return Buffer.from(JSON.stringify({
    type: 'FeatureCollection',
    features: aneis.map((anel) => ({ type: 'Feature', properties: { valor: 1, obs: 'sintetico' }, geometry: { type: 'Polygon', coordinates: [anel] } })),
  }));
}

async function enviarEPrevia(page, conteudo) {
  await page.goto(urlDaFazendaComEstudo('camadas/novo'));
  await page.locator('#campo_arquivo').setInputFiles({ name: 'revisao.geojson', mimeType: 'application/geo+json', buffer: conteudo });
  await page.locator('#enviar').click();
  await page.waitForURL(/\/camadas\/envio\/[0-9a-f-]{36}$/);
  await expect(page.locator('#previa-conteudo')).toBeVisible();
  await expect(page.locator('[data-mapa-pronto]')).toHaveCount(1);
  await page.getByRole('link', { name: 'Ir para a publicação' }).click();
  await expect(page.locator('#formulario-publicacao')).toBeVisible();
}

async function preencherEPublicar(page, informacoes) {
  await page.locator('#campo_nome').fill(`Camada ${informacoes.project.name} ${Date.now()}`);
  await page.locator('#campo_tema').fill('Tema sintético');
  await page.locator('#campo_origem').fill('Levantamento sintético');
  await page.locator('#campo_sistema_confirmado').check();
  await page.getByRole('button', { name: 'Publicar camada' }).click();
}

test('trocar nó e publicar: a feição que cruza dois nós recebe o nó escolhido na lista', async ({ page }, informacoes) => {
  await entrar(page, dados.administradora_a.cpf);
  await enviarEPrevia(page, geojsonDeRevisao([dados.camadas.cruza]));
  await expect(page.locator('#revisao-nos .ag-campo')).toHaveCount(1);
  await conferirTela(page); // com a revisão aberta: axe (rótulo ligado ao select) e sem rolagem horizontal
  await page.locator('#revisao_no_1').selectOption({ label: 'Talhão A3-2' });
  await preencherEPublicar(page, informacoes);
  await expect(page.locator('#publicacao-final')).toContainText('Camada publicada');
  await conferirTela(page);
});

test('fora de nós: a feição fica na própria fazenda e publica sem escolher', async ({ page }, informacoes) => {
  await entrar(page, dados.administradora_a.cpf);
  await enviarEPrevia(page, geojsonDeRevisao([dados.camadas.fora]));
  await expect(page.locator('#revisao_no_1')).toHaveValue('');
  await preencherEPublicar(page, informacoes);
  await expect(page.locator('#publicacao-final')).toContainText('Camada publicada');
  await conferirTela(page);
});

test('vazio: fazenda sem estudo mostra o estado vazio na publicação, sem formulário', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  const envioId = await criarEnvio(page);
  await page.goto(urlDaFazenda(`camadas/envio/${envioId}/publicar`));
  await expect(page.getByText('não tem estudo cadastrado')).toBeVisible();
  await expect(page.locator('#formulario-publicacao')).toHaveCount(0);
  await conferirTela(page);
});

// O envio vencido nasce no `popular_sintetico` (mesmo dado de todo navegador, `dados.camadas.envio_vencido`); a tela não o cria.
test('expirado: envio vencido mostra o aviso, sem prévia nem formulário', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  await page.goto(urlDaFazenda(`camadas/envio/${dados.camadas.envio_vencido}`));
  await expect(page.getByText('Este envio expirou. Envie o arquivo de novo.')).toBeVisible();
  await expect(page.locator('[data-api-previa]')).toHaveCount(0);
  await conferirTela(page);
});

test('erro: falha da API vira aviso de erro na tela, sem prévia', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  const envioId = await criarEnvio(page);
  await mockarPrevia(page, (rota) => rota.fulfill({ status: 500, contentType: 'application/json', body: '{}' }));
  await page.goto(urlDaFazenda(`camadas/envio/${envioId}`));
  await expect(page.locator('#previa-erro')).toBeVisible();
  await expect(page.locator('#previa-erro')).toContainText('Não foi possível concluir. Tente de novo.');
  await expect(page.locator('#previa-conteudo')).toBeHidden();
  await conferirTela(page);
});

test('marcação vinda do arquivo aparece como texto escapado', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  const envioId = await criarEnvio(page);
  await mockarPrevia(page, (rota) => rota.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(RESPOSTA_DA_PREVIA) }));
  await page.goto(urlDaFazenda(`camadas/envio/${envioId}`));
  await expect(page.locator('#previa-colunas')).toContainText('<img src=x onerror="alert(1)">');
  await expect(page.locator('#previa-colunas img')).toHaveCount(0);
  await conferirTela(page);
});

test('sem permissão: quem não publica recebe 404 por URL direta, sem texto técnico', async ({ page }) => {
  await entrar(page, dados.sem_acesso.cpf);
  const resposta = await page.goto(urlDaFazenda('camadas/novo'));
  expect(resposta.status()).toBe(404);
  await expect(page.getByText('object (')).toHaveCount(0);
  await conferirTela(page);
});

test('envio inexistente por URL direta: 404 igual ao de envio alheio', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  const resposta = await page.goto(urlDaFazenda(`camadas/envio/${ENVIO_INEXISTENTE}`));
  expect(resposta.status()).toBe(404);
  await expect(page.getByText('object (')).toHaveCount(0);
});

test('escolha explícita de Própria fazenda numa feição que cruza: publica, e o texto da revisão diz o comportamento', async ({ page }, informacoes) => {
  await entrar(page, dados.administradora_a.cpf);
  await enviarEPrevia(page, geojsonDeRevisao([dados.camadas.cruza]));
  const texto = await page.locator('#revisao-bloco .ag-ajuda').first().textContent();
  expect(texto).toContain('já vêm com o nó de maior área escolhido');
  expect(texto).toContain('ficam na própria fazenda');
  await page.locator('#revisao_no_1').selectOption({ label: 'Própria fazenda' });
  await preencherEPublicar(page, informacoes);
  await expect(page.locator('#publicacao-final')).toContainText('Camada publicada');
  await conferirTela(page);
});

// Empate (R7): sem sugestão, a publicação não sai sem escolha; o aviso aparece na tela e nada é gravado.
test('empate: sem escolher, o aviso aparece e nada é publicado; escolhendo, publica', async ({ page }, informacoes) => {
  await entrar(page, dados.administradora_a.cpf);
  await enviarEPrevia(page, geojsonDeRevisao([dados.camadas.empate]));
  const select = page.locator('#revisao_no_1');
  await expect(select).toHaveValue('');
  await expect(select.locator('option').first()).toBeDisabled();
  await expect(select.locator('option').first()).toHaveText('Escolha o nó');
  await preencherEPublicar(page, informacoes);
  await expect(page.locator('#publicacao-erro')).toContainText('Escolha o nó das feições em empate antes de publicar.');
  await expect(page.locator('#publicacao-sucesso')).toBeHidden();
  await conferirTela(page);
  await select.selectOption({ label: 'Talhão A3-1' });
  await page.getByRole('button', { name: 'Publicar camada' }).click();
  await expect(page.locator('#publicacao-final')).toContainText('Camada publicada');
  await conferirTela(page);
});

// Pontos e linhas (R7 pela decisão do mantenedor): o ponto dentro do nó 1 vai a ele sem entrar na lista; a linha que cruza
// os dois nós aparece na lista, com o rótulo de cruzamento, e a pessoa pode publicar sem trocar (nó de maior comprimento).
// Um arquivo tem um tipo de geometria (test_tipo_misturado_na_mesma_camada_e_recusado): ponto e linha vão em envios separados.
test('ponto dentro do nó: publica sem lista (vai ao nó que o contém)', async ({ page }, informacoes) => {
  await entrar(page, dados.administradora_a.cpf);
  const conteudo = Buffer.from(JSON.stringify({ type: 'FeatureCollection', features: [
    { type: 'Feature', properties: { valor: 1 }, geometry: { type: 'Point', coordinates: dados.camadas.ponto } },
  ] }));
  await enviarEPrevia(page, conteudo);
  await expect(page.locator('#revisao-bloco')).toBeHidden();  // ponto dentro de um nó não entra na lista
  await preencherEPublicar(page, informacoes);
  await expect(page.locator('#publicacao-final')).toContainText('Camada publicada');
  await conferirTela(page);
});

test('linha que cruza dois nós: entra na lista com o rótulo de cruzamento e publica', async ({ page }, informacoes) => {
  await entrar(page, dados.administradora_a.cpf);
  const conteudo = Buffer.from(JSON.stringify({ type: 'FeatureCollection', features: [
    { type: 'Feature', properties: { valor: 2 }, geometry: { type: 'LineString', coordinates: dados.camadas.linha } },
  ] }));
  await enviarEPrevia(page, conteudo);
  await expect(page.locator('#revisao-nos .ag-campo')).toHaveCount(1);
  await expect(page.locator('#revisao-nos label').first()).toContainText('cruza 2 nós');
  await conferirTela(page);
  await preencherEPublicar(page, informacoes);
  await expect(page.locator('#publicacao-final')).toContainText('Camada publicada');
  await conferirTela(page);
});

// Entrada pela página da fazenda (P2 navegação): a ação "Publicar camada" leva à tela de envio; quem não publica não a vê.
test('a página da fazenda leva à publicação pela ação, e quem não publica não vê o link', async ({ page }, informacoes) => {
  await entrar(page, dados.administradora_a.cpf);
  await page.goto(urlDaFazendaComEstudo(''));
  await page.getByRole('link', { name: 'Enviar camada' }).click();
  await expect(page).toHaveURL(/\/camadas\/novo$/);
  await expect(page.locator('#formulario-envio')).toBeVisible();
  await conferirTela(page);
  await page.context().clearCookies();
  await entrar(page, turmaDe(informacoes).usuaria.cpf);
  await page.goto(urlDaFazenda(''));
  await expect(page.getByRole('link', { name: 'Enviar camada' })).toHaveCount(0);
  await conferirTela(page);
});

// Escolha da fazenda antes do envio (012 T8.4a): com mais de uma fazenda que a pessoa publica, "Enviar camada" abre a lista da empresa.
test('escolha da fazenda: com mais de uma, Enviar camada abre a lista da empresa e leva ao envio', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  await page.getByRole('link', { name: 'Enviar camada' }).click();
  await expect(page).toHaveURL(/\/camadas\/nova\/\?empresa=\d+$/);
  await expect(page.getByRole('heading', { name: 'Enviar camada', level: 1 })).toBeVisible();
  await conferirTela(page);
  await page.locator('.ag-tabela tbody a').first().click();
  await expect(page).toHaveURL(/\/camadas\/novo$/);
  await expect(page.locator('#formulario-envio')).toBeVisible();
  await conferirTela(page);
});

test('escolha da fazenda: quem não publica recebe 404 por URL direta, sem texto técnico', async ({ page }) => {
  await entrar(page, dados.sem_acesso.cpf);
  const resposta = await page.goto('/camadas/nova/');
  expect(resposta.status()).toBe(404);
  await expect(page.getByText('object (')).toHaveCount(0);
  await conferirTela(page);
});

// Lista de camadas aguardando publicação (012 T7.2; R25, Q11): o item do menu leva à lista, e quem não publica não a alcança.
test('pendências: o envio que a pessoa acabou de mandar aparece em Camadas, com Retomar e o contador no menu', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  await criarEnvio(page);
  await page.goto('/camadas/');
  await expect(page.getByRole('heading', { name: 'Camadas', level: 1 })).toBeVisible();
  const tabela = page.getByRole('table', { name: 'Camadas aguardando publicação' });
  await expect(tabela.getByText('Sem informação', { exact: true }).first()).toBeVisible();
  await expect(tabela.getByRole('link', { name: 'Retomar' }).first()).toBeVisible();
  // Abaixo de 64 rem o menu fica na gaveta, fechada: abre antes de procurar o item (o botão só existe nesse tamanho).
  const abrirMenu = page.getByRole('button', { name: 'Abrir menu' });
  if (await abrirMenu.isVisible()) await abrirMenu.click();
  // O contador é a quantidade de pendências de todas as empresas da pessoa (Q11), não só do envio desta prova: confere com as linhas.
  const linhas = await tabela.locator('tbody tr').count();
  await expect(page.getByRole('navigation', { name: 'Menu principal' }).getByRole('link', { name: 'Camadas' })).toContainText(String(linhas));
  await conferirTela(page);
});

test('pendências: quem não publica recebe 404 em /camadas/, sem texto técnico', async ({ page }) => {
  await entrar(page, dados.sem_acesso.cpf);
  const resposta = await page.goto('/camadas/');
  expect(resposta.status()).toBe(404);
  await expect(page.getByText('object (')).toHaveCount(0);
  await conferirTela(page);
});

// Regressão (revisão da PR 108): a barra "Enviar camada" encostava na tabela de pendências (vão de 0 px). A tabela tem de
// ficar a 16 px (`--espaco-4`) da barra, nos dois tamanhos; o caminho vazio não entra aqui, porque o vazio já tem o próprio padding.
test('pendências: a tabela fica afastada da barra "Enviar camada"', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  await criarEnvio(page);
  await page.goto('/camadas/');
  const vao = await page.evaluate(() => {
    const barra = [...document.querySelectorAll('.ag-painel-acoes')].find((el) => el.textContent.includes('Enviar camada'));
    const tabela = document.querySelector('.ag-tabela-wrap');
    return tabela.getBoundingClientRect().top - barra.getBoundingClientRect().bottom;
  });
  expect(vao).toBeGreaterThanOrEqual(16);
  await conferirTela(page);
});

// Spec 015, T5.3 e T6.1: envio com limite, divisão e coluna de cultura. Empresa própria do teste, porque o estudo
// sintético da empresa A já tem uma divisão na vigente (uma divisão por revisão no banco). Ao publicar, o item nasce
// com as três marcas e aparece assim na revisão em análise.
test('envio com limite e cultura: as marcas aparecem no item da revisão em análise', async ({ page }, informacoes) => {
  const projeto = informacoes.project.name;
  const base = 100000000 + Math.floor(Math.random() * 800000000);
  const cpf = cpfSintetico(base);
  const senha = `T53-${require('node:crypto').randomBytes(12).toString('hex')}`;
  await entrar(page, dados.plataforma.cpf);
  await page.goto('/empresas/nova');
  const empresaNome = `Empresa Marcas ${projeto} ${Date.now()}`;
  await page.getByLabel('Nome da empresa').fill(empresaNome);
  await page.getByLabel('Nome do primeiro Administrador').fill('Administrador Marcas');
  await page.getByLabel('E-mail do Administrador').fill(`marcas-${projeto}-${Date.now()}@exemplo.test`);
  await page.getByLabel('CPF do Administrador').fill(cpf);
  await page.getByRole('button', { name: 'Criar empresa' }).click();
  const temporaria = (await page.locator('strong.ag-mono').textContent()).trim();
  await page.getByRole('link', { name: 'Abrir a empresa' }).click();
  const empresa = page.url().match(/empresa\/(\d+)\//)[1];
  await page.context().clearCookies();
  await entrar(page, cpf, temporaria);
  await expect(page.getByRole('heading', { name: 'Trocar senha', level: 1 })).toBeVisible();
  await page.getByLabel('Senha atual').fill(temporaria);
  await page.getByLabel('Senha nova', { exact: true }).fill(senha);
  await page.getByLabel('Repita a senha nova').fill(senha);
  await page.getByRole('button', { name: 'Salvar senha' }).click();
  await expect(page.getByText(/Senha alterada/)).toBeVisible();
  await entrar(page, cpf, senha);

  // Tipo de estudo com uma camada esperada de polígono, fazenda e estudo.
  const tipo = `Tipo Marcas ${projeto} ${Date.now()}`;
  await page.goto(`/empresa/${empresa}/tipos-de-estudo/`);
  await page.getByRole('link', { name: 'Criar tipo de estudo' }).click();
  await page.getByLabel('Nome do tipo').fill(tipo);
  await page.getByLabel('Descrição').fill('Tipo sintético das marcas');
  await page.getByRole('button', { name: 'Criar tipo' }).click();
  await page.getByRole('link', { name: 'Nova camada esperada' }).click();
  await page.getByLabel('Sigla', { exact: true }).fill('MAR');
  await page.getByLabel('Nome', { exact: true }).fill('Camada das marcas');
  await page.getByLabel('Polígono', { exact: true }).check();
  await page.getByLabel('Obrigatoriedade').selectOption({ label: 'Obrigatória' });
  await page.getByLabel('Ordem de cadastro').fill('1');
  await page.getByLabel('Ordem de desenho').fill('1');
  await page.getByRole('button', { name: 'Criar camada' }).click();

  await page.goto(`/empresa/${empresa}/`);
  await page.locator('summary[aria-label="Mais ações"]').click();
  await page.locator('.ag-mais-acoes-lista').getByRole('link', { name: 'Cadastrar fazenda' }).click();
  const fazendaNome = `Fazenda Marcas ${projeto} ${Date.now()}`;
  await page.getByLabel('Nome da fazenda').fill(fazendaNome);
  await page.getByRole('button', { name: 'Cadastrar fazenda' }).click();
  const fazenda = page.url().match(/fazenda\/(\d+)\//)[1];
  // A divisão por coluna liga cada feição ao nó com o mesmo nome do valor: o arquivo sintético usa `talhao = Norte`.
  await page.goto(`/empresa/${empresa}/fazenda/${fazenda}/?aba=divisao`);
  await page.locator('summary[aria-label="Mais ações"]').click();
  await page.getByRole('link', { name: 'Cadastrar sub-área' }).first().click();
  await page.getByLabel('Nome de gleba').fill('Norte');
  await page.getByRole('button', { name: 'Cadastrar gleba' }).click();
  await page.goto(`/empresa/${empresa}/fazenda/${fazenda}/?aba=estudos`);
  await page.getByRole('link', { name: 'Novo estudo' }).click();
  await page.getByLabel('Nome do estudo').fill(`Estudo Marcas ${projeto} ${Date.now()}`);
  await page.getByLabel('Tipo de estudo').selectOption({ label: tipo });
  await page.getByRole('button', { name: 'Criar estudo' }).click();
  await expect(page.getByRole('heading', { name: /Estudo Marcas/, level: 1 })).toBeVisible();
  const estudo = page.url().match(/estudo\/(\d+)(?:\?|$)/)[1];

  // Envio com as três colunas do arquivo e publicação com divisão, limite e cultura.
  await page.getByRole('link', { name: 'Enviar camada', exact: false }).first().click();
  await page.locator('#campo_arquivo').setInputFiles({
    name: `marcas-${Date.now()}.geojson`,
    mimeType: 'application/geo+json',
    buffer: Buffer.from(JSON.stringify({
      type: 'FeatureCollection',
      features: [{ type: 'Feature', properties: { talhao: 'Norte', cultura: 'Soja' }, geometry: { type: 'Polygon', coordinates: [dados.camadas.fora] } }],
    })),
  });
  await page.locator('#enviar').click();
  await page.waitForURL(/\/camadas\/envio\/[0-9a-f-]{36}$/);
  await expect(page.locator('#previa-conteudo')).toBeVisible();
  await page.getByRole('link', { name: 'Ir para a publicação' }).click();
  await expect(page.locator('#formulario-publicacao')).toBeVisible();
  await expect(page.locator('#campo_coluna_no option', { hasText: 'talhao' })).toHaveCount(1);
  const nomeCamada = `Camada Marcas ${projeto} ${Date.now()}`;
  await page.locator('#campo_nome').fill(nomeCamada);
  await page.locator('#campo_origem').fill('Levantamento sintético do navegador');
  await page.locator('#campo_coluna_no').selectOption({ label: 'talhao' });
  await expect(page.locator('#campo_coluna_cultura')).toBeEnabled();
  await page.locator('#campo_coluna_cultura').selectOption({ label: 'cultura' });
  await page.locator('#campo_limite').selectOption({ label: 'Marcar como limite' });
  await page.locator('#campo_sistema_confirmado').check();
  await page.getByRole('button', { name: 'Publicar camada' }).click();
  await expect(page.locator('#publicacao-final')).toBeVisible();
  await expect(page.locator('#publicacao-final')).toContainText('Camada publicada');
  await conferirTela(page);

  // A revisão em análise mostra o item com as três marcas.
  await page.goto(`/empresa/${empresa}/fazenda/${fazenda}/estudo/${estudo}`);
  await page.getByRole('link', { name: 'Ver revisão em análise' }).click();
  const linha = page.getByRole('table', { name: 'Itens da revisão' }).getByRole('row', { name: new RegExp(nomeCamada) });
  await expect(linha).toContainText('Divisão: talhao');
  await expect(linha).toContainText('Limite da fazenda');
  await expect(linha).toContainText('Cultura: cultura');
  await conferirTela(page);
});
