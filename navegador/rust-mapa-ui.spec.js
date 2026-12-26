const { test, expect } = require('@playwright/test');

// Mapa da fazenda no SvelteKit (T5.9.7 e T5.9.14): MapLibre real, catálogo e camadas servidos por fixture de rota
// (dado sintético), login real com CPF 52998224725 e a fazenda 1/1 (empresa 1, fazenda 1) do seed sintético do banco descartável. Paridade com o mapa Leptos/ponte.
const base = process.env.PHATI_URL_NAVEGADOR;
const MAPA = '/empresa/1/fazenda/1';
const CPF = '52998224725';
const SENHA = process.env.PHATI_SENHA_SINTETICA;
test.beforeAll(() => { expect(base, 'PHATI_URL_NAVEGADOR').toBeTruthy();
  expect(SENHA, 'PHATI_SENHA_SINTETICA').toBeTruthy(); });

// Espera a câmera assentar: o enquadramento inicial (fitBounds) anima depois de "Mapa pronto."; projetar antes disso
// lê um zoom intermediário, e os pontos caem sobre o balão e os controles (medido em 2026-12-24: isMoving true e zoom
// 6,7 a 9,3 nas projeções, 40 rodadas com a VM carregada; a falha 320×568 veio de uma rodada completa de rust-*).
// Mesma espera de idle do teste de valor ausente.
async function esperarMapaOcioso(page) {
  await page.evaluate(() => new Promise((resolve) => { const mapa = document.getElementById('mapa').mapa; if (mapa.loaded() && !mapa.isMoving()) resolve(); else mapa.once('idle', resolve); }));
}

// Clique como o usuário: rola o quadro para a vista, mede a área livre do mapa (fora dos painéis, mesma margem do
// enquadramento do Django: margemDoEnquadramento em web/src/lib/mapa/enquadramento.ts) e clica no ponto livre mais
// próximo do centro dela, confirmando com elementFromPoint que o alvo é o canvas do MapLibre.
async function clicarNaAreaLivre(page) {
  const mapa = page.locator('#mapa');
  await esperarMapaOcioso(page);
  await mapa.evaluate((e) => e.scrollIntoView({ block: 'center', inline: 'nearest' }));
  const caixa = await mapa.boundingBox();
  const largura = page.viewportSize().width;
  // Fórmula duplicada de margemDoEnquadramento (web/src/lib/mapa/enquadramento.ts), que espelha margemDoEnquadramento do Django (servidor/projeto/static/projeto/mapa.js:159-161). Duplicada de propósito: o teste de navegador não importa código do app; se a margem mudar, mudar aqui também.
  const margem = largura > 768
    ? { top: 24, right: 24, bottom: 24, left: 336 }
    : { top: 24, right: 24, left: 24, bottom: Math.round(caixa.height * 0.45) + 24 };
  const x0 = caixa.x + margem.left, x1 = caixa.x + caixa.width - margem.right;
  const y0 = caixa.y + margem.top, y1 = caixa.y + caixa.height - margem.bottom;
  const ponto = await page.evaluate(([x0, x1, y0, y1]) => {
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
    const candidatos = [];
    for (let i = 0; i <= 10; i++) for (let j = 0; j <= 10; j++) {
      candidatos.push([x0 + ((x1 - x0) * i) / 10, y0 + ((y1 - y0) * j) / 10]);
    }
    candidatos.sort((a, b) => Math.hypot(a[0] - cx, a[1] - cy) - Math.hypot(b[0] - cx, b[1] - cy));
    const livre = candidatos.find(([x, y]) => document.elementFromPoint(x, y)?.tagName === 'CANVAS');
    return livre ?? null;
  }, [x0, x1, y0, y1]);
  expect(ponto, 'ponto livre da área do mapa').not.toBeNull();
  await page.mouse.click(ponto[0], ponto[1]);
}

const catalogo = {
  fazenda: { id: 1, empresa_id: 1, nome: 'Fazenda Fixture', area: '10 ha', municipio: 'Municipio Fixture', arquivada: false },
  camadas: [
    { id: 10, nome: 'Poligonos', ordem: 1, tipo: 'poligono', estilo: { cor: '#438851', preenchimento: '#438851', contorno: '#1f5d31', transparencia: 0.45 } },
    { id: 11, nome: 'Estimativas', ordem: 2, tipo: 'linha', estilo: { cor: '#d97706', preenchimento: '#d97706', contorno: '#92400e', transparencia: 0.45 } },
  ],
  fundo_google: { ativo: false, chave: '' },
};

const dados = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature', id: 100,
      geometry: { type: 'Polygon', coordinates: [[[-48.1, -15.1], [-47.9, -15.1], [-47.9, -14.9], [-48.1, -14.9], [-48.1, -15.1]]] },
      properties: {
        camada: 'Poligonos', camada_id: 10, feicao_id: 100, atributo: 'nota', valor: '<script>alert(1)</script>', unidade: 'u', fonte: 'Fonte fixture', data: '18/12/2026', situacao: 'Ativo', ressalva: '<script>alert(1)</script>', origem: 'Medição de campo', metodo: 'Campo', grupo: 'Poligonos',
      },
    },
    {
      type: 'Feature', id: 101,
      geometry: { type: 'LineString', coordinates: [[-48.08, -15.08], [-47.92, -14.92]] },
      properties: {
        camada: 'Estimativas', camada_id: 11, feicao_id: 101, atributo: 'declividade', valor: null, unidade: '%', fonte: 'Fonte fixture', data: '18/12/2026', situacao: 'Em análise', ressalva: 'Estimativa fixture', origem: 'Estimativa', metodo: 'Interpolação', grupo: 'Estimativas',
      },
    },
  ],
  alertas: [{ id: 1, tipo: 'lacuna', estado: 'aberto', motivo: 'Alerta fixture', visibilidade: 'leitura', geometria: { type: 'Point', coordinates: [-48, -15] } }],
  camadas: catalogo.camadas,
};

async function instalarFixtures(page, { catalogo: cat = catalogo, dados: dad = dados } = {}) {
  await page.route(`**${MAPA}/catalogo`, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(cat) }));
  await page.route(`**${MAPA}/camadas.geojson`, (route) => route.fulfill({ status: 200, contentType: 'application/geo+json', body: JSON.stringify(dad) }));
}

// Satélite: o Google é interceptado no navegador (a CSP do servidor libera a origem quando o satélite está ligado).
async function instalarGoogle(page) {
  const pedidos = [];
  // O Google responde com CORS: a página (localhost) faz o POST de createSession entre origens, então a fixture também
  // precisa do preflight e do Access-Control-Allow-Origin, senão o navegador bloqueia e o satélite nunca liga.
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
  await page.route('https://tile.googleapis.com/**', async (route) => {
    const url = route.request().url();
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    pedidos.push(url);
    if (url.includes('/v1/createSession')) {
      return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify({ session: 'sessao-fixture', expiry: Math.floor(Date.now() / 1000) + 14 * 86400, tileWidth: 256 }) });
    }
    if (url.includes('/tile/v1/viewport')) {
      return route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify({ copyright: 'Imagens fixture' }) });
    }
    return route.fulfill({ status: 200, headers: cors, contentType: 'image/jpeg', body: Buffer.alloc(0) });
  });
  return pedidos;
}

// A origem vem do servidor (configurada no ambiente): a fixture espelha PHATI_MAPA_GOOGLE_TILES_ORIGEM.
const catalogoComGoogle = { ...catalogo, fundo_google: { ativo: true, chave: 'chave-fixture', origem: 'https://tile.googleapis.com' } };

async function entrar(page) {
  await page.goto(new URL(MAPA, base).toString());
  if (await page.locator('#cpf').count()) {
    await page.waitForLoadState('networkidle'); // hidratação antes do submit (antes dela o envio é o POST nativo, sem JS)
    await page.locator('#cpf').fill(CPF);
    await page.locator('#senha').fill(SENHA);
    await page.locator('form button').click();
  }
  await page.waitForURL((url) => url.pathname === MAPA && !url.search && !url.hash);
  await expect(page.locator('#status-mapa')).toHaveText('Mapa pronto.');
}

// Clique numa feição (não numa área livre): percorre os pontos dados ([lng, lat]) e clica no primeiro que o canvas do MapLibre
// recebe de fato (elementFromPoint). Em 320×568 o balão "Centralizar na minha posição" e os controles cobrem o centro do mapa
// (medido no trace de valor ausente), então o centro não serve como alvo.
// Em 320 o mapa é alto e o balão "Centralizar" e os controles cobrem a faixa do meio; o cabeçalho cobre o topo quando a
// página rola. Por isso rola em três posições (centro, início, fim) e usa o primeiro ponto cujo topo é o canvas.
async function acharPontoNoCanvas(page, pontos) {
  await esperarMapaOcioso(page);
  for (const bloco of ['center', 'start', 'end']) {
    await page.locator('#mapa').evaluate((e, b) => e.scrollIntoView({ block: b, inline: 'nearest' }), bloco);
    for (const ponto of pontos) {
      const alvo = await page.evaluate(([lng, lat]) => {
        const mapa = document.getElementById('mapa');
        const p = mapa.mapa.project([lng, lat]);
        const caixa = mapa.getBoundingClientRect();
        const x = caixa.x + p.x, y = caixa.y + p.y;
        const topo = document.elementFromPoint(x, y);
        return { x, y, livre: topo !== null && topo.tagName === 'CANVAS' && mapa.contains(topo) };
      }, ponto);
      if (alvo.livre) return alvo;
    }
  }
  throw new Error(`nenhum dos pontos ${JSON.stringify(pontos)} é alcançável pelo toque no canvas`);
}

async function clicarNaFeicao(page, pontos) {
  const alvo = await acharPontoNoCanvas(page, pontos);
  await page.mouse.click(alvo.x, alvo.y);
}

// Olho Mostrar/Ocultar (mapa.js:336-343): liga ou desliga só quando o estado não está como pedido, como o `check()` que o checkbox tinha.
const ligarOlho = async (olho) => {
  if ((await olho.getAttribute('aria-pressed')) !== 'true') await olho.click();
  await expect(olho).toHaveAttribute('aria-pressed', 'true');
};
const desligarOlho = async (olho) => {
  if ((await olho.getAttribute('aria-pressed')) === 'true') await olho.click();
  await expect(olho).toHaveAttribute('aria-pressed', 'false');
};
const camadasDoMapa = (page) => page.evaluate(() => document.getElementById('mapa').mapa.getStyle().layers.map((camada) => ({ id: camada.id, type: camada.type, filter: camada.filter })));

test.describe('Mapa SvelteKit (T5.9.7 e T5.9.14)', () => {
  test('consulta local, camadas, alertas, ficha de dez campos e texto hostil ficam no DOM como texto', async ({ page }) => {
    await instalarFixtures(page);
    await entrar(page);
    await expect(page.locator('#fundo-google')).toBeHidden();
    await expect(page.locator('#fundo-neutro')).toBeHidden();
    // Controle de opacidade em porcentagem (0 a 100), não transparência de 0 a 1 (E1, telas.md §4).
    await expect(page.locator('#lista-camadas input[type=range]').first()).toHaveAttribute('max', '100');
    const primeira = page.locator('#lista-camadas button[data-olho]').first();
    await ligarOlho(primeira);
    await expect(page.locator('#legenda [data-camada-id]')).toHaveCount(1);
    await expect(page.locator('#legenda-alertas')).toHaveText('Alertas');
    await clicarNaFeicao(page, [[-48.05, -14.95], [-47.95, -15.05], [-48.02, -15.02]]);
    await expect(page.locator('#ficha')).toBeVisible();
    await expect(page.locator('#ficha dt')).toHaveCount(10);
    await expect(page.locator('#ficha')).toContainText('Medição de campo');
    await expect(page.locator('#ficha')).toContainText('Ativo');
    await expect(page.locator('#ficha')).toContainText('<script>alert(1)</script>');
    const inseguro = await page.evaluate(() => {
      const campos = {};
      const dl = document.querySelector('#ficha dl');
      if (dl) {
        const itens = [...dl.querySelectorAll('dt, dd')];
        for (let i = 0; i + 1 < itens.length; i += 2) campos[itens[i].textContent] = itens[i + 1].textContent;
      }
      return { scriptsNaFicha: document.querySelectorAll('#ficha script').length, valor: campos.Valor, ressalva: campos.Ressalva };
    });
    expect(inseguro).toEqual({ scriptsNaFicha: 0, valor: '<script>alert(1)</script>', ressalva: '<script>alert(1)</script>' });
    // Em tela estreita a folha aberta cobre o painel e o deixa inerte (mapa.js:422-424): fecha a folha antes de desligar a camada.
    if (page.viewportSize().width <= 768) {
      await page.locator('#fechar-ficha').click();
      // Espera a folha fechar antes de seguir: sem isso o uncheck disputa com a animação de saída.
      await expect(page.locator('#ficha')).toBeHidden();
    }
    await desligarOlho(primeira);
    await expect(page.locator('#legenda [data-camada-id]')).toHaveCount(0);
    await expect(page.locator('#ficha')).toBeHidden();
  });

  test('valor ausente na ficha vira "Sem informação", não zero', async ({ page }) => {
    await instalarFixtures(page);
    await entrar(page);
    await ligarOlho(page.locator('#lista-camadas button[data-olho][data-camada-id="11"]'));
    await page.evaluate(() => document.getElementById('mapa').mapa.fitBounds([[-48.08, -15.08], [-47.92, -14.92]], { duration: 0, padding: 0 }));
    // Espera o mapa assentar (fitBounds é assíncrono): sem isso o clique cai antes da linha estar desenhada.
    await page.evaluate(() => new Promise((resolve) => { const mapa = document.getElementById('mapa').mapa; if (mapa.loaded() && !mapa.isMoving()) resolve(); else mapa.once('idle', resolve); }));
    // Linha na diagonal da caixa: qualquer ponto dela é a feição; clicarNaFeicao rola o mapa para a vista.
    await clicarNaFeicao(page, [[-48, -15], [-48.02, -15.02], [-47.98, -14.98], [-48.06, -15.06], [-47.94, -14.94]]);
    await expect(page.locator('#ficha')).toBeVisible();
    const valor = await page.locator('#ficha dl').first().evaluate((dl) => [...dl.querySelectorAll('dt')].findIndex((dt) => dt.textContent === 'Valor') >= 0 ? dl.querySelectorAll('dd')[2].textContent : null);
    expect(valor).toBe('Sem informação');
  });

  test('geolocalização após clique não envia coordenadas em URL nem corpo e termina antes das verificações', async ({ page }) => {
    const requisicoes = [];
    page.on('request', (request) => requisicoes.push({ url: request.url(), body: request.postData() }));
    await instalarFixtures(page);
    await page.context().grantPermissions(['geolocation']);
    await page.context().setGeolocation({ latitude: -13.123456, longitude: -46.654321 });
    await entrar(page);
    await page.evaluate(() => {
      window.__geoConcluida = new Promise((resolve) => {
        const original = navigator.geolocation.getCurrentPosition.bind(navigator.geolocation);
        navigator.geolocation.getCurrentPosition = (ok, erro, opcoes) => original((posicao) => { ok(posicao); resolve(); }, (falha) => { erro(falha); resolve(); }, opcoes);
      });
    });
    await page.locator('#minha-localizacao').click();
    await page.evaluate(() => window.__geoConcluida);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    for (const requisicao of requisicoes) {
      expect(requisicao.url).not.toMatch(/latitude|longitude|geolocation|-?13\.123456|-?46\.654321/i);
      expect(requisicao.body ?? '').not.toMatch(/latitude|longitude|geolocation|-?13\.123456|-?46\.654321/i);
    }
  });

  // J027 (jornadas.md): o mapa abre enquadrado na extensão das feições da fazenda (enquadrarExtensao, +page.svelte).
  test('abre enquadrado na extensão da fazenda: os limites contêm a caixa das feições e não são o mundo', async ({ page }) => {
    await instalarFixtures(page);
    await entrar(page);
    await esperarMapaOcioso(page);
    const limites = await page.evaluate(() => {
      const mapa = document.getElementById('mapa').mapa;
      const b = mapa.getBounds();
      return { oeste: b.getWest(), leste: b.getEast(), sul: b.getSouth(), norte: b.getNorth() };
    });
    // Caixa das feições da fixture: polígono de (-48.1,-15.1) a (-47.9,-14.9); a linha e o alerta ficam dentro dela.
    expect(limites.oeste).toBeLessThanOrEqual(-48.1);
    expect(limites.leste).toBeGreaterThanOrEqual(-47.9);
    expect(limites.sul).toBeLessThanOrEqual(-15.1);
    expect(limites.norte).toBeGreaterThanOrEqual(-14.9);
    expect(limites.leste - limites.oeste).toBeLessThan(1);
  });

  // J032 (jornadas.md): o botão "Centralizar na minha posição" leva o centro do mapa à posição do aparelho (flyTo, zoom 15).
  test('Centralizar na minha posição leva o centro do mapa à posição do aparelho', async ({ page }) => {
    await instalarFixtures(page);
    await page.context().grantPermissions(['geolocation']);
    await page.context().setGeolocation({ latitude: -14.97, longitude: -47.97 });
    await entrar(page);
    await esperarMapaOcioso(page);
    await page.locator('#minha-localizacao').click();
    await page.waitForFunction(() => {
      const mapa = document.getElementById('mapa').mapa;
      const centro = mapa.getCenter();
      return Math.abs(centro.lng + 47.97) < 0.001 && Math.abs(centro.lat + 14.97) < 0.001 && !mapa.isMoving();
    }, null, { timeout: 15000 });
    const zoom = await page.evaluate(() => document.getElementById('mapa').mapa.getZoom());
    expect(zoom).toBeCloseTo(15, 0);
  });

  test('satélite não é pedido antes do clique e só carrega sob demanda', async ({ page }) => {
    await instalarFixtures(page, { catalogo: catalogoComGoogle });
    const pedidos = await instalarGoogle(page);
    await entrar(page);
    await expect(page.locator('#fundo-google')).toBeVisible();
    expect(pedidos).toEqual([]);
    await page.locator('#fundo-google').click();
    await expect(page.locator('#mensagem-mapa')).toHaveText('Satélite ligado.');
    expect(pedidos.filter((url) => url.includes('/v1/createSession'))).toHaveLength(1);
  });

  test('falha ao ligar o satélite mostra aviso próprio', async ({ page }) => {
    await instalarFixtures(page, { catalogo: catalogoComGoogle });
    await page.route('https://tile.googleapis.com/**', (route) => route.fulfill({ status: 503, contentType: 'application/json', body: '{}' }));
    await entrar(page);
    await page.locator('#fundo-google').click();
    await expect(page.locator('#mensagem-mapa')).toHaveText('Não foi possível ligar o satélite.');
  });

  test('satélite entra abaixo das camadas de dados, alertas seguem acima e o crédito aparece no rodapé', async ({ page }) => {
    await instalarFixtures(page, { catalogo: catalogoComGoogle });
    await instalarGoogle(page);
    await entrar(page);
    await page.locator('#fundo-google').click();
    await expect(page.locator('#mensagem-mapa')).toHaveText('Satélite ligado.');
    await expect(page.locator('#credito-fundo')).toContainText('Google Maps');
    await expect(page.locator('#credito-fundo')).toContainText('Imagens fixture');
    const ordem = await page.evaluate(() => document.getElementById('mapa').mapa.getStyle().layers.map((camada) => camada.id));
    expect(ordem.indexOf('fundo-online-tiles')).toBeGreaterThanOrEqual(0);
    expect(ordem.indexOf('fundo-online-tiles')).toBeLessThan(ordem.indexOf('camada-10'));
    expect(ordem.indexOf('alertas-destaque-area')).toBeGreaterThan(ordem.indexOf('camada-11'));
    expect(ordem.indexOf('alertas-destaque-linha')).toBeGreaterThan(ordem.indexOf('camada-11'));
    expect(ordem.indexOf('alertas-destaque')).toBeGreaterThan(ordem.indexOf('camada-11'));
  });

  test('status segue carregando até catálogo e camadas resolverem e instalar', async ({ page }) => {
    let liberar;
    const bloqueio = new Promise((resolve) => { liberar = resolve; });
    await page.route(`**${MAPA}/catalogo`, async (route) => {
      await bloqueio;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(catalogo) });
    });
    await page.route(`**${MAPA}/camadas.geojson`, async (route) => {
      await bloqueio;
      await route.fulfill({ status: 200, contentType: 'application/geo+json', body: JSON.stringify(dados) });
    });
    await page.goto(new URL(MAPA, base).toString());
    await expect(page.locator('form button')).toBeEnabled();
    await page.locator('#cpf').fill(CPF);
    await page.locator('#senha').fill(SENHA);
    await page.locator('form button').click();
    await page.waitForURL((url) => url.pathname === MAPA && !url.search && !url.hash);
    await expect(page.locator('#status-mapa')).toHaveText('Mapa carregando.');
    await expect(page.locator('#estado-camadas-mapa')).toBeVisible();
    await expect(page.locator('#estado-camadas-mapa')).toHaveText('Carregando camadas…');
    liberar();
    await expect(page.locator('#status-mapa')).toHaveText('Mapa pronto.');
  });

  // Forma errada não vaza a mensagem interna do leitor (lerCatalogo): mostra o texto do Django, como o mapa.js:728.
  test('catálogo ou camadas fora da forma mostram o texto do Django e não desenham', async ({ page }) => {
    await page.route(`**${MAPA}/catalogo`, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{"fazenda":{}}' }));
    await page.route(`**${MAPA}/camadas.geojson`, (route) => route.fulfill({ status: 200, contentType: 'application/geo+json', body: JSON.stringify(dados) }));
    await entrar(page).catch(() => undefined);
    await expect(page.locator('#status-mapa')).toHaveText('Não foi possível carregar as camadas.');
    await expect(page.locator('#estado-camadas-mapa')).toBeVisible();
    await expect(page.locator('#estado-camadas-mapa')).toHaveText('Não foi possível carregar as camadas.');
    await expect(page.locator('#lista-camadas button[data-olho]')).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText('fora da forma');
  });

  // Consulta de coordenada: só a mensagem própria de 400/404 aparece; rede caída e demais falhas viram o texto genérico.
  test('rede abortada na coordenada mostra o texto genérico, não o erro cru', async ({ page }) => {
    await instalarFixtures(page);
    await page.route((url) => url.pathname === `${MAPA}/coordenada`, (route) => route.abort());
    await entrar(page);
    await page.locator('#coordenada input').nth(0).fill('-48');
    await page.locator('#coordenada input').nth(1).fill('-15');
    await page.locator('#coordenada form button').click();
    await expect(page.locator('#coordenada [role="alert"]')).toHaveText('Não foi possível consultar a coordenada.');
    await expect(page.locator('body')).not.toContainText('Failed to fetch');
  });

  test('404 na coordenada mostra a mensagem própria do fora do alcance', async ({ page }) => {
    await instalarFixtures(page);
    await page.route((url) => url.pathname === `${MAPA}/coordenada`, (route) => route.fulfill({ status: 404, contentType: 'application/json', body: '{}' }));
    await entrar(page);
    await page.locator('#coordenada input').nth(0).fill('-48');
    await page.locator('#coordenada input').nth(1).fill('-15');
    await page.locator('#coordenada form button').click();
    await expect(page.locator('#coordenada [role="alert"]')).toHaveText('Ponto fora do alcance desta fazenda.');
  });

  // Rede abortada e JSON quebrado mostram o texto próprio do Django (mapa.js:727-728), nunca o erro cru do navegador ("Failed to fetch").
  test('rede abortada nas camadas mostra o texto do Django, não o erro cru', async ({ page }) => {
    await page.route(`**${MAPA}/catalogo`, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(catalogo) }));
    await page.route(`**${MAPA}/camadas.geojson`, (route) => route.abort());
    await entrar(page).catch(() => undefined);
    await expect(page.locator('#status-mapa')).toHaveText('Não foi possível carregar as camadas.');
    await expect(page.locator('#estado-camadas-mapa')).toHaveText('Não foi possível carregar as camadas.');
    await expect(page.locator('#lista-camadas button[data-olho]')).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText('Failed to fetch');
  });

  test('JSON quebrado nas camadas mostra o texto do Django, não o erro cru', async ({ page }) => {
    await page.route(`**${MAPA}/catalogo`, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(catalogo) }));
    await page.route(`**${MAPA}/camadas.geojson`, (route) => route.fulfill({ status: 200, contentType: 'application/geo+json', body: '{"type": "FeatureCollection", "features": [' }));
    await entrar(page).catch(() => undefined);
    await expect(page.locator('#status-mapa')).toHaveText('Não foi possível carregar as camadas.');
    await expect(page.locator('#estado-camadas-mapa')).toHaveText('Não foi possível carregar as camadas.');
    await expect(page.locator('#lista-camadas button[data-olho]')).toHaveCount(0);
    await expect(page.locator('body')).not.toContainText('Unexpected end');
  });

  test('camadas de alerta cobrem ponto, linha e área e o texto segue disponível', async ({ page }) => {
    const dadosAlertas = {
      ...dados,
      alertas: [
        { id: 1, tipo: 'ponto', estado: 'aberto', motivo: 'Alerta ponto', visibilidade: 'leitura', geometria: { type: 'Point', coordinates: [-48, -15] } },
        { id: 2, tipo: 'linha', estado: 'aberto', motivo: 'Alerta linha', visibilidade: 'leitura', geometria: { type: 'LineString', coordinates: [[-48.1, -15.1], [-47.9, -14.9]] } },
        { id: 3, tipo: 'area', estado: 'aberto', motivo: 'Alerta area', visibilidade: 'leitura', geometria: { type: 'Polygon', coordinates: [[[-48.1, -15.1], [-47.9, -15.1], [-47.9, -14.9], [-48.1, -14.9], [-48.1, -15.1]]] } },
      ],
    };
    await instalarFixtures(page, { dados: dadosAlertas });
    await entrar(page);
    await expect(page.locator('#alertas')).toContainText('Alerta ponto');
    await expect(page.locator('#alertas')).toContainText('Alerta linha');
    await expect(page.locator('#alertas')).toContainText('Alerta area');
    const camadas = Object.fromEntries((await camadasDoMapa(page)).map((camada) => [camada.id, camada]));
    expect(camadas['alertas-destaque-area'].type).toBe('fill');
    expect(JSON.stringify(camadas['alertas-destaque-area'].filter)).toContain('Polygon');
    expect(camadas['alertas-destaque-linha'].type).toBe('line');
    expect(JSON.stringify(camadas['alertas-destaque-linha'].filter)).toContain('LineString');
    expect(camadas['alertas-destaque'].type).toBe('circle');
    expect(JSON.stringify(camadas['alertas-destaque'].filter)).toContain('Point');
  });

  test('camada de tipo desconhecido desenha polígono, linha e ponto com filtros', async ({ page }) => {
    const catalogoMisto = {
      ...catalogo,
      camadas: [{ id: 12, nome: 'Mista', ordem: 1, tipo: 'desconhecido', estilo: { cor: '#6b7280', preenchimento: '#6b7280', contorno: '#374151', transparencia: 0.7 } }],
    };
    const dadosMistos = {
      ...dados,
      features: [
        { type: 'Feature', id: 1, geometry: { type: 'Polygon', coordinates: [[[-48.1, -15.1], [-47.9, -15.1], [-47.9, -14.9], [-48.1, -14.9], [-48.1, -15.1]]] }, properties: { ...dados.features[0].properties, camada: 'Mista', camada_id: 12 } },
        { type: 'Feature', id: 2, geometry: { type: 'Point', coordinates: [-48, -15] }, properties: { ...dados.features[0].properties, camada: 'Mista', camada_id: 12, feicao_id: 2, atributo: 'ponto' } },
      ],
      alertas: [],
    };
    await instalarFixtures(page, { catalogo: catalogoMisto, dados: dadosMistos });
    await entrar(page);
    const camadas = Object.fromEntries((await camadasDoMapa(page)).map((camada) => [camada.id, camada]));
    expect(camadas['camada-12-poligono'].type).toBe('fill');
    expect(JSON.stringify(camadas['camada-12-poligono'].filter)).toContain('Polygon');
    expect(camadas['camada-12-linha'].type).toBe('line');
    expect(camadas['camada-12-ponto'].type).toBe('circle');
    expect(JSON.stringify(camadas['camada-12-ponto'].filter)).toContain('Point');
    await ligarOlho(page.locator('#lista-camadas button[data-olho]'));
    const visiveis = await page.evaluate(() => ['camada-12-poligono', 'camada-12-linha', 'camada-12-ponto'].map((id) => document.getElementById('mapa').mapa.getLayoutProperty(id, 'visibility')));
    expect(visiveis).toEqual(['visible', 'visible', 'visible']);
  });

  test('ficha preserva atributos e feições distintas da mesma camada', async ({ page }) => {
    const dadosAtributos = {
      ...dados,
      features: [
        { ...dados.features[0], id: 201, properties: { ...dados.features[0].properties, feicao_id: 100, atributo: 'acidez_solo', valor: '5.5' } },
        { ...dados.features[0], id: 202, properties: { ...dados.features[0].properties, feicao_id: 100, atributo: 'declividade', valor: '12%' } },
      ],
      alertas: [],
    };
    await instalarFixtures(page, { dados: dadosAtributos });
    await entrar(page);
    await ligarOlho(page.locator('#lista-camadas button[data-olho]').first());
    // Feição projetada (polígono da fixture), não área livre: em 320 a área livre pode cair fora do polígono (medido: lat -14,7295).
    await clicarNaFeicao(page, [[-48.05, -14.95], [-47.95, -15.05], [-48.02, -15.02]]);
    await expect(page.locator('#ficha')).toBeVisible();
    await expect(page.locator('#ficha-itens dl')).toHaveCount(2);
    await expect(page.locator('#ficha-itens')).toContainText('acidez_solo');
    await expect(page.locator('#ficha-itens')).toContainText('declividade');
  });

  test('dois valores do mesmo atributo na mesma feição abrem a ficha sem erro de chave (each_key_duplicate)', async ({ page }) => {
    const erros = [];
    page.on('pageerror', (erro) => erros.push(String(erro)));
    // Mesmo formato do seed: a feição 100 tem 'area' 12.5 (valor 1) e 'area' 0 (valor 3).
    const dadosDuplicados = {
      ...dados,
      features: [
        { ...dados.features[0], id: 1, properties: { ...dados.features[0].properties, feicao_id: 100, atributo: 'area', valor: '12.5' } },
        { ...dados.features[0], id: 3, properties: { ...dados.features[0].properties, feicao_id: 100, atributo: 'area', valor: '0' } },
      ],
      alertas: [],
    };
    await instalarFixtures(page, { dados: dadosDuplicados });
    await entrar(page);
    await ligarOlho(page.locator('#lista-camadas button[data-olho]').first());
    await clicarNaFeicao(page, [[-48.05, -14.95], [-47.95, -15.05], [-48.02, -15.02]]);
    await expect(page.locator('#ficha-itens dl')).toHaveCount(2);
    await expect(page.locator('#ficha-itens')).toContainText('12.5');
    expect(erros, 'erros de página na ficha').toEqual([]);
  });

  test('mover camadas atualiza ordem canônica no mapa, controles, legenda e ficha aberta', async ({ page }) => {
    const dadosSobrepostos = {
      ...dados,
      features: [
        { ...dados.features[0], properties: { ...dados.features[0].properties, camada: 'Poligonos', camada_id: 10 } },
        { ...dados.features[0], id: 102, properties: { ...dados.features[0].properties, camada: 'Estimativas', camada_id: 11, feicao_id: 102, atributo: 'outro' } },
      ],
    };
    const catalogoSobreposto = { ...catalogo, camadas: [catalogo.camadas[0], { ...catalogo.camadas[1], tipo: 'poligono' }] };
    await instalarFixtures(page, { catalogo: catalogoSobreposto, dados: dadosSobrepostos });
    await entrar(page);
    for (const check of await page.locator('#lista-camadas button[data-olho]').all()) await ligarOlho(check);
    await clicarNaAreaLivre(page);
    await expect(page.locator('#ficha-itens dl')).toHaveCount(2);
    const ordemDaFicha = () => page.locator('#ficha-itens dl').evaluateAll((dls) => dls.map((dl) => dl.querySelector('dd').textContent));
    expect(await ordemDaFicha()).toEqual(['Poligonos', 'Estimativas']);
    // Em tela estreita a folha cobre o painel e o deixa inerte (mapa.js:422-424): fecha a folha antes de mover a camada.
    const estreita = page.viewportSize().width <= 768;
    if (estreita) await page.locator('#fechar-ficha').click();
    await page.locator('#lista-camadas li', { has: page.locator('button[data-olho][data-camada-id="11"]') }).getByRole('button', { name: 'Subir' }).click();
    const controles = await page.locator('#lista-camadas button[data-olho]').evaluateAll((checks) => checks.map((check) => Number(check.dataset.camadaId)));
    expect(controles).toEqual([11, 10]);
    const legenda = await page.locator('#legenda [data-camada-id]').evaluateAll((itens) => itens.map((item) => Number(item.dataset.camadaId)));
    expect(legenda).toEqual([11, 10]);
    if (estreita) await clicarNaAreaLivre(page);
    await expect(page.locator('#ficha-itens dl')).toHaveCount(2);
    expect(await ordemDaFicha()).toEqual(['Estimativas', 'Poligonos']);
    const mapaOrdem = await page.evaluate(() => document.getElementById('mapa').mapa.getStyle().layers.map((camada) => camada.id).filter((id) => id.startsWith('camada-')));
    expect(mapaOrdem).toEqual(['camada-10', 'camada-11']);
  });

  test('seleção usa a geometria clicada: ponto aceita tolerância em pixels e polígono ignora fora da forma', async ({ page }) => {
    const catalogoSelecao = {
      ...catalogo,
      camadas: [
        { id: 10, nome: 'Ponto', ordem: 1, tipo: 'ponto', estilo: catalogo.camadas[0].estilo },
        { id: 11, nome: 'Recorte', ordem: 2, tipo: 'poligono', estilo: catalogo.camadas[0].estilo },
      ],
    };
    const dadosSelecao = {
      ...dados,
      features: [
        { type: 'Feature', id: 301, geometry: { type: 'Point', coordinates: [-48, -15] }, properties: { ...dados.features[0].properties, camada: 'Ponto', camada_id: 10, feicao_id: 301, atributo: 'ponto', valor: 'p' } },
        {
          type: 'Feature', id: 302,
          // Polígono em L: a quina do topo à esquerda (-48.02,-14.92) está na caixa envolvente, mas fora da área preenchida.
          // A quina fica à esquerda porque a atribuição do MapLibre agora fica no topo à direita (paridade com o Django, agrion-proprio.css:55).
          geometry: { type: 'Polygon', coordinates: [[[-48.1, -15.1], [-47.9, -15.1], [-47.9, -14.9], [-47.95, -14.9], [-47.95, -14.95], [-48.1, -14.95], [-48.1, -15.1]]] },
          properties: { ...dados.features[0].properties, camada: 'Recorte', camada_id: 11, feicao_id: 302, atributo: 'area', valor: 'a' },
        },
      ],
      alertas: [],
    };
    await instalarFixtures(page, { catalogo: catalogoSelecao, dados: dadosSelecao });
    await entrar(page);
    await ligarOlho(page.locator('#lista-camadas button[data-olho][data-camada-id="10"]'));
    await page.evaluate(() => document.getElementById('mapa').mapa.fitBounds([[-48.1, -15.1], [-47.9, -14.9]], { duration: 0, padding: 0 }));
    // Em 320 o balão "Centralizar na minha posição" cobre o centro da caixa (medido no trace): desloca a câmera para o ponto subir.
    await page.evaluate(() => { const m = document.getElementById('mapa').mapa; const h = m.getContainer().clientHeight; m.jumpTo({ center: [-48, -15], padding: { top: 0, right: 0, left: 0, bottom: h - 130 } }); });
    const ponto = await page.evaluate(() => { const p = document.getElementById('mapa').mapa.project([-48, -15]); return { x: p.x, y: p.y }; });
    // Na 320×568 o cabeçalho e a barra empurram o mapa para baixo da dobra: o mapa entra na tela antes de medir o clique.
    await page.locator('#mapa').scrollIntoViewIfNeeded();
    const caixaMapa = await page.locator('#mapa').boundingBox();
    await page.mouse.click(caixaMapa.x + ponto.x + 4, caixaMapa.y + ponto.y);
    await expect(page.locator('#ficha')).toBeVisible();
    await expect(page.locator('#ficha-itens')).toContainText('ponto');
    // Em tela estreita a folha aberta cobre o painel e o deixa inerte (mapa.js:422-424): fecha a folha antes de trocar a camada.
    if (page.viewportSize().width <= 768) await page.locator('#fechar-ficha').click();
    await desligarOlho(page.locator('#lista-camadas button[data-olho][data-camada-id="10"]'));
    await ligarOlho(page.locator('#lista-camadas button[data-olho][data-camada-id="11"]'));
    // Mesma busca de clicarNaFeicao: em 320 a página rola e o cabeçalho fixo cobre o topo do mapa (medido: HEADER.ag-topo em y 42).
    const fora = await acharPontoNoCanvas(page, [[-48.02, -14.92]]);
    await page.mouse.click(fora.x, fora.y);
    // Toque sem feição abre a folha com "Sem informação" (mapa.js:462-468, como o teste de consulta da folha): o polígono fora da forma não entra.
    await expect(page.locator('#ficha')).toBeVisible();
    await expect(page.locator('#ficha')).toContainText('Sem informação.');
    await expect(page.locator('#ficha dl')).toHaveCount(0);
  });

  test('sessão vencida no catálogo leva ao login com aviso e a fazenda como próximo passo', async ({ page }) => {
    await instalarFixtures(page);
    await entrar(page);
    // O servidor responde 302 para /entrar quando a sessão venceu; o fetch segue e recebe 200 com HTML de login.
    await page.route(`**${MAPA}/catalogo`, (route) => route.fulfill({ status: 302, headers: { Location: `/entrar?aviso=sessao_expirada&proximo=${encodeURIComponent(MAPA)}` } }));
    await page.route('**/entrar**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<p>login fixture</p>' }));
    await page.reload();
    await page.waitForURL(/\/entrar\?aviso=sessao_expirada/);
    const destino = new URL(page.url());
    expect(destino.pathname).toBe('/entrar');
    expect(destino.searchParams.get('aviso')).toBe('sessao_expirada');
    expect(destino.searchParams.get('proximo')).toBe(MAPA);
  });

  test('dois cliques no satélite enquanto a sessão é criada geram um único createSession', async ({ page }) => {
    await instalarFixtures(page, { catalogo: catalogoComGoogle });
    const pedidos = await instalarGoogle(page);
    // Segura a resposta de createSession: o segundo clique cai com a primeira ligação ainda em curso.
    let liberar;
    const bloqueio = new Promise((resolve) => { liberar = resolve; });
    let retidos = 0;
    await page.route('https://tile.googleapis.com/**/v1/createSession**', async (route) => {
      if (route.request().method() === 'OPTIONS') return route.fallback();
      retidos += 1;
      await bloqueio;
      return route.fallback();
    });
    await entrar(page);
    await page.locator('#fundo-google').click();
    await page.locator('#fundo-google').click();
    await expect.poll(() => retidos).toBe(1);
    // Dá tempo a um segundo createSession indevido de sair; com o código certo ele não sai.
    await page.waitForTimeout(1000);
    expect(retidos).toBe(1);
    liberar();
    await expect(page.locator('#mensagem-mapa')).toHaveText('Satélite ligado.');
    expect(pedidos.filter((url) => url.includes('/v1/createSession'))).toHaveLength(1);
  });

  test('falha ao montar o satélite limpa fonte e camada e a nova tentativa liga de verdade', async ({ page }) => {
    await instalarFixtures(page, { catalogo: catalogoComGoogle });
    await instalarGoogle(page);
    await entrar(page);
    // Falha uma vez só, ao adicionar a camada do satélite; a fonte já entrou nesse ponto.
    await page.evaluate(() => {
      const mapa = document.getElementById('mapa').mapa;
      const original = mapa.addLayer.bind(mapa);
      let falhou = false;
      mapa.addLayer = (camada, antes) => {
        if (!falhou && camada.id === 'fundo-online-tiles') {
          falhou = true;
          throw new Error('falha fixture');
        }
        return original(camada, antes);
      };
    });
    const estado = () => page.evaluate(() => {
      const mapa = document.getElementById('mapa').mapa;
      return { fonte: Boolean(mapa.getSource('fundo-online')), camada: Boolean(mapa.getLayer('fundo-online-tiles')) };
    });
    await page.locator('#fundo-google').click();
    await expect(page.locator('#mensagem-mapa')).toHaveText('Não foi possível ligar o satélite.');
    expect(await estado()).toEqual({ fonte: false, camada: false });
    await page.locator('#fundo-google').click();
    await expect(page.locator('#mensagem-mapa')).toHaveText('Satélite ligado.');
    expect(await estado()).toEqual({ fonte: true, camada: true });
  });

  // T6.2: a trilha é texto (Empresa / Fazenda, sem link); o nome da empresa vem do /escopo da sessão real.
  test('trilha mostra empresa e fazenda como texto, sem link', async ({ page }) => {
    await instalarFixtures(page);
    await entrar(page);
    const trilha = page.getByRole('navigation', { name: 'Você está em' });
    await expect(trilha).toContainText('Empresa Sintetica');
    await expect(trilha.getByRole('listitem').last()).toHaveText('Fazenda Fixture');
    await expect(trilha.getByRole('listitem').last()).toHaveAttribute('aria-current', 'page');
    await expect(trilha.locator('a')).toHaveCount(0);
  });

  // T6.1 (estilo inicial por tipo): a cor de preenchimento e de contorno sai do catálogo, não de cor fixa do código.
  test('estilo inicial da camada de polígono vem do catálogo (preenchimento e contorno)', async ({ page }) => {
    await instalarFixtures(page);
    await entrar(page);
    const cores = await page.evaluate(() => {
      const mapa = document.getElementById('mapa').mapa;
      return { preenchimento: mapa.getPaintProperty('camada-10', 'fill-color'), contorno: mapa.getPaintProperty('camada-10', 'fill-outline-color') };
    });
    expect(cores).toEqual({ preenchimento: '#438851', contorno: '#1f5d31' });
  });

  // T6.5: nome hostil vindo do servidor aparece literal no título e na trilha; nenhum diálogo, elemento ou atributo nasce dele.
  test('nome hostil da fazenda aparece como texto no título e na trilha, sem executar', async ({ page }) => {
    const hostil = '<img src=x onerror="alert(1)">Fazenda <b>X</b>';
    const disparos = [];
    page.on('dialog', (dialogo) => { disparos.push(dialogo.message()); void dialogo.dismiss(); });
    await instalarFixtures(page, { catalogo: { ...catalogo, fazenda: { ...catalogo.fazenda, nome: hostil } } });
    await entrar(page);
    await expect(page.locator('#titulo-fazenda')).toHaveText(hostil);
    await expect(page.getByRole('navigation', { name: 'Você está em' }).getByRole('listitem').last()).toHaveText(hostil);
    expect(await page.evaluate(() => document.querySelectorAll('img[src="x"], #titulo-fazenda b').length)).toBe(0);
    expect(disparos, 'diálogo de alerta disparado por texto do servidor').toEqual([]);
  });

  // Seletor de fundo sobre o botão Camadas (agrion-proprio.css, tela estreita): com o painel recolhido, o botão Camadas e o
  // seletor de fundo não podem se cobrir em 320×568. Sem a regra de `right` do seletor, o centro do seletor cai sobre o botão.
  test('seletor de fundo não cobre o botão Camadas nem a atribuição em 320×568', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    // Com fundo Google ligado o seletor (Neutro e Satélite) aparece; sem ele fica hidden e não cobre nada.
    await instalarFixtures(page, { catalogo: catalogoComGoogle });
    await instalarGoogle(page);
    await entrar(page);
    // Recolher pelo clique direto no DOM: o teste mede a geometria do cabeçalho do mapa, não a interceptação do toque.
    await page.locator('#recolher-camadas').evaluate((el) => el.click());
    const reabrir = page.locator('#reabrir-camadas');
    const fundo = page.locator('.ag-mapa-fundo-seletor');
    await expect(reabrir).toBeVisible();
    await expect(fundo).toBeVisible();
    // O seletor de fundo tem top calc(+52px) em agrion-proprio.css: 44 px do botão Camadas mais 8 de folga (medido em 320×568).
    const a = await reabrir.boundingBox();
    const b = await fundo.boundingBox();
    const separados = a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
    expect(separados, `Camadas ${JSON.stringify(a)} e fundo ${JSON.stringify(b)} não podem se cobrir`).toBe(true);
    // Com satélite ligado o crédito do fundo (#credito-fundo) aparece e não pode cobrir o seletor de fundo.
    await page.locator('#fundo-google').click();
    await expect(page.locator('#mensagem-mapa')).toHaveText('Satélite ligado.');
    await expect(page.locator('#credito-fundo')).toContainText('Imagens fixture');
    const credito = await page.locator('#credito-fundo').boundingBox();
    const fundoLigado = await fundo.boundingBox();
    const cobreCredito = !(credito.x + credito.width <= fundoLigado.x || fundoLigado.x + fundoLigado.width <= credito.x || credito.y + credito.height <= fundoLigado.y || fundoLigado.y + fundoLigado.height <= credito.y);
    expect(cobreCredito, `crédito ${JSON.stringify(credito)} e fundo ${JSON.stringify(fundoLigado)} não podem se cobrir`).toBe(false);
    // Botão de atribuição do MapLibre (24 px, WCAG 2.5.8): o seletor de fundo não pode cobri-lo em 320×568 (axe target-size).
    const atribuicao = await page.locator('.maplibregl-ctrl-attrib-button').boundingBox();
    const seletorComSatelite = await fundo.boundingBox();
    const cobreAtribuicao = !(atribuicao.x + atribuicao.width <= seletorComSatelite.x || seletorComSatelite.x + seletorComSatelite.width <= atribuicao.x || atribuicao.y + atribuicao.height <= seletorComSatelite.y || seletorComSatelite.y + seletorComSatelite.height <= atribuicao.y);
    expect(cobreAtribuicao, `atribuição ${JSON.stringify(atribuicao)} e fundo ${JSON.stringify(seletorComSatelite)} não podem se cobrir`).toBe(false);
  });

  // Atribuição do MapLibre (Django: agrion-proprio.css:55, `.regiao-mapa .maplibregl-ctrl-bottom-right`): em 320×568 sai do canto
  // de baixo e fica no topo do mapa, fora do painel de Camadas e da folha da ficha. Sem a classe regiao-mapa no quadro, a regra não casa.
  test('atribuição fica no topo do mapa em 320×568, fora do painel de Camadas e da ficha', async ({ page }) => {
    const sobrepoe = (a, b) => !(a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y);
    await page.setViewportSize({ width: 320, height: 568 });
    await instalarFixtures(page, { dados: { ...dados, alertas: [] } });
    await entrar(page);
    const mapa = await page.locator('#mapa').boundingBox();
    const atribuicao = await page.locator('.maplibregl-ctrl-attrib-button').boundingBox();
    expect(atribuicao.y, `atribuição ${JSON.stringify(atribuicao)} fora do topo do mapa ${JSON.stringify(mapa)}`).toBeLessThan(mapa.y + mapa.height * 0.25);
    expect(sobrepoe(atribuicao, await page.locator('.ag-camadas').boundingBox()), 'atribuição coberta pelo painel de Camadas').toBe(false);
    await ligarOlho(page.locator('#lista-camadas button[data-olho]').first());
    await clicarNaAreaLivre(page);
    await expect(page.locator('#ficha')).toBeVisible();
    // A página rola ao abrir a folha: a posição da atribuição é medida de novo, não a de antes da ficha (senão a comparação é com coordenadas velhas).
    const atribuicaoComFicha = await page.locator('.maplibregl-ctrl-attrib-button').boundingBox();
    expect(sobrepoe(atribuicaoComFicha, await page.locator('#ficha').boundingBox()), 'atribuição coberta pela folha da ficha').toBe(false);
  });

  // Controle de opacidade: label.ag-camada-opacidade vem com hidden quando a camada está desligada. A regra `#lista-camadas label`
  // (display:flex) não pode anular o hidden. Mutação: sem `.ag-camada-opacidade[hidden]` o rótulo aparece com a camada desligada.
  test('controle de opacidade some com a camada desligada e aparece ao ligar', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 720 });
    await instalarFixtures(page, {});
    await entrar(page);
    const rotulo = page.locator('#lista-camadas .ag-camada-opacidade').first();
    await expect(rotulo).toBeHidden();
    expect(await rotulo.evaluate((el) => getComputedStyle(el).display)).toBe('none');
    await ligarOlho(page.locator('#lista-camadas button[data-olho]').first());
    await expect(rotulo).toBeVisible();
    expect(await rotulo.evaluate((el) => getComputedStyle(el).display)).toBe('flex');
  });

  // T6.2 (telas.md §4, abaixo de 48 rem): a ficha vira folha até a base; "Fechar ficha" e Esc devolvem o painel.
  // A ficha é absolute nos dois tamanhos (.ag-mapa-flutuante). A folha se distingue pela geometria: ocupa quase toda a
  // largura do mapa; acima de 48 rem é um painel à direita. Esc só fecha a folha.
  test('ficha vira folha abaixo de 48 rem, fecha pelo botão e pelo Esc; acima é painel à direita', async ({ page }) => {
    const dadosSemAlertas = { ...dados, alertas: [] };
    await instalarFixtures(page, { dados: dadosSemAlertas });
    await page.setViewportSize({ width: 320, height: 568 });
    await entrar(page);
    await ligarOlho(page.locator('#lista-camadas button[data-olho]').first());
    await clicarNaAreaLivre(page);
    const ficha = page.locator('#ficha');
    await expect(ficha).toBeVisible();
    // Referência é o mapa, não a janela: a folha começa a 25% da altura do mapa e vai até a base dele (agrion-proprio.css:43).
    const folha = await ficha.boundingBox();
    const mapa = await page.locator('#mapa').boundingBox();
    expect(Math.abs(folha.y + folha.height - (mapa.y + mapa.height)), 'a folha chega à base do mapa').toBeLessThanOrEqual(1);
    expect(Math.abs(folha.y - (mapa.y + mapa.height * 0.25)), 'a folha começa a 25% da altura do mapa').toBeLessThanOrEqual(1);
    expect(folha.width, 'a folha ocupa quase toda a largura do mapa').toBeGreaterThanOrEqual(mapa.width * 0.9);
    await page.locator('#fechar-ficha').click();
    await expect(ficha).toBeHidden();
    await clicarNaAreaLivre(page);
    await expect(ficha).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(ficha).toBeHidden();
    await page.setViewportSize({ width: 1280, height: 720 });
    await clicarNaAreaLivre(page);
    await expect(ficha).toBeVisible();
    const painel = await ficha.boundingBox();
    const mapaLargo = await page.locator('#mapa').boundingBox();
    expect(painel.width, 'acima de 48 rem a ficha é um painel, não a folha').toBeLessThan(mapaLargo.width * 0.9);
    expect(painel.x, 'acima de 48 rem a ficha fica à direita').toBeGreaterThan(mapaLargo.x + mapaLargo.width / 2);
    await page.keyboard.press('Escape');
    await expect(ficha, 'Esc não fecha a ficha acima de 48 rem').toBeVisible();
  });

  for (const viewport of [{ width: 1280, height: 720 }, { width: 320, height: 568 }]) {
    test(`responde em ${viewport.width}x${viewport.height}`, async ({ page }) => {
      await instalarFixtures(page);
      await page.setViewportSize(viewport);
      await entrar(page);
      await expect(page.locator('#mapa')).toBeVisible();
      await expect(page.locator('#lista-camadas')).toBeVisible();
      const cabe = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
      expect(cabe, 'a página rola na horizontal').toBe(true);
    });
  }
});

// Consulta da folha (mapa.js:456-469, :267-269 e :576): toque sem feição, fechar, Esc e camada, em 320 e 1280 (projetos do Playwright).
test.describe('consulta da folha no mapa', () => {
  test('toque sem feição abre a folha com a coordenada e Sem informação', async ({ page }) => {
    await instalarFixtures(page);
    await entrar(page);
    await clicarNaAreaLivre(page);
    await expect(page.locator('#ficha')).toBeVisible();
    await expect(page.locator('[data-coordenadas-consulta]')).toContainText('Latitude');
    await expect(page.locator('#ficha')).toContainText('Sem informação.');
  });

  test('Fechar esconde a folha da consulta', async ({ page }) => {
    await instalarFixtures(page);
    await entrar(page);
    await clicarNaAreaLivre(page);
    await page.locator('#fechar-ficha').click();
    await expect(page.locator('#ficha')).toBeHidden();
  });

  test('Esc fecha a folha só em tela estreita (mapa.js:576)', async ({ page }) => {
    await instalarFixtures(page);
    await entrar(page);
    await clicarNaAreaLivre(page);
    await page.keyboard.press('Escape');
    if ((page.viewportSize()?.width ?? 1280) <= 768) await expect(page.locator('#ficha')).toBeHidden();
    else await expect(page.locator('#ficha')).toBeVisible();
  });

  // mapa.js:422-424: painel de camadas e controles ficam inertes só com a folha aberta em tela estreita (até 48 rem).
  test('painel e controles inertes só com a folha aberta em tela estreita', async ({ page }) => {
    await instalarFixtures(page);
    await entrar(page);
    const estreita = page.viewportSize().width <= 768;
    await expect(page.locator('.ag-camadas')).toHaveJSProperty('inert', false);
    await clicarNaAreaLivre(page);
    await expect(page.locator('#ficha')).toBeVisible();
    await expect(page.locator('.ag-camadas')).toHaveJSProperty('inert', estreita);
    await expect(page.locator('.ag-mapa-controles')).toHaveJSProperty('inert', estreita);
    await page.locator('#fechar-ficha').click();
    await expect(page.locator('.ag-camadas')).toHaveJSProperty('inert', false);
    await expect(page.locator('.ag-mapa-controles')).toHaveJSProperty('inert', false);
  });

  test('ligar ou desligar uma camada limpa a consulta aberta', async ({ page }) => {
    await instalarFixtures(page);
    await entrar(page);
    await clicarNaAreaLivre(page);
    await expect(page.locator('#ficha')).toBeVisible();
    if (page.viewportSize().width <= 768) {
      // Em tela estreita a folha torna o painel inerte (mapa.js:422-424): o toque na camada não chega a ele enquanto a folha está aberta.
      await expect(page.locator('.ag-camadas')).toHaveJSProperty('inert', true);
      await page.locator('#fechar-ficha').click();
      await expect(page.locator('.ag-camadas')).toHaveJSProperty('inert', false);
      return;
    }
    await page.locator('#lista-camadas button[data-olho]').first().click();
    await expect(page.locator('#ficha')).toBeHidden();
  });
});

// Falhas de abertura do mapa (paridade com o Django): sem WebGL o motor não sobe, e o aviso aparece em vez do mapa;
// camadas que não chegam no prazo de 15 s mostram a falha, não "Carregando…" para sempre. Login sem esperar "Mapa pronto.".
async function irAoMapaSemEsperar(page) {
  await page.goto(new URL(MAPA, base).toString());
  if (await page.locator('#cpf').count()) {
    await page.waitForLoadState('networkidle');
    await page.locator('#cpf').fill(CPF);
    await page.locator('#senha').fill(SENHA);
    await page.locator('form button').click();
  }
  await page.waitForURL((url) => url.pathname === MAPA && !url.search && !url.hash);
}

test.describe('Falhas de abertura do mapa (paridade Django: mapa.js erro fatal e prazo)', () => {
  test('sem WebGL o aviso "Não foi possível abrir o mapa neste navegador." aparece e o mapa não sobe', async ({ page }) => {
    // Bloqueia só os contextos WebGL: o MapLibre não consegue criar o motor e lança na construção (caminho infeliz do navegador).
    await page.addInitScript(() => {
      const original = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (tipo, ...resto) {
        if (/webgl/.test(String(tipo))) return null;
        return original.call(this, tipo, ...resto);
      };
    });
    await instalarFixtures(page);
    await irAoMapaSemEsperar(page);
    await expect(page.locator('#status-mapa')).toHaveText('Não foi possível abrir o mapa neste navegador.');
    await expect(page.locator('#aviso-mapa-indisponivel')).toContainText('Não foi possível abrir o mapa neste navegador.');
    await expect(page.locator('#mapa canvas')).toHaveCount(0);
  });

  test('camadas que não chegam no prazo mostram "Não foi possível carregar as camadas." e não ficam em carregando', async ({ page }) => {
    await page.clock.install();
    // O pedido de camadas nunca responde: só o prazo de 15 s (TEMPO_LIMITE_CAMADAS_MS) pode encerrar a espera.
    await page.route(`**${MAPA}/catalogo`, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(catalogo) }));
    // O relógio do prazo só começa quando o pedido sai: espera o pedido chegar ao servidor de fixture antes de avançar.
    let chegouAoPedido;
    const pedidoChegou = new Promise((resolve) => { chegouAoPedido = resolve; });
    await page.route(`**${MAPA}/camadas.geojson`, () => { chegouAoPedido(); return new Promise(() => {}); });
    await irAoMapaSemEsperar(page);
    await expect(page.locator('#status-mapa')).toHaveText('Mapa carregando.');
    await pedidoChegou;
    // `install()` só instala os relógios falsos: o tempo continua correndo e os prazos disparam sozinhos (doc de clock.install
    // e de clock.pauseAt, playwright-core 1.64.1). `pauseAt` congela o tempo em E, depois de o prazo armar em A (A <= E).
    // Alvo no passado recusa ("Cannot fast-forward to the past", medido), então o alvo é 500 ms à frente de E.
    // Com a folga de 500 ms, o passo de 12 s fica dentro do prazo enquanto E - A < 2,5 s; o passo de 3 s depois dispara o
    // prazo sempre, porque P >= A. Antes o passo era de 14 s + 1 s, e um atraso de 500 ms entre armar e pausar disparava
    // o prazo cedo (CodeRabbit, PR 217, 2026-12-26).
    await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 500);
    await page.clock.runFor(12000);
    await expect(page.locator('#status-mapa')).toHaveText('Mapa carregando.');
    await page.clock.runFor(3000);
    await expect(page.locator('#status-mapa')).toHaveText('Não foi possível carregar as camadas.');
    await expect(page.locator('#estado-camadas-mapa')).toBeVisible();
    await expect(page.locator('#estado-camadas-mapa')).toHaveText('Não foi possível carregar as camadas.');
    await expect(page.locator('#lista-camadas button[data-olho]')).toHaveCount(0);
  });

  test('o status do mapa não aparece na tela (leitor de tela só), como no Django', async ({ page }) => {
    await instalarFixtures(page);
    await entrar(page);
    // Fora da tela: caixa de 1 px ou menos e sem texto visível. O texto continua no DOM para o leitor de tela.
    const caixa = await page.locator('#status-mapa').boundingBox();
    expect(caixa.width).toBeLessThanOrEqual(1);
    expect(caixa.height).toBeLessThanOrEqual(1);
    await expect(page.locator('#status-mapa')).toHaveText('Mapa pronto.');
  });
});
