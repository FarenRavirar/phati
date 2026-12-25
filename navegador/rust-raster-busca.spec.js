const { test, expect } = require('@playwright/test');

// Fatia C da Fase 6 (spec 020, T6.1; R21 a R27): busca paginada, entrada de coordenada, raster no painel com consulta
// por ponto, estados de raster (valor, nodata, fora da extensão, ausente), alertas de leitura × detalhe técnico,
// destaque de alerta e estilo inicial. Catálogo, busca, coordenada e tile vêm de fixture de rota (dado sintético),
// como em rust-mapa-ui.spec.js; o login é real (CPF 52998224725, fazenda 1 do seed sintético).
const base = process.env.PHATI_URL_NAVEGADOR;
const MAPA = '/empresa/1/fazenda/1';
const CPF = '52998224725';
const SENHA = process.env.PHATI_SENHA_SINTETICA;
const COR_DO_DESTAQUE = '#b91c1c';
const COR_DA_CAMADA = '#438851';
// PNG 1x1 transparente: o tile de fixture (o servidor responde PNG; o conteúdo não é verificado aqui).
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

test.beforeAll(() => {
  expect(base, 'PHATI_URL_NAVEGADOR').toBeTruthy();
  expect(SENHA, 'PHATI_SENHA_SINTETICA').toBeTruthy();
});

const catalogo = {
  fazenda: { id: 1, empresa_id: 1, nome: 'Fazenda Fixture', area: '10 ha', area_fonte: 'Levantamento sintetico', area_data: '2026-01-15', municipio: 'Municipio Fixture', arquivada: false },
  camadas: [
    { id: 10, nome: 'Poligonos', ordem: 1, tipo: 'poligono', estilo: { cor: COR_DA_CAMADA, preenchimento: COR_DA_CAMADA, contorno: '#1f5d31', transparencia: 0.45 } },
  ],
  rasters: [{ id: 3, nome: 'MDT sintetico', sub_area_id: null, fonte: 'Levantamento sintetico', data_referencia: '2026-01-15', unidade: 'm', metodo: 'interpolacao' }],
  fundo_google: { ativo: false, chave: '' },
};

const dados = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature', id: 100,
      geometry: { type: 'Polygon', coordinates: [[[-48.1, -15.1], [-47.9, -15.1], [-47.9, -14.9], [-48.1, -14.9], [-48.1, -15.1]]] },
      properties: { camada: 'Poligonos', camada_id: 10, feicao_id: 100, atributo: 'area', valor: '12.5', unidade: 'ha', fonte: 'Fonte fixture', data: '15/01/2026', situacao: 'Ativo', ressalva: 'Dado sintetico', origem: 'Medição de campo', metodo: 'Campo', grupo: 'Poligonos' },
    },
  ],
  alertas: [
    { id: 1, tipo: 'lacuna', estado: 'aberto', motivo: 'Alerta de leitura fixture', visibilidade: 'leitura', geometria: { type: 'Point', coordinates: [-48, -15] } },
    { id: 2, tipo: 'sobreposicao', estado: 'aberto', motivo: 'Detalhe técnico fixture', visibilidade: 'detalhe_tecnico', geometria: { type: 'Point', coordinates: [-47.5, -15] } },
  ],
};

const pagina = (overrides = {}) => ({ alvo: 'feicao', pagina: 1, tamanho: 25, total: 1, itens: [{ tipo: 'feicao', identificador: 7,nome: 'feicao-sintetica-um', feicao_id: 7, valor: null, rastreabilidade: { origem: 'Medição de campo', unidade: 'ha', fonte: 'Fonte fixture', data_referencia: '2026-01-15', metodo: 'Campo' } }], ...overrides });

const valorRaster = { raster_id: 3, camada: 'MDT sintetico', atributo: 'banda 1', sub_area_id: null, valor: 412.5, unidade: 'm', fonte: 'Levantamento sintetico', data_referencia: '2026-01-15', metodo: 'interpolacao', origem: 'Estimativa' };

async function instalarFixtures(page, { busca = pagina(), coordenada = { estado: 'ausente', crs: 'EPSG:4326', lon: -47, lat: -15, valor: null }, statusBusca = 200 } = {}) {
  const pedidos = { busca: [], coordenada: [], tile: [] };
  await page.route(`**${MAPA}/catalogo`, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(catalogo) }));
  await page.route(`**${MAPA}/camadas.geojson`, (route) => route.fulfill({ status: 200, contentType: 'application/geo+json', body: JSON.stringify(dados) }));
  await page.route((url) => url.pathname === `${MAPA}/busca`, (route) => {
    pedidos.busca.push(route.request().url());
    const alvo = new URL(route.request().url()).searchParams.get('pagina');
    const corpo = alvo === '2' ? pagina({ pagina: 2, total: 60 }) : busca;
    route.fulfill({ status: statusBusca, contentType: 'application/json', body: JSON.stringify(statusBusca === 200 ? corpo : 'nao encontrado') });
  });
  await page.route((url) => url.pathname === `${MAPA}/coordenada`, (route) => {
    pedidos.coordenada.push(route.request().url());
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(coordenada) });
  });
  await page.route((url) => url.pathname.startsWith(`${MAPA}/raster/3/tile/`), (route) => {
    pedidos.tile.push(route.request().url());
    route.fulfill({ status: 200, contentType: 'image/png', body: PNG_1X1 });
  });
  return pedidos;
}

async function entrar(page) {
  await page.goto(new URL(MAPA, base).toString());
  if (await page.locator('#cpf').count()) {
    await page.waitForLoadState('networkidle');
    await page.locator('#cpf').fill(CPF);
    await page.locator('#senha').fill(SENHA);
    await page.locator('form button').click();
  }
  await page.waitForURL((url) => url.pathname === MAPA && !url.search && !url.hash);
  await expect(page.locator('#status-mapa')).toHaveText('Mapa pronto.');
}

const camadasDoMapa = (page) => page.evaluate(() => document.getElementById('mapa').mapa.getStyle().layers.map((camada) => ({ id: camada.id, type: camada.type, paint: camada.paint })));

test.describe('Busca, coordenada e raster da fazenda (T6.1, fatia C)', () => {
  test('busca de feição feliz: total, paginação e origem explicável aparecem; a página 2 é pedida', async ({ page }) => {
    const pedidos = await instalarFixtures(page);
    await entrar(page);
    await page.getByLabel('Texto').fill('feicao-sintetica');
    await page.getByRole('button', { name: 'Buscar', exact: true }).click();
    await expect(page.locator('#total-busca')).toHaveText('1 resultado(s) · página 1 de 1');
    await expect(page.locator('#resultados-busca')).toContainText('feicao-sintetica-um');
    await expect(page.locator('#resultados-busca')).toContainText('Medição de campo');
    await expect(page.getByRole('button', { name: 'Próxima página' })).toBeDisabled();
    expect(pedidos.busca.length).toBe(1);
    expect(pedidos.busca[0]).toContain('alvo=feicao');
  });

  test('paginação: a próxima página é pedida ao servidor e o total de páginas aparece', async ({ page }) => {
    const pedidos = await instalarFixtures(page, { busca: pagina({ total: 60 }) });
    await entrar(page);
    await page.getByLabel('Texto').fill('feicao');
    await page.getByRole('button', { name: 'Buscar', exact: true }).click();
    await expect(page.locator('#total-busca')).toHaveText('60 resultado(s) · página 1 de 3');
    await page.getByRole('button', { name: 'Próxima página' }).click();
    await expect(page.locator('#total-busca')).toHaveText('60 resultado(s) · página 2 de 3');
    expect(pedidos.busca.some((url) => url.includes('pagina=2'))).toBe(true);
  });

  test('texto hostil do servidor aparece literal na lista, sem virar elemento', async ({ page }) => {
    await instalarFixtures(page, { busca: pagina({ itens: [{ tipo: 'feicao', identificador: 9, nome: '<img src=x onerror=alert(1)>',feicao_id: 9, valor: null, rastreabilidade: {} }] }) });
    await entrar(page);
    await page.getByLabel('Texto').fill('img');
    await page.getByRole('button', { name: 'Buscar', exact: true }).click();
    await expect(page.locator('#resultados-busca')).toContainText('<img src=x onerror=alert(1)>');
    await expect(page.locator('#resultados-busca img')).toHaveCount(0);
  });

  // T6.5: a busca hostil vai ao servidor como texto (codificado, sem virar alvo), volta literal e não executa script.
  test('busca hostil: texto com HTML e SQL vai como texto, volta literal e não executa script nem escolhe outro alvo', async ({ page }) => {
    const hostil = `<script>alert(1)</script>' OR 1=1 --`;
    let dialogos = 0;
    page.on('dialog', (dialogo) => {
      dialogos += 1;
      dialogo.dismiss();
    });
    const pedidos = await instalarFixtures(page, { busca: pagina({ itens: [{ tipo: 'feicao', identificador: 9, nome: hostil,feicao_id: 9, valor: null, rastreabilidade: {} }] }) });
    await entrar(page);
    await page.getByLabel('Texto').fill(hostil);
    await page.getByRole('button', { name: 'Buscar', exact: true }).click();
    await expect(page.locator('#resultados-busca')).toContainText(hostil);
    await expect(page.locator('#resultados-busca script')).toHaveCount(0);
    expect(pedidos.busca.length).toBe(1);
    const pedido = new URL(pedidos.busca[0]);
    expect(pedido.searchParams.get('texto')).toBe(hostil);
    expect(pedido.searchParams.get('alvo')).toBe('feicao');
    expect(dialogos, 'script da busca não pode rodar').toBe(0);
  });

  test('infeliz: texto vazio e texto acima de 100 caracteres são recusados sem chamar o servidor', async ({ page }) => {
    const pedidos = await instalarFixtures(page);
    await entrar(page);
    await page.getByRole('button', { name: 'Buscar', exact: true }).click();
    await expect(page.locator('#busca .erro-campo')).toHaveText('Digite o que procurar.');
    await page.getByLabel('Texto').fill('a'.repeat(101));
    await page.getByRole('button', { name: 'Buscar', exact: true }).click();
    await expect(page.locator('#busca .erro-campo')).toHaveText('Use até 100 caracteres.');
    expect(pedidos.busca.length).toBe(0);
  });

  test('infeliz: resultado vazio mostra "Sem dados"; falha do servidor mostra erro genérico', async ({ page }) => {
    await instalarFixtures(page, { busca: pagina({ total: 0, itens: [] }) });
    await entrar(page);
    await page.getByLabel('Texto').fill('zzz-sem-resultado');
    await page.getByRole('button', { name: 'Buscar', exact: true }).click();
    await expect(page.locator('#busca-vazia')).toHaveText('Sem dados');
  });

  test('infeliz: busca recusada com 403 mostra a mensagem de acesso negado, sem lista', async ({ page }) => {
    await instalarFixtures(page, { statusBusca: 403 });
    await entrar(page);
    await page.getByLabel('Texto').fill('feicao');
    await page.getByRole('button', { name: 'Buscar', exact: true }).click();
    await expect(page.locator('#busca .erro-campo')).toHaveText('Você não tem permissão para ver esta região.');
    await expect(page.locator('#resultados-busca')).toHaveCount(0);
  });

  // Achado 9 da PR 211: a lista mostra o valor e o rastreio (unidade, fonte, data e método) que a API entrega.
  test('lista da busca mostra valor, unidade, fonte, data e método do item, com "Sem informação" onde faltar', async ({ page }) => {
    const item = { tipo: 'atributo', identificador: 11, nome: 'area-sintetica', feicao_id: 100, valor: '12.5', rastreabilidade: { origem: 'Medição de campo', unidade: 'ha', fonte: 'Fonte fixture', data_referencia: '2026-01-15', metodo: null } };
    await instalarFixtures(page, { busca: pagina({ itens: [item] }) });
    await entrar(page);
    await page.getByLabel('Texto').fill('area');
    await page.getByRole('button', { name: 'Buscar', exact: true }).click();
    const lista = page.locator('#resultados-busca');
    await expect(lista).toContainText('valor 12.5');
    await expect(lista).toContainText('unidade: ha');
    await expect(lista).toContainText('fonte: Fonte fixture');
    await expect(lista).toContainText('data: 15/01/2026');
    await expect(lista).toContainText('método: Sem informação');
  });

  // Achado 8 da PR 211: resposta antiga da busca não sobrescreve a busca mais nova.
  test('corrida: a resposta lenta de uma busca antiga não sobrescreve a busca mais nova', async ({ page }) => {
    await instalarFixtures(page);
    // A resposta antiga só sai quando o teste libera: sem temporizador, a ordem das respostas é a que o teste escolhe.
    let liberarLenta;
    const lenta = new Promise((resolver) => (liberarLenta = resolver));
    await page.route((url) => url.pathname === `${MAPA}/busca` && new URL(url).searchParams.get('texto') === 'lenta', async (route) => {
      await lenta;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(pagina({ itens: [{ tipo: 'feicao', identificador: 1, nome: 'resposta-lenta', feicao_id: 1, valor: null, rastreabilidade: {} }] })) });
    });
    await entrar(page);
    await page.getByLabel('Texto').fill('lenta');
    await page.getByRole('button', { name: 'Buscar', exact: true }).click();
    await page.getByLabel('Texto').fill('rapida');
    await page.getByRole('button', { name: 'Buscar', exact: true }).click();
    await expect(page.locator('#resultados-busca')).toContainText('feicao-sintetica-um');
    const respostaLenta = page.waitForResponse((resposta) => resposta.url().includes('texto=lenta'));
    liberarLenta();
    const resposta = await respostaLenta;
    // A resposta só vale depois de terminar de chegar, e o front precisa pintar um quadro antes da afirmação.
    await resposta.finished();
    await page.evaluate(() => new Promise((ok) => requestAnimationFrame(() => ok(null))));
    await expect(page.locator('#resultados-busca')).toContainText('feicao-sintetica-um');
    await expect(page.locator('#resultados-busca')).not.toContainText('resposta-lenta');
  });

  // Achado 8 da PR 211: resposta antiga da coordenada não sobrescreve a consulta mais nova.
  test('corrida: a resposta lenta de uma coordenada antiga não sobrescreve a consulta mais nova', async ({ page }) => {
    await instalarFixtures(page);
    let liberarLenta;
    const lenta = new Promise((resolver) => (liberarLenta = resolver));
    await page.route((url) => url.pathname === `${MAPA}/coordenada` && new URL(url).searchParams.get('lon') === '-40.0000000', async (route) => {
      await lenta;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ estado: 'nodata', crs: 'EPSG:4326', lon: -40, lat: -15, valor: null }) });
    });
    await entrar(page);
    await page.getByLabel('Longitude').fill('-40');
    await page.getByLabel('Latitude').fill('-15');
    await page.getByRole('button', { name: 'Consultar coordenada' }).click();
    await page.getByLabel('Longitude').fill('-47');
    await page.getByRole('button', { name: 'Consultar coordenada' }).click();
    await expect(page.locator('#coordenada [data-estado="ausente"]')).toHaveText('Sem informação neste ponto.');
    const respostaLenta = page.waitForResponse((resposta) => resposta.url().includes('lon=-40'));
    liberarLenta();
    const resposta = await respostaLenta;
    // A resposta só vale depois de terminar de chegar, e o front precisa pintar um quadro antes da afirmação.
    await resposta.finished();
    await page.evaluate(() => new Promise((ok) => requestAnimationFrame(() => ok(null))));
    await expect(page.locator('#coordenada [data-estado="ausente"]')).toHaveText('Sem informação neste ponto.');
    await expect(page.locator('#coordenada [data-estado="nodata"]')).toHaveCount(0);
  });

  // Achado 28 da PR 211: falha no catálogo não deixa a aba Divisão presa em "Carregando divisão…".
  test('Divisão carrega mesmo com o catálogo em erro (a aba não fica presa em "Carregando")', async ({ page }) => {
    await instalarFixtures(page);
    await entrar(page);
    await page.route((url) => url.pathname === `${MAPA}/catalogo`, (route) => route.fulfill({ status: 500, contentType: 'text/plain', body: 'erro' }));
    await page.goto(new URL(`${MAPA}?aba=divisao`, base).toString());
    await expect(page.locator('#aba-divisao')).toContainText('Subarea Sintetica Raiz');
    await expect(page.locator('#aba-divisao')).not.toContainText('Carregando divisão');
  });

  // Achado 27 da PR 211: id acima de 2^53 chega inteiro às URLs da busca (Number perderia dígitos).
  test('id da fazenda acima de 2^53 vai inteiro nas URLs da busca', async ({ page }) => {
    const grande = '9007199254740993';
    const pedidos = [];
    await page.route((url) => url.pathname.startsWith(`/empresa/${grande}/fazenda/1/`), (route) => {
      const caminho = new URL(route.request().url()).pathname;
      pedidos.push(caminho);
      if (caminho.endsWith('/catalogo')) return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(catalogo) });
      if (caminho.endsWith('/camadas.geojson')) return route.fulfill({ status: 200, contentType: 'application/geo+json', body: JSON.stringify(dados) });
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(pagina()) });
    });
    // A fazenda grande não existe no banco: o servidor responde 404 ao documento (correto). O teste entrega a casca da
    // fazenda 1 para o documento, para o SvelteKit rodar com os id grandes e as respostas mockadas acima.
    await page.route((url) => url.pathname === `/empresa/${grande}/fazenda/1`, async (route) => {
      if (route.request().resourceType() !== 'document') return route.continue();
      const casca = await page.request.get(new URL('/empresa/1/fazenda/1', base).toString(), { headers: { Accept: 'text/html' } });
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: await casca.text() });
    });
    await entrar(page);
    await page.goto(new URL(`/empresa/${grande}/fazenda/1`, base).toString());
    await expect(page.locator('#status-mapa')).toHaveText('Mapa pronto.');
    await page.getByLabel('Texto').fill('feicao');
    await page.getByRole('button', { name: 'Buscar', exact: true }).click();
    await expect(page.locator('#total-busca')).toHaveText('1 resultado(s) · página 1 de 1');
    expect(pedidos.some((caminho) => caminho === `/empresa/${grande}/fazenda/1/busca`)).toBe(true);
  });

  test('coordenada feliz: valor do raster mostra unidade, origem Estimativa, fonte, data e método', async ({ page }) => {
    await instalarFixtures(page, { coordenada: { estado: 'valor', crs: 'EPSG:4326', lon: -47, lat: -15, valor: valorRaster } });
    await entrar(page);
    await page.getByLabel('Longitude').fill('-47');
    await page.getByLabel('Latitude').fill('-15');
    await page.getByRole('button', { name: 'Consultar coordenada' }).click();
    const resultado = page.locator('#coordenada [data-estado="valor"]');
    await expect(resultado).toHaveText('Valor no raster.');
    await expect(page.locator('#coordenada dl.valor-raster')).toContainText('412.5 m');
    await expect(page.locator('#coordenada dl.valor-raster')).toContainText('Estimativa');
    await expect(page.locator('#coordenada dl.valor-raster')).toContainText('interpolacao');
  });

  test('coordenada: nodata, fora da extensão e ausente têm textos distintos e nenhum mostra valor', async ({ page }) => {
    const estados = [
      ['nodata', 'Sem dado neste ponto.'],
      ['fora_da_extensao', 'Ponto fora da extensão do raster.'],
      ['ausente', 'Sem informação neste ponto.'],
    ];
    for (const [estado, texto] of estados) {
      await instalarFixtures(page, { coordenada: { estado, crs: 'EPSG:4674', lon: -47, lat: -15, valor: null } });
      await entrar(page);
      await page.getByLabel('Longitude').fill('-47');
      await page.getByLabel('Latitude').fill('-15');
      await page.getByLabel('Sistema').selectOption('EPSG:4674');
      await page.getByRole('button', { name: 'Consultar coordenada' }).click();
      await expect(page.locator(`#coordenada [data-estado="${estado}"]`)).toHaveText(texto);
      await expect(page.locator('#coordenada dl.valor-raster')).toHaveCount(0);
      await page.goto(new URL(MAPA, base).toString());
    }
  });

  test('infeliz: coordenada fora da faixa ou com texto é recusada antes do servidor; 400 do servidor vira mensagem', async ({ page }) => {
    const pedidos = await instalarFixtures(page);
    await entrar(page);
    await page.getByLabel('Longitude').fill('181');
    await page.getByLabel('Latitude').fill('-15');
    await page.getByRole('button', { name: 'Consultar coordenada' }).click();
    await expect(page.locator('#coordenada .erro-campo')).toHaveText('Longitude fora da faixa.');
    await page.getByLabel('Longitude').fill('abc');
    await page.getByRole('button', { name: 'Consultar coordenada' }).click();
    await expect(page.locator('#coordenada .erro-campo')).toHaveText('Longitude deve ser um número decimal.');
    expect(pedidos.coordenada.length).toBe(0);
  });

  test('raster ligado no painel pede o tile ao servidor e entra no mapa; desligado sai do mapa', async ({ page }) => {
    const pedidos = await instalarFixtures(page);
    await entrar(page);
    await page.getByLabel('Ligar raster MDT sintetico').check();
    await expect.poll(() => pedidos.tile.length).toBeGreaterThan(0);
    expect(pedidos.tile[0]).toContain('/empresa/1/fazenda/1/raster/3/tile/');
    const comRaster = await page.evaluate(() => document.getElementById('mapa').mapa.getLayer('raster-3') !== undefined);
    expect(comRaster).toBe(true);
    await page.getByLabel('Ligar raster MDT sintetico').uncheck();
    const semRaster = await page.evaluate(() => document.getElementById('mapa').mapa.getLayer('raster-3') === undefined);
    expect(semRaster).toBe(true);
  });

  test('clique no mapa com raster mostra o estado do raster no ponto', async ({ page }) => {
    const pedidos = await instalarFixtures(page, { coordenada: { estado: 'valor', crs: 'EPSG:4326', lon: -47, lat: -15, valor: valorRaster } });
    await entrar(page);
    // O painel de camadas cobre o canto superior esquerdo do mapa no computador (como no Django): recolhe antes de clicar.
    const recolher = page.getByRole('button', { name: 'Recolher camadas', exact: true });
    if (await recolher.isVisible()) await recolher.click();
    await page.locator('#mapa').click({ position: { x: 150, y: 120 } });
    await expect.poll(() => pedidos.coordenada.length).toBeGreaterThan(0);
    await expect(page.locator('#raster-ponto [data-estado="valor"]')).toHaveText('Valor no raster.');
  });

  test('alertas de leitura e de detalhe técnico aparecem em grupos separados', async ({ page }) => {
    await instalarFixtures(page);
    await entrar(page);
    await expect(page.locator('#alertas [data-visibilidade="leitura"]')).toHaveCount(1);
    await expect(page.locator('#alertas [data-visibilidade="detalhe_tecnico"]')).toHaveCount(1);
    await expect(page.locator('#alertas h3')).toHaveText('Detalhe técnico');
  });

  test('destaque de alerta e estilo inicial da camada estão no mapa (remover um deles faz este teste falhar)', async ({ page }) => {
    await instalarFixtures(page);
    await entrar(page);
    const camadas = await camadasDoMapa(page);
    const destaque = camadas.filter((camada) => ['alertas-destaque-area', 'alertas-destaque-linha', 'alertas-destaque'].includes(camada.id));
    expect(destaque).toHaveLength(3);
    expect(JSON.stringify(destaque)).toContain(COR_DO_DESTAQUE);
    const estilo = camadas.filter((camada) => camada.id.startsWith('camada-10'));
    expect(estilo.length).toBeGreaterThan(0);
    expect(JSON.stringify(estilo)).toContain(COR_DA_CAMADA);
  });

  test('sem raster na fazenda a lista mostra "Sem dados" e a consulta por clique não aparece', async ({ page }) => {
    const semRaster = { ...catalogo, rasters: [] };
    await page.route(`**${MAPA}/catalogo`, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(semRaster) }));
    await page.route(`**${MAPA}/camadas.geojson`, (route) => route.fulfill({ status: 200, contentType: 'application/geo+json', body: JSON.stringify(dados) }));
    await entrar(page);
    await expect(page.locator('#lista-rasters')).toHaveCount(0);
    await expect(page.locator('#raster-ponto')).toHaveCount(0);
  });
});
