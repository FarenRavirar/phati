'use strict';
// Mapa de teste de layout (spec 004 R1, R3, R16; T1.7). Roda com PHATI_MAPA_TESTE_ATIVO=1 e PHATI_AMBIENTE=teste (job
// `navegador`). MapLibre real no Chromium, fundo neutro, sem rede externa e sem violação de política de conteúdo.
const { test, expect } = require('@playwright/test');
const { dados, entrar, semRolagemHorizontal, acessivel, observarRequisicoesExternas, LON0, LAT0, noMapa, esperarOcioso, tocar } = require('./apoio.js');

const url = (empresa, fazenda) => `/empresa/${empresa}/fazenda/${fazenda}/`;

async function abrirMapa(page, baseURL) {
  const externas = observarRequisicoesExternas(page, baseURL);
  const violacoes = [];
  page.on('console', (m) => { if (/Content Security Policy/i.test(m.text())) violacoes.push(m.text()); });
  await entrar(page, dados.administradora_a.cpf);
  const resposta = await page.goto(url(dados.empresa_a, dados.fazendas_a[0]));
  return { resposta, externas, violacoes };
}

test('o mapa abre com fundo neutro, sem violação de política e sem rede externa', async ({ page, baseURL }) => {
  const { resposta, externas, violacoes } = await abrirMapa(page, baseURL);
  const politica = resposta.headers()['content-security-policy'];
  expect(politica).toContain("img-src 'self' data: blob:");
  expect(politica).not.toContain('worker-src');
  expect(politica).not.toContain('unsafe-eval');
  const mapa = page.locator('[data-mapa]');
  await expect(mapa).toHaveAttribute('data-mapa-pronto', 'sim');
  await expect(mapa).not.toHaveAttribute('data-mapa-erro', /.*/);
  await expect(mapa.locator('canvas.maplibregl-canvas')).toBeVisible();
  await expect(mapa).toHaveAttribute('data-mapa-fundo', '#e8ecef'); // COR_DO_FUNDO de fundo-neutro.js, lida do estilo ativo
  await expect(page.getByText('Não foi possível abrir o mapa neste navegador.')).toBeHidden();
  expect(violacoes, 'violação de CSP no console').toEqual([]);
  expect(externas, 'requisição para host que não é o do app').toEqual([]);
  await semRolagemHorizontal(page);
  await acessivel(page);
});

test('o mapa preenche a região abaixo do título (sem faixa vazia)', async ({ page, baseURL }) => {
  await abrirMapa(page, baseURL);
  await expect(page.locator('[data-mapa]')).toHaveAttribute('data-mapa-pronto', 'sim');
  const regiao = await page.locator('.regiao-mapa').boundingBox();
  const mapa = await page.locator('[data-mapa]').boundingBox();
  const folga = regiao.y + regiao.height - (mapa.y + mapa.height);
  expect(folga, `faixa vazia de ${folga}px abaixo do mapa`).toBeLessThanOrEqual(24);
});

test('falha ao carregar o motor mostra o aviso na região, nunca região vazia', async ({ page }) => {
  await page.route('**/maplibre-gl.mjs', (rota) => rota.abort());
  await entrar(page, dados.administradora_a.cpf);
  await page.goto(url(dados.empresa_a, dados.fazendas_a[0]));
  await expect(page.locator('[data-mapa]')).toHaveAttribute('data-mapa-erro', 'sim');
  await expect(page.getByText('Não foi possível abrir o mapa neste navegador.')).toBeVisible();
  await acessivel(page);
});

test('enquanto o motor carrega, o aviso de falha fica oculto (estado inicial não afirma falha)', async ({ page }) => {
  await page.route('**/maplibre-gl.mjs', async (rota) => { await new Promise((ok) => setTimeout(ok, 2000)); await rota.continue(); });
  await entrar(page, dados.administradora_a.cpf);
  await page.goto(url(dados.empresa_a, dados.fazendas_a[0]));
  await expect(page.locator('[data-mapa]')).not.toHaveAttribute('data-mapa-pronto', /.*/);
  await expect(page.getByText('Não foi possível abrir o mapa neste navegador.')).toBeHidden();
  await expect(page.locator('[data-mapa]')).toHaveAttribute('data-mapa-pronto', 'sim');
  await expect(page.getByText('Não foi possível abrir o mapa neste navegador.')).toBeHidden();
});

test('falha ao carregar o próprio mapa.js também deixa o aviso visível', async ({ page }) => {
  await page.route('**/projeto/mapa.js', (rota) => rota.abort());
  await entrar(page, dados.administradora_a.cpf);
  await page.goto(url(dados.empresa_a, dados.fazendas_a[0]));
  await expect(page.getByRole('button', { name: 'Centralizar na minha posição' })).toBeDisabled(); // sem o script, o botão não promete o que não faz
  await expect(page.getByText('Não foi possível abrir o mapa neste navegador.')).toBeVisible();
  await expect(page.locator('[data-mapa]')).not.toHaveAttribute('data-mapa-pronto', /.*/);
  await acessivel(page);
});

test('o detector de rede externa reprova quando uma requisição externa acontece', async ({ page, baseURL }) => {
  const externas = observarRequisicoesExternas(page, baseURL);
  await page.goto('http://externo.invalid/').catch(() => {});
  expect(externas).toEqual(['http://externo.invalid/']);
});

test('outras páginas seguem com a política da 002 (sem blob nem worker)', async ({ page }) => {
  await entrar(page, dados.administradora_a.cpf);
  const resposta = await page.goto('/empresas/');
  const politica = resposta.headers()['content-security-policy'];
  expect(politica).not.toContain('blob:');
  expect(politica).not.toContain('worker-src');
});

test('sem acesso à fazenda, o mapa não existe por URL direta (404)', async ({ page }) => {
  await entrar(page, dados.sem_acesso.cpf);
  const resposta = await page.goto(url(dados.empresa_a, dados.fazendas_a[0]));
  expect(resposta.status()).toBe(404);
  await expect(page.locator('[data-mapa]')).toHaveCount(0);
});

// ---- Fase 2 (T2.4 a T2.7): camadas sintéticas, ordem, transparência, consulta, estados e posição ----------------------
// Pontos do dado sintético, em torno de LON0, LAT0 (camadas_sinteticas.py): P1 em três camadas; P2, P3 e P4 em uma feição só.
const P1 = [LON0, LAT0];
const P2 = [LON0 - 0.027, LAT0 + 0.008];
const P3 = [LON0 + 0.027, LAT0 + 0.008];
const P4 = [LON0, LAT0 - 0.027];

async function abrirComCamadas(page, baseURL) {
  const abertura = await abrirMapa(page, baseURL);
  await expect(page.locator('[data-mapa]')).toHaveAttribute('data-mapa-pronto', 'sim');
  await expect(page.locator('[data-camada]')).toHaveCount(3);
  await esperarOcioso(page);
  return abertura;
}

const idsDasCamadas = (page) => noMapa(page, (m) => m.getStyle().layers.map((l) => l.id).filter((id) => id.startsWith('camada-')));
const itensDaConsulta = (page) => page.locator('[data-lista-consulta] li button');

// A ficha flutuante (à direita, 360 px) cobre parte das feições: o toque seguinte vem depois de fechá-la, como a pessoa faria (spec 012, R22).
async function fecharSeAberta(page) {
  if (await page.locator('[data-ficha-flutuante]').isVisible()) await page.getByRole('button', { name: 'Fechar ficha' }).click();
}
// Abaixo de 48 rem a folha cobre o painel e a metade de baixo do mapa, e o toque anterior deslocou a vista (o ponto tocado vai para o topo
// à vista): o ponto seguinte é centralizado antes do toque, senão um vizinho sai da largura do mapa (telas §4, linha 140).
async function tocarDepoisDeFechar(page, ponto) {
  await fecharSeAberta(page);
  if (estreitoDoPage(page)) await noMapa(page, (m, centro) => m.jumpTo({ center: centro }), ponto);
  await tocar(page, ponto);
}

test('as três camadas abrem ligadas, o mapa enquadra a extensão e a legenda lista as três', async ({ page, baseURL }) => {
  const { externas, violacoes } = await abrirComCamadas(page, baseURL);
  await expect(page.getByRole('button', { name: /^Ocultar Camada/ })).toHaveCount(3);
  await expect(page.locator('[data-legenda] .ag-legenda-item')).toHaveText(['Camada A', 'Camada B', 'Camada C']);
  expect(await idsDasCamadas(page)).toEqual([
    'camada-c-preenchimento', 'camada-c-contorno', 'camada-c-linhas', 'camada-c-pontos', 'camada-b-preenchimento', 'camada-b-contorno', 'camada-b-linhas', 'camada-b-pontos', 'camada-a-preenchimento', 'camada-a-contorno', 'camada-a-linhas', 'camada-a-pontos']);
  const cobre = await noMapa(page, (m, pontos) => {
    const b = m.getBounds();
    return pontos.every((ponto) => b.contains(ponto));
  }, [[LON0 - 0.034, LAT0 - 0.034], [LON0 + 0.034, LAT0 + 0.014]]);
  expect(cobre, 'a extensão sintética cabe no enquadramento').toBe(true);
  expect(violacoes).toEqual([]);
  expect(externas).toEqual([]);
  await semRolagemHorizontal(page);
  await acessivel(page);
});

test('desligar e ligar uma camada muda a visibilidade das duas camadas de desenho e a legenda', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  await page.getByRole('button', { name: 'Ocultar Camada B' }).click();
  const visibilidade = () => noMapa(page, (m) => ['camada-b-preenchimento', 'camada-b-contorno'].map((id) => m.getLayoutProperty(id, 'visibility')));
  expect(await visibilidade()).toEqual(['none', 'none']);
  await expect(page.locator('[data-legenda] .ag-legenda-item')).toHaveText(['Camada A', 'Camada C']);
  await page.getByRole('button', { name: 'Mostrar Camada B' }).click();
  expect(await visibilidade()).toEqual(['visible', 'visible']);
  await expect(page.locator('[data-legenda] .ag-legenda-item')).toHaveText(['Camada A', 'Camada B', 'Camada C']);
});

test('todas desligadas: a consulta não acha nada e a legenda fica vazia (caminho infeliz)', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  for (const nome of ['Camada A', 'Camada B', 'Camada C']) await page.getByRole('button', { name: `Ocultar ${nome}` }).click();
  await expect(page.locator('[data-legenda] .ag-legenda-item')).toHaveCount(0);
  await tocar(page, P1);
  await expect(page.locator('[data-estado-de="consulta"]')).toContainText('Sem informação.');
  await expect(itensDaConsulta(page)).toHaveCount(0);
});

test('subir e descer muda a ordem de desenho no estilo, na lista e na legenda', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  await expect(page.getByRole('button', { name: 'Subir Camada A na ordem de desenho' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Descer Camada C na ordem de desenho' })).toBeDisabled();
  await page.getByRole('button', { name: 'Subir Camada B na ordem de desenho' }).click();
  expect(await idsDasCamadas(page)).toEqual([
    'camada-c-preenchimento', 'camada-c-contorno', 'camada-c-linhas', 'camada-c-pontos', 'camada-a-preenchimento', 'camada-a-contorno', 'camada-a-linhas', 'camada-a-pontos', 'camada-b-preenchimento', 'camada-b-contorno', 'camada-b-linhas', 'camada-b-pontos']);
  await expect(page.locator('[data-legenda] .ag-legenda-item')).toHaveText(['Camada B', 'Camada A', 'Camada C']);
  await tocar(page, P1); // a consulta segue a nova ordem de desenho
  await expect(itensDaConsulta(page).first()).toContainText('Camada B');
  await fecharSeAberta(page);
  await page.getByRole('button', { name: 'Descer Camada B na ordem de desenho' }).click();
  await expect(page.locator('[data-legenda] .ag-legenda-item')).toHaveText(['Camada A', 'Camada B', 'Camada C']);
});

test('o controle de opacidade muda a opacidade do preenchimento e do contorno', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  const opacidades = () => noMapa(page, (m) => [m.getPaintProperty('camada-c-preenchimento', 'fill-opacity'), m.getPaintProperty('camada-c-contorno', 'line-opacity')]);
  expect(await opacidades()).toEqual([0.6, 0.6]);
  await page.getByRole('slider', { name: 'Opacidade de Camada C, em porcentagem' }).fill('0');
  expect(await opacidades()).toEqual([0, 0]);
  await page.getByRole('slider', { name: 'Opacidade de Camada C, em porcentagem' }).fill('100');
  expect(await opacidades()).toEqual([1, 1]);
});

test('tocar onde há duas camadas e uma em análise lista exatamente três itens na ordem de desenho, com latitude e longitude', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  await tocar(page, P1);
  const itens = itensDaConsulta(page);
  await expect(itens).toHaveCount(3);
  await expect(itens.nth(0)).toContainText('Camada A: Teor de argila, 32 % (Vigente, Medição de campo)');
  await expect(itens.nth(1)).toContainText('Camada B: Acidez do solo, 5,8 pH (Vigente, Estimativa)');
  await expect(itens.nth(2)).toContainText('Camada C: Declividade, 0 % (Em análise, Medição de campo)');
  await expect(page.locator('[data-coordenadas-consulta]')).toContainText(/Latitude -10,7[45]\d+, longitude -48,(29|30)\d+/);
  await expect(page.locator('[data-campo="camada"]')).toHaveText('Camada A'); // a ficha abre no painel da 003, com o primeiro item
  await itens.nth(1).click();
  await expect(page.locator('[data-campo="origem"]')).toHaveText('Estimativa');
  await expect(page.locator('[data-campo="metodo"]')).toHaveText('Interpolação sintética');
  await fecharSeAberta(page);
  await page.getByRole('button', { name: 'Ocultar Camada C' }).click(); // desligada não entra na consulta
  await tocarDepoisDeFechar(page, P1);
  await expect(itensDaConsulta(page)).toHaveCount(2);
});

test('substituída, arquivada e sem valor aparecem como tal, e ausente nunca vira zero', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  // Abaixo de 48 rem o painel cobre a metade de baixo e a faixa de controles fica no centro: a vista se centraliza em P4, com P2 e P3 no
  // topo livre (spec 012, R11, R22). P4 cai na feição sem valor, então o teste segue igual.
  if ((page.viewportSize()?.width ?? 1280) <= 768) await noMapa(page, (m, centro) => m.jumpTo({ center: centro, padding: { top: 0, right: 0, bottom: 250, left: 0 } }), P4);
  await tocar(page, P2);
  await expect(itensDaConsulta(page)).toHaveCount(1);
  await expect(page.locator('[data-campo="situacao"]')).toHaveText('Substituída');
  await tocarDepoisDeFechar(page, P3);
  await expect(page.locator('[data-campo="situacao"]')).toHaveText('Arquivada');
  await tocarDepoisDeFechar(page, P4);
  await expect(page.locator('[data-campo="valor"]')).toHaveText('Sem informação');
  await expect(page.locator('[data-campo="valor"]')).not.toHaveText(/^0/);
});

test('tocar onde não há feição mostra sem informação, as coordenadas e limpa a ficha anterior', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  await tocar(page, P1);
  await expect(page.locator('[data-campo="camada"]')).toHaveText('Camada A');
  // Canto superior direito: fora das feições e fora do painel de camadas, que cobre o canto esquerdo (spec 012, R22).
  const [x, y] = await cantoVazio(page);
  await page.mouse.click(x, y);
  await expect(page.locator('[data-estado-de="consulta"]')).toContainText('Sem informação.');
  await expect(page.locator('[data-coordenadas]')).toBeVisible();
  await expect(page.locator('[data-campo="camada"]')).toHaveCount(0); // ficha velha não fica sob consulta nova
  await expect(page.locator('[data-estado-de="ficha"]')).toContainText('A ficha, as fontes e as ressalvas aparecem aqui.');
});

test('tocar num ponto vazio depois de uma consulta limpa o cabeçalho da ficha e a seleção da consulta anterior', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  await tocar(page, P1);
  await expect(page.locator('[data-ficha-pai]')).toHaveText('Camada A');
  await expect(page.locator('[data-ficha-situacao]')).toHaveText('Vigente');
  const [x, y] = await cantoVazio(page);
  await page.mouse.click(x, y);
  await expect(page.locator('[data-estado-de="consulta"]')).toContainText('Sem informação.');
  await expect(page.locator('[data-ficha-pai]')).toBeEmpty(); // negativo: o nome da camada anterior não fica no topo
  await expect(page.locator('[data-ficha-nome]')).toHaveText('Ficha técnica');
  await expect(page.locator('[data-ficha-situacao]')).toBeEmpty();
  await expect(page.locator('[data-ficha-selo]')).toHaveAttribute('data-tom', 'neutro');
  expect(await noMapa(page, (m) => m.getSource('selecao').serialize().data.features.length), 'o contorno da consulta anterior saiu').toBe(0);
});

test('escolher outra feição da consulta move o contorno de seleção para a feição escolhida', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  await tocar(page, P1);
  const itens = itensDaConsulta(page);
  await expect(itens).toHaveCount(3);
  // A geometria esperada é a da coleção inteira do servidor: `querySourceFeatures` devolve o fragmento do tile (quantizado e cortado).
  const colecao = await page.evaluate(async () => (await fetch(document.querySelector('[data-mapa]').dataset.camadasUrl)).json());
  const geometriaDo = (atributo) => JSON.stringify(colecao.features.find((f) => f.properties.atributo === atributo).geometry);
  const geometriaA = await geometriaDo('Teor de argila');
  const geometriaB = await geometriaDo('Acidez do solo');
  expect(geometriaB, 'as duas feições precisam ter geometria diferente para o teste apontar a errada').not.toBe(geometriaA);
  expect(await noMapa(page, (m) => JSON.stringify(m.getSource('selecao').serialize().data.features[0].geometry))).toBe(geometriaA); // o primeiro item é o padrão
  await itens.nth(1).click();
  await expect(page.locator('[data-campo="origem"]')).toHaveText('Estimativa'); // a ficha é a da escolha
  expect(await noMapa(page, (m) => JSON.stringify(m.getSource('selecao').serialize().data.features[0].geometry)), 'o contorno acompanha a escolha').toBe(geometriaB);
});

test('botões de zoom: 44 px abaixo de 64 rem e 36 px acima (a regra responsiva vence a base na cascata)', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  const largura = page.viewportSize().width;
  const esperado = largura <= 1024 ? 44 : 36; // 64 rem = 1024 px; controle-lg 44 px, controle-md 36 px (spacing.css)
  for (const zoom of ['mais', 'menos', 'enquadrar']) {
    const medida = await page.locator(`[data-zoom="${zoom}"]`).evaluate((el) => el.getBoundingClientRect().width);
    expect(medida, `botão ${zoom} a ${largura} px`).toBeCloseTo(esperado, 0);
  }
});

test('ficha aberta: ao cruzar 48 rem o painel e os controles viram inertes (ou livres), e fechar a ficha libera os dois', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  await tocar(page, P1);
  const estreito = page.viewportSize().width <= 768;
  const painel = page.locator('.ag-camadas');
  const controles = page.locator('.ag-mapa-controles');
  await expect(painel).toHaveJSProperty('inert', estreito);
  await page.setViewportSize(estreito ? { width: 1280, height: 720 } : { width: 320, height: 568 }); // muda o lado do limite com a ficha aberta
  await expect(painel).toHaveJSProperty('inert', !estreito);
  await expect(controles).toHaveJSProperty('inert', !estreito);
  await page.evaluate(() => document.querySelector('[data-fechar-ficha]').click());
  await expect(painel).toHaveJSProperty('inert', false);
  await expect(controles).toHaveJSProperty('inert', false);
});

// Margem que a câmera guarda (`getPadding`). A altura é a do contêiner do mapa. Com a folha aberta em tela estreita: 24 nos lados e 75% de
// baixo; fora disso, a do layout (margemDoEnquadramento em mapa.js): 336 à esquerda no computador, 45% + 24 embaixo na tela estreita.
const margemGuardada = (page) => noMapa(page, (m) => m.getPadding());
async function margemEsperada(page, fichaAberta) {
  const altura = await noMapa(page, (m) => m.getContainer().clientHeight);
  if (page.viewportSize().width <= 768) {
    return fichaAberta ? { top: 24, right: 24, left: 24, bottom: Math.round(altura * 0.75) } : { top: 24, right: 24, left: 24, bottom: Math.round(altura * 0.45) + 24 };
  }
  return { top: 24, right: 24, bottom: 24, left: 336 };
}

test('a margem guardada acompanha a ficha: a folha pede 75% de baixo, e fechá-la pelo botão devolve a zero', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  await tocar(page, P1);
  await expect.poll(() => margemGuardada(page)).toEqual(await margemEsperada(page, true));
  await page.getByRole('button', { name: 'Fechar ficha' }).click();
  await expect.poll(() => margemGuardada(page)).toEqual(await margemEsperada(page, false));
});

test('a margem volta também pela tecla Esc (só fecha em tela estreita) e a ficha aberta no computador mantém a margem do painel', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  await tocar(page, P1);
  const estreito = page.viewportSize().width <= 768;
  await page.keyboard.press('Escape');
  const ficha = page.locator('[data-ficha-flutuante]');
  if (estreito) await expect(ficha).toBeHidden();
  else await expect(ficha).toBeVisible();
  await expect.poll(() => margemGuardada(page)).toEqual(await margemEsperada(page, !estreito));
});

test('ocultar a camada com a ficha aberta fecha a ficha e devolve a margem da tela', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  await tocar(page, P1);
  // Em tela estreita a folha deixa o painel inerte (o foco não o alcança): o clique por código exercita o mesmo caminho de fechamento.
  await page.locator('[data-camada="camada-a"] > button').evaluate((b) => b.click());
  await expect(page.locator('[data-ficha-flutuante]')).toBeHidden();
  await expect.poll(() => margemGuardada(page)).toEqual(await margemEsperada(page, false));
});

test('cruzar 48 rem com a ficha aberta leva a margem do lado novo, sem sobrar a da folha', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  await tocar(page, P1);
  const estreito = page.viewportSize().width <= 768;
  await page.setViewportSize(estreito ? { width: 1280, height: 720 } : { width: 320, height: 568 });
  await expect.poll(() => margemGuardada(page)).toEqual(await margemEsperada(page, true));
});

// Enquadrar com a ficha aberta: a caixa da fazenda (a mesma de `cobre` acima) cai na parte visível. Medido em pixels do contêiner.
test('enquadrar com a ficha aberta deixa a fazenda fora da folha (tela estreita) e fora do painel (computador)', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  await tocar(page, P1);
  await page.locator('[data-zoom="enquadrar"]').evaluate((b) => b.click()); // em tela estreita a folha deixa os controles inertes
  await esperarOcioso(page);
  const tela = await noMapa(page, (m, [oeste, leste]) => {
    const sw = m.project(oeste);
    const ne = m.project(leste);
    return { esquerda: sw.x, direita: ne.x, base: sw.y, topo: ne.y, largura: m.getContainer().clientWidth, altura: m.getContainer().clientHeight };
  }, [[LON0 - 0.034, LAT0 - 0.034], [LON0 + 0.034, LAT0 + 0.014]]);
  if (tela.largura <= 768) {
    expect(tela.base, 'a base da fazenda sobe acima da folha (75% de baixo)').toBeLessThanOrEqual(tela.altura * 0.25 + 2);
    expect(tela.topo, 'o topo da fazenda respeita a margem de 24 px').toBeGreaterThanOrEqual(22);
  } else {
    expect(tela.esquerda, 'a fazenda não entra no painel à esquerda (336 px)').toBeGreaterThanOrEqual(334);
    expect(tela.direita, 'a fazenda respeita a margem de 24 px à direita').toBeLessThanOrEqual(tela.largura - 22);
  }
});

test('nome de camada com HTML aparece como texto, no painel e na ficha, sem executar', async ({ page, baseURL }) => {
  const hostil = '<script>alert(1)</script>';
  await page.route('**/camadas.geojson', async (rota) => {
    const resposta = await rota.fetch();
    const corpo = await resposta.json();
    for (const f of corpo.features) if (f.properties.camada_id === 'camada-a') f.properties.camada = hostil;
    await rota.fulfill({ response: resposta, json: corpo });
  });
  let dialogo = false;
  page.on('dialog', async (d) => { dialogo = true; await d.dismiss(); });
  await abrirComCamadas(page, baseURL);
  await expect(page.locator('[data-camada="camada-a"] .ag-camada-nome b')).toHaveText(hostil);
  await tocar(page, P1);
  await expect(page.locator('[data-campo="camada"]')).toHaveText(hostil);
  await expect(page.locator('[data-conteudo-de] script')).toHaveCount(0);
  expect(dialogo).toBe(false);
});

test('região de camadas: carregando enquanto a rota demora, e depois conteúdo', async ({ page, baseURL }) => {
  await page.route('**/camadas.geojson', async (rota) => { await new Promise((ok) => setTimeout(ok, 1500)); await rota.continue(); });
  await abrirMapa(page, baseURL);
  await expect(page.locator('[data-estado-de="camadas"]')).toContainText('Carregando…');
  await expect(page.locator('[data-mapa]')).toHaveAttribute('data-mapa-pronto', 'sim');
  await expect(page.locator('[data-estado-de="camadas"]')).toBeEmpty();
  await semRolagemHorizontal(page);
  await acessivel(page);
});

for (const [nome, resposta, texto] of [
  ['erro do servidor (500)', { status: 500, body: 'x' }, 'Não foi possível carregar as camadas.'],
  ['sem permissão (404)', { status: 404, body: 'x' }, 'Você não tem permissão para ver esta região.'],
  ['sem permissão (403)', { status: 403, body: 'x' }, 'Você não tem permissão para ver esta região.'],
  ['coleção vazia (sem informação)', { status: 200, contentType: 'application/geo+json', body: '{"type":"FeatureCollection","features":[]}' }, 'Sem informação.'],
  ['forma errada', { status: 200, contentType: 'application/geo+json', body: '{"type":"Outro"}' }, 'Não foi possível carregar as camadas.'],
  ['feição sem camada_id', { status: 200, contentType: 'application/geo+json', body: '{"type":"FeatureCollection","features":[{"type":"Feature","properties":{}}]}' }, 'Não foi possível carregar as camadas.'],
  ['JSON quebrado', { status: 200, contentType: 'application/geo+json', body: '{' }, 'Não foi possível carregar as camadas.'],
]) {
  test(`região de camadas: ${nome}`, async ({ page, baseURL }) => {
    await page.route('**/camadas.geojson', (rota) => rota.fulfill(resposta));
    await abrirMapa(page, baseURL);
    await expect(page.locator('[data-mapa]')).toHaveAttribute('data-mapa-pronto', 'sim');
    for (const regiao of ['camadas', 'consulta', 'ficha']) await expect(page.locator(`[data-estado-de="${regiao}"]`)).toContainText(texto); // falha vale para as três regiões
    await expect(page.locator('[data-camada]')).toHaveCount(0);
    await semRolagemHorizontal(page);
    await acessivel(page);
  });
}

test('região de camadas: falha de rede mostra erro e o mapa segue de pé', async ({ page, baseURL }) => {
  await page.route('**/camadas.geojson', (rota) => rota.abort());
  await abrirMapa(page, baseURL);
  await expect(page.locator('[data-estado-de="camadas"]')).toContainText('Não foi possível carregar as camadas.');
  await expect(page.locator('[data-mapa]')).toHaveAttribute('data-mapa-pronto', 'sim');
  await expect(page.locator('[data-mapa] canvas.maplibregl-canvas')).toBeVisible();
});

test('o flutuante da consulta nasce oculto, e o estado vazio da consulta e da ficha já está no lugar antes de tocar', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  await expect(page.locator('[data-ficha-flutuante]')).toBeHidden(); // spec 012, R22: só aparece depois de um toque no mapa
  await expect(page.locator('[data-estado-de="consulta"]')).toContainText('Escolha um ponto no mapa para consultar.');
  await expect(page.locator('[data-estado-de="ficha"]')).toContainText('A ficha, as fontes e as ressalvas aparecem aqui.');
});

test('sem alcance à fazenda, a rota de camadas dá 404 por URL direta; deslogado vai ao login', async ({ page, browser, baseURL }) => {
  await entrar(page, dados.sem_acesso.cpf);
  const caminho = `/empresa/${dados.empresa_a}/fazenda/${dados.fazendas_a[0]}/camadas.geojson`;
  const resposta = await page.request.get(caminho);
  expect(resposta.status()).toBe(404);
  expect(await resposta.text()).not.toContain('FeatureCollection');
  const anonimo = await (await browser.newContext({ baseURL, viewport: test.info().project.use.viewport })).newPage();
  const login = await anonimo.request.get(caminho, { maxRedirects: 0 });
  expect(login.status()).toBe(302);
  expect(login.headers().location).toContain('/entrar');
});

test('recentralizar: com permissão centraliza na posição e nenhuma requisição leva a posição', async ({ page, baseURL, context }) => {
  const externas = observarRequisicoesExternas(page, baseURL);
  const urls = [];
  page.on('request', (r) => urls.push(r.url() + (r.postData() ?? '')));
  await context.grantPermissions(['geolocation'], { origin: new URL(baseURL).origin });
  await context.setGeolocation({ latitude: -10.71234, longitude: -48.32345 });
  await abrirComCamadas(page, baseURL);
  await page.getByRole('button', { name: 'Centralizar na minha posição' }).click();
  await expect.poll(() => noMapa(page, (m) => m.getCenter().lat.toFixed(4))).toBe('-10.7123');
  expect(await noMapa(page, (m) => m.getCenter().lng.toFixed(4))).toBe('-48.3235');
  expect(urls.filter((u) => /10\.71234|48\.32345/.test(u))).toEqual([]);
  expect(externas).toEqual([]);
});

test('recentralizar: permissão negada mostra a mensagem e o mapa segue intacto', async ({ page, baseURL, context }) => {
  await context.clearPermissions();
  await abrirComCamadas(page, baseURL);
  const antes = await noMapa(page, (m) => m.getCenter().toArray());
  await page.getByRole('button', { name: 'Centralizar na minha posição' }).click();
  await expect(page.locator('[data-mapa-mensagem]')).toContainText('Permissão de localização negada');
  expect(await noMapa(page, (m) => m.getCenter().toArray())).toEqual(antes);
  await expect(page.locator('[data-camada]')).toHaveCount(3);
  await acessivel(page);
});

test('recentralizar: o botão não pede a posição ao abrir a página', async ({ page, baseURL, context }) => {
  await context.grantPermissions(['geolocation'], { origin: new URL(baseURL).origin });
  await page.addInitScript(() => {
    window.__pedidosDePosicao = 0;
    const original = navigator.geolocation.getCurrentPosition.bind(navigator.geolocation);
    navigator.geolocation.getCurrentPosition = (...a) => { window.__pedidosDePosicao += 1; return original(...a); };
  });
  await abrirComCamadas(page, baseURL);
  expect(await page.evaluate(() => window.__pedidosDePosicao)).toBe(0);
});

// ---- Achados da revisão da PR #36 ----------------------------------------------------------------------------------

test('o controle de opacidade segue vivo: duas setas seguidas mudam o valor (de 60 para 62) e o foco fica nele', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  const controle = page.getByRole('slider', { name: 'Opacidade de Camada C, em porcentagem' });
  await controle.focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect(controle).toBeFocused();
  await expect(controle).toHaveValue('62');
  expect(await noMapa(page, (m) => m.getPaintProperty('camada-c-preenchimento', 'fill-opacity'))).toBeCloseTo(0.62, 5);
});

test('subir mantém o foco: o botão ou, na ponta, o outro botão da mesma camada', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  const subir = page.getByRole('button', { name: 'Subir Camada B na ordem de desenho' });
  await subir.focus();
  await page.keyboard.press('Enter'); // B vira a primeira: o Subir dela fica desabilitado
  await expect(page.getByRole('button', { name: 'Descer Camada B na ordem de desenho' })).toBeFocused();
  await page.keyboard.press('Enter'); // desce de novo
  await expect(page.locator('[data-legenda] .ag-legenda-item')).toHaveText(['Camada A', 'Camada B', 'Camada C']);
  await expect(page.getByRole('button', { name: 'Descer Camada B na ordem de desenho' })).toBeFocused();
});

test('desligar ou reordenar limpa a consulta e a ficha que já não valem', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  await tocar(page, P1);
  await expect(itensDaConsulta(page)).toHaveCount(3);
  await fecharSeAberta(page);
  await page.getByRole('button', { name: 'Ocultar Camada C' }).click();
  await expect(itensDaConsulta(page)).toHaveCount(0);
  await expect(page.locator('[data-estado-de="consulta"]')).toContainText('Escolha um ponto no mapa para consultar.');
  await expect(page.locator('[data-campo="camada"]')).toHaveCount(0);
  await tocarDepoisDeFechar(page, P1);
  await expect(itensDaConsulta(page)).toHaveCount(2);
  await fecharSeAberta(page);
  await page.getByRole('button', { name: 'Subir Camada B na ordem de desenho' }).click();
  await expect(itensDaConsulta(page)).toHaveCount(0);
  await tocarDepoisDeFechar(page, P1);
  await page.getByRole('slider', { name: 'Opacidade de Camada A, em porcentagem' }).fill('10'); // mudar a opacidade não invalida a consulta
  await expect(itensDaConsulta(page)).toHaveCount(2);
});

test('sessão expirada na rota de camadas leva ao login, não a um erro genérico', async ({ page, baseURL }) => {
  await page.route('**/camadas.geojson', (rota) => rota.fulfill({ status: 302, headers: { location: '/entrar?proximo=%2F' } }));
  await abrirMapa(page, baseURL);
  await page.waitForURL(/\/entrar\?.*expirou=1/);
  await expect(page.getByText('Sua sessão expirou.')).toBeVisible();
});

test('rota que nunca responde vira erro no prazo, nas três regiões', async ({ page, baseURL }) => {
  await page.route('**/camadas.geojson', () => {}); // nunca responde nem falha
  await page.route(url(dados.empresa_a, dados.fazendas_a[0]), async (rota) => {
    const resposta = await rota.fetch();
    await rota.fulfill({ response: resposta, body: (await resposta.text()).replace('data-camadas-tempo-limite="15000"', 'data-camadas-tempo-limite="800"') });
  });
  await abrirMapa(page, baseURL);
  for (const regiao of ['camadas', 'consulta', 'ficha']) {
    await expect(page.locator(`[data-estado-de="${regiao}"]`)).toContainText('Não foi possível carregar as camadas.');
  }
  await expect(page.locator('[data-mapa]')).toHaveAttribute('data-mapa-pronto', 'sim');
});

test('recentralizar antes de as camadas chegarem não é desfeito pelo enquadramento inicial', async ({ page, baseURL, context }) => {
  await page.route('**/camadas.geojson', async (rota) => { await new Promise((ok) => setTimeout(ok, 1500)); await rota.continue(); });
  // Motor lento: o botão existe no HTML antes de o script ligar o clique. Nasce desabilitado, então o toque espera (falha do CI da PR #36).
  await page.route('**/maplibre-gl.mjs', async (rota) => { await new Promise((ok) => setTimeout(ok, 2000)); await rota.continue(); });
  await context.grantPermissions(['geolocation'], { origin: new URL(baseURL).origin });
  await context.setGeolocation({ latitude: 0.41234, longitude: 0.42345 });
  await abrirMapa(page, baseURL);
  const botaoPosicao = page.getByRole('button', { name: 'Centralizar na minha posição' });
  await expect(botaoPosicao).toBeDisabled();
  await botaoPosicao.click(); // espera habilitar
  await expect.poll(() => noMapa(page, (m) => m.getCenter().lat.toFixed(4))).toBe('0.4123');
  await expect(page.locator('[data-camada]')).toHaveCount(3); // as camadas chegaram depois
  await esperarOcioso(page);
  expect(await noMapa(page, (m) => m.getCenter().lat.toFixed(4))).toBe('0.4123');
});

// Spec 012, R22 e R12: os controles do padrão (olho, opacidade, zoom, enquadrar, ficha e fechar) agem sem violação de CSP e sem
// estilo inline nos elementos da página. O MapLibre põe `style` no próprio canvas, então a checagem fica fora dele.
test('os controles do padrão agem sem violação de CSP e sem estilo inline nos painéis', async ({ page, baseURL }) => {
  const { violacoes } = await abrirComCamadas(page, baseURL);
  await page.getByRole('button', { name: 'Ocultar Camada B' }).click();
  await expect(page.getByRole('button', { name: 'Mostrar Camada B' })).toBeVisible();
  await page.getByRole('button', { name: 'Mostrar Camada B' }).click();
  await page.getByRole('button', { name: 'Aproximar' }).click();
  await page.getByRole('button', { name: 'Afastar' }).click();
  await page.getByRole('button', { name: 'Enquadrar a fazenda' }).click();
  await tocar(page, P1);
  await expect(page.locator('[data-ficha-flutuante]')).toBeVisible();
  await page.getByRole('button', { name: 'Fechar ficha' }).click();
  await expect(page.locator('[data-ficha-flutuante]')).toBeHidden();
  await expect(page.locator('.ag-camadas [style], .ag-ficha-flutuante [style], .ag-mapa-controles [style], .ag-camada [style]')).toHaveCount(0);
  expect(violacoes, 'violação de CSP no console').toEqual([]);
});

test('o painel recolhe e reabre pelo botão "Camadas", sem perder as camadas', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  await page.getByRole('button', { name: 'Recolher camadas' }).click();
  await expect(page.locator('.ag-camadas')).toBeHidden();
  await page.getByRole('button', { name: 'Camadas', exact: true }).click();
  await expect(page.locator('.ag-camadas')).toBeVisible();
  await expect(page.locator('[data-camada]')).toHaveCount(3);
});


// Canto superior direito do mapa: fora das feições sintéticas e fora do painel de camadas (spec 012, R22), como no teste de "sem informação".
// A página rola para o mapa ficar 120 px abaixo do topo: sem isso o topo sticky (56 px) cobre o canto em 320 px.
const cantoVazio = async (page) => {
  await page.evaluate(() => { const topo = document.querySelector('[data-mapa]').getBoundingClientRect().top; window.scrollBy(0, topo - 120); });
  const caixa = await page.locator('[data-mapa]').boundingBox();
  return [caixa.x + caixa.width - 4, caixa.y + 4];
};

// Painel por grupo, traços e seleção (spec 012, R22, telas §4 itens 124, 136): o grupo vem do dado da camada, o talhão e o pivô usam
// os tokens da paleta e a feição tocada ganha contorno branco. Os dados sintéticos: A é Divisão (talhão), B é Infraestrutura, C é Ambiental.
test('o painel põe um cabeçalho de grupo antes de cada sequência, pelo grupo que o dado traz', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  await expect(page.locator('[data-conteudo-de="camadas"] > .ag-camadas-grupo')).toHaveText(['Divisão', 'Infraestrutura', 'Ambiental']);
  // Negativo: subir a Infraestrutura acima da Divisão parte o grupo; o cabeçalho volta antes de cada sequência, não some.
  await page.locator('[data-camada="camada-b"]').getByRole('button', { name: 'Subir Camada B' }).click();
  await expect(page.locator('[data-conteudo-de="camadas"] > .ag-camadas-grupo')).toHaveText(['Infraestrutura', 'Divisão', 'Ambiental']);
});

test('talhão desenha com 45% no preenchimento e contorno verde de 1,5 px; pivô usa a paleta; fora de grupo, a cor da camada', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  const traco = await noMapa(page, (m) => ({
    talhaoCor: m.getPaintProperty('camada-a-preenchimento', 'fill-color'),
    talhaoOpacidade: m.getPaintProperty('camada-a-preenchimento', 'fill-opacity'),
    talhaoContorno: m.getPaintProperty('camada-a-contorno', 'line-color'),
    talhaoLargura: m.getPaintProperty('camada-a-contorno', 'line-width'),
    pivoCor: m.getPaintProperty('camada-b-preenchimento', 'fill-color'),
    pivoContorno: m.getPaintProperty('camada-b-contorno', 'line-color'),
    ambientalCor: m.getPaintProperty('camada-c-preenchimento', 'fill-color'),
  }));
  expect(traco.talhaoCor).toBe('#2E7D6B');
  expect(traco.talhaoOpacidade, 'talhão: 60% da camada vezes 45%, sem a opacidade cheia').toBeCloseTo(0.27, 5);
  expect(traco.talhaoContorno).toBe('#D9EDDD');
  expect(traco.talhaoLargura).toBe(1.5);
  expect(traco.pivoCor).toBe('#4F6BC4');
  expect(traco.pivoContorno).toBe('#C4D8F6');
  expect(traco.ambientalCor, 'grupo sem traço próprio segue a cor da camada').toBe('#C26A1E');
});

test('a feição tocada ganha contorno branco de 3,5 px; tocar fora ou desligar tira o contorno', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  const contornos = () => noMapa(page, (m) => m.getSource('selecao').serialize().data.features.length);
  expect(await contornos()).toBe(0);
  await tocar(page, P1);
  expect(await contornos()).toBe(1);
  expect(await noMapa(page, (m) => [m.getPaintProperty('selecao-contorno', 'line-color'), m.getPaintProperty('selecao-contorno', 'line-width')])).toEqual(['#FFFFFF', 3.5]);
  await fecharSeAberta(page); // a folha cobre o canto de fora em tela estreita
  const [x, y] = await cantoVazio(page); // negativo: fora de qualquer feição não há seleção
  await page.mouse.click(x, y);
  expect(await contornos()).toBe(0);
  await tocar(page, P1);
  await fecharSeAberta(page);
  await page.getByRole('button', { name: 'Ocultar Camada C' }).click(); // desligar limpa a consulta e a seleção que já não vale
  expect(await contornos()).toBe(0);
});

test('o ponteiro vira mão sobre uma feição e volta ao normal fora dela', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  const ponteiro = () => page.evaluate(() => document.querySelector('[data-mapa] canvas').style.cursor);
  const caixa = await page.locator('[data-mapa] canvas.maplibregl-canvas').boundingBox();
  const pixel = await noMapa(page, (m, ponto) => m.project(ponto), P1);
  await page.mouse.move(caixa.x + pixel.x, caixa.y + pixel.y);
  await expect.poll(ponteiro).toBe('pointer');
  const [x, y] = await cantoVazio(page); // negativo: fora de feição, o cursor volta ao padrão
  await page.mouse.move(x, y);
  await expect.poll(ponteiro).toBe('');
});

test('o selo da ficha leva o tom da situação do dado (vigente sucesso, substituída neutro) e traz o ponto do componente Selo', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  await tocar(page, P1); // primeiro item: Camada A, vigente
  const selo = page.locator('[data-ficha-selo]');
  await expect(selo).toHaveAttribute('data-tom', 'sucesso');
  await expect(selo.locator('.ag-selo-ponto')).toHaveCount(1);
  await expect(page.locator('[data-ficha-situacao]')).toHaveText('Vigente');
  await tocarDepoisDeFechar(page, P2); // substituída: o tom neutro, sem tom inventado
  await expect(selo).toHaveAttribute('data-tom', 'neutro');
  await expect(page.locator('[data-ficha-situacao]')).toHaveText('Substituída');
});

// ---- Fase 6, correção (telas §4, linha 140; decisão do mantenedor de 2026-11-29) --------------------------------------------
// Abaixo de 48 rem a ficha é folha: cobre o painel e a faixa de controles, começa a 25% da altura do mapa e termina 48 px acima da
// base (a atribuição fica à vista). Acima de 48 rem nada disso muda. O teste mede a caixa e quem está no topo do centro (o que a
// pessoa toca), não o estilo.
const estreitoDoPage = (page) => (page.viewportSize()?.width ?? 1280) <= 768;
const caixaDe = (page, seletor) => page.locator(seletor).boundingBox();
// Verdadeiro quando o próprio elemento (ou um filho) é o que está no topo do centro dele.
const noTopo = (page, seletor) => page.locator(seletor).evaluate((e) => {
  const r = e.getBoundingClientRect();
  return e.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
});

// A área visível do painel é a própria caixa dele (o que sai dela não se vê): a conta é contra o painel, não contra a lista.
test('a legenda rola com a lista: no fim da rolagem da lista, o último item da legenda está à vista no painel', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  const painel = await caixaDe(page, '.ag-camadas');
  await page.locator('.ag-camadas-lista').evaluate((e) => { e.scrollTop = e.scrollHeight; });
  const ultimo = await caixaDe(page, '[data-legenda] .ag-legenda-item >> nth=-1');
  expect(ultimo.y).toBeGreaterThanOrEqual(painel.y);
  expect(ultimo.y + ultimo.height).toBeLessThanOrEqual(painel.y + painel.height);
});

test('sem ficha, a primeira camada aparece inteira no painel, nos dois tamanhos', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  const painel = await caixaDe(page, '.ag-camadas');
  const primeira = await caixaDe(page, '.ag-camadas-lista .ag-camada >> nth=0');
  expect(primeira.y).toBeGreaterThanOrEqual(painel.y);
  expect(primeira.y + primeira.height).toBeLessThanOrEqual(painel.y + painel.height);
});

test('abaixo de 48 rem a ficha é folha de 25% da altura do mapa até 48 px da base, cobre painel e controles e rola por dentro', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  await tocar(page, P1);
  await esperarOcioso(page);
  const quadro = await caixaDe(page, '.ag-mapa-quadro');
  const ficha = await caixaDe(page, '[data-ficha-flutuante]');
  if (estreitoDoPage(page)) {
    expect(ficha.y).toBeGreaterThanOrEqual(quadro.y + 0.2 * quadro.height);
    expect(ficha.y).toBeLessThanOrEqual(quadro.y + 0.3 * quadro.height);
    expect(Math.abs(ficha.y - (quadro.y + 0.25 * quadro.height))).toBeLessThanOrEqual(1);
    expect(Math.abs(ficha.y + ficha.height - (quadro.y + quadro.height))).toBeLessThanOrEqual(1); // até a base: cobre o painel inteiro
    expect(await page.locator('[data-ficha-flutuante]').evaluate((e) => getComputedStyle(e).overflowY)).toBe('auto');
    expect(await noTopo(page, '[data-ficha-flutuante]')).toBe(true);
    expect(await noTopo(page, '.ag-camadas')).toBe(false); // negativo: sem a folha, o painel seria o topo
    expect(await noTopo(page, '.ag-mapa-zoom')).toBe(false);
    expect(await page.locator('.ag-camadas').evaluate((e) => e.inert)).toBe(true); // foco não cai em controle encoberto
  } else {
    // Acima de 48 rem a ficha segue como estava: à direita, sem cobrir o painel nem os controles.
    expect(await noTopo(page, '.ag-camadas')).toBe(true);
    expect(await page.locator('.ag-camadas').evaluate((e) => e.inert)).toBe(false);
  }
  await semRolagemHorizontal(page);
  await acessivel(page);
});

test('abaixo de 48 rem o toque centraliza a área escolhida no topo à vista; acima, o mapa não se move', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  // O ponto começa abaixo do centro do mapa, onde a folha o cobriria e onde não há botão de zoom (os botões de 44 px abaixo de 64 rem
  // ocupam a faixa do centro: um toque ali cairia no controle, não no mapa). Sem o enquadramento do toque ele ficaria ali (o enquadramento
  // inicial já o põe perto do topo, então sem este passo o teste não distinguiria as duas coisas).
  await noMapa(page, (m, ponto) => {
    m.jumpTo({ center: ponto });
    const c = m.getContainer();
    const p = m.getPadding(); // a câmera guarda a margem do layout: o centro da área visível não é o do contêiner
    const centroVisivel = (p.top + (c.clientHeight - p.bottom)) / 2;
    // P1 fica em 33% da altura: abaixo do centro visível e fora da faixa dos botões de zoom (no centro do contêiner).
    m.jumpTo({ center: m.unproject([c.clientWidth / 2, 2 * centroVisivel - c.clientHeight * 0.33]) });
  }, P1);
  const centroAntes = await noMapa(page, (m) => m.getCenter());
  await tocar(page, P1);
  await esperarOcioso(page);
  const canvas = await caixaDe(page, '[data-mapa]');
  const y = await noMapa(page, (m, ponto) => m.project(ponto).y, P1);
  if (estreitoDoPage(page)) {
    expect(y).toBeGreaterThan(0);
    expect(y).toBeLessThan(0.25 * canvas.height); // o ponto cai na faixa do topo, acima da folha
  } else {
    expect(await noMapa(page, (m) => m.getCenter())).toEqual(centroAntes);
  }
});

test('Esc e o botão fechar devolvem painel e controles abaixo de 48 rem; acima, Esc não fecha a ficha', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  const ficha = page.locator('[data-ficha-flutuante]');
  await tocar(page, P1);
  await expect(ficha).toBeVisible();
  await page.keyboard.press('Escape');
  if (estreitoDoPage(page)) {
    await expect(ficha).toBeHidden();
    expect(await page.locator('.ag-camadas').evaluate((e) => e.inert)).toBe(false);
    expect(await noTopo(page, '.ag-mapa-zoom')).toBe(true);
    await tocar(page, P1);
    await page.getByRole('button', { name: 'Fechar ficha' }).click();
    await expect(ficha).toBeHidden();
    expect(await page.locator('.ag-camadas').evaluate((e) => e.inert)).toBe(false);
    expect(await noTopo(page, '.ag-mapa-zoom')).toBe(true);
  } else {
    await expect(ficha).toBeVisible(); // negativo: acima de 48 rem, Esc não fecha
    expect(await page.locator('.ag-camadas').evaluate((e) => e.inert)).toBe(false);
  }
});

test('a atribuição do mapa nunca fica coberta, com e sem ficha, nos dois tamanhos', async ({ page, baseURL }) => {
  await abrirComCamadas(page, baseURL);
  // A atribuição fica na base do mapa, fora da janela: rola até ela antes de medir o que está no topo do centro.
  await page.locator('.maplibregl-ctrl-attrib').scrollIntoViewIfNeeded();
  expect(await noTopo(page, '.maplibregl-ctrl-attrib')).toBe(true);
  await tocar(page, P1);
  await esperarOcioso(page);
  await page.locator('.maplibregl-ctrl-attrib').scrollIntoViewIfNeeded();
  expect(await noTopo(page, '.maplibregl-ctrl-attrib')).toBe(true);
  if (estreitoDoPage(page)) {
    // Em tela estreita a atribuição sai da base (ali ficam painel e folha) e fica no topo, acima da folha: nunca sob ela.
    const ficha = await caixaDe(page, '[data-ficha-flutuante]');
    const atribuicao = await caixaDe(page, '.maplibregl-ctrl-attrib');
    expect(atribuicao.y + atribuicao.height).toBeLessThanOrEqual(ficha.y);
  }
});
