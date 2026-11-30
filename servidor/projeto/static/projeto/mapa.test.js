// Adaptador do mapa (004 R15, T1.7): lógica pura, sem MapLibre nem DOM. O MapLibre real roda em `navegador/mapa.spec.js`.
const test = require('node:test');
const assert = require('node:assert/strict');

test('importar o módulo no Node não carrega o MapLibre nem exige DOM', async () => {
  const mapa = await import('./mapa.js');
  for (const nome of ['CENTRO_INICIAL', 'ZOOM_INICIAL', 'criarMapa', 'esconderAviso', 'montarEstilo', 'mostrarErro', 'moverNaOrdem', 'ordenarConsulta', 'pedirPosicao', 'antesDaPrimeiraCamada']) {
    assert.ok(nome in mapa, nome);
  }
});

test('o estilo é o fundo abaixo de tudo, na versão 8 da especificação', async () => {
  const { montarEstilo } = await import('./mapa.js');
  const { fundo } = await import('./fundo-neutro.js');
  assert.deepEqual(montarEstilo(fundo()), { version: 8, sources: {}, layers: fundo().camadas });
});

test('aceita qualquer fundo com a forma {fontes, camadas}, não só o neutro', async () => {
  const { montarEstilo } = await import('./mapa.js');
  const outro = { fontes: { x: { type: 'raster', tiles: ['t'] } }, camadas: [{ id: 'x', type: 'raster', source: 'x' }] };
  const estilo = montarEstilo(outro);
  assert.deepEqual(Object.keys(estilo.sources), ['x']);
  assert.equal(estilo.layers[0].id, 'x');
});

test('fundo fora da forma é erro, não mapa em branco', async () => {
  const { montarEstilo } = await import('./mapa.js');
  for (const ruim of [undefined, null, {}, { fontes: {} }, { fontes: null, camadas: [] }, { fontes: {}, camadas: 'x' }, { fontes: {}, camadas: {} }]) {
    assert.throws(() => montarEstilo(ruim), /fora da forma/);
  }
});

test('criarMapa entrega ao motor o elemento, o estilo e o centro em Porto Nacional (TO)', async () => {
  const { criarMapa, CENTRO_INICIAL, ZOOM_INICIAL } = await import('./mapa.js');
  const { fundo } = await import('./fundo-neutro.js');
  let recebido;
  class Falso { constructor(opcoes) { recebido = opcoes; } }
  const elemento = {};
  criarMapa({ Map: Falso }, elemento, fundo());
  assert.equal(recebido.container, elemento);
  assert.equal(recebido.style.version, 8);
  assert.deepEqual(recebido.center, CENTRO_INICIAL);
  assert.equal(recebido.zoom, ZOOM_INICIAL);
  assert.deepEqual(CENTRO_INICIAL, [-48.30, -10.75]);
});

test('mostrarErro marca o mapa e revela o aviso da região; sem aviso, só marca', async () => {
  const { mostrarErro } = await import('./mapa.js');
  const aviso = { hidden: true };
  const elemento = { dataset: {}, parentElement: { querySelector: (seletor) => (seletor === '[data-mapa-aviso]' ? aviso : null) } };
  mostrarErro(elemento);
  assert.equal(elemento.dataset.mapaErro, 'sim');
  assert.equal(aviso.hidden, false);
  const sozinho = { dataset: {}, parentElement: null };
  mostrarErro(sozinho);
  assert.equal(sozinho.dataset.mapaErro, 'sim');
});

test('esconderAviso some com o aviso e mostrarErro o traz de volta; sem aviso nenhum dos dois quebra', async () => {
  const { esconderAviso, mostrarErro } = await import('./mapa.js');
  const caixa = { hidden: false };
  const elemento = { dataset: {}, parentElement: { querySelector: () => caixa } };
  esconderAviso(elemento);
  assert.equal(caixa.hidden, true);
  mostrarErro(elemento);
  assert.equal(caixa.hidden, false);
  esconderAviso({ dataset: {}, parentElement: null });
});

// ---- Fase 2: camadas, ordem, transparência, consulta e posição ------------------------------------------------------

const FICHA = { atributo: 'a', valor: 'v', unidade: 'u', fonte: 'f', data: 'd', situacao: 's', ressalva: 'r', origem: 'o', metodo: 'm' };
const feicao = (id, camada_id, extra = {}) => ({ type: 'Feature', id, geometry: { type: 'Polygon', coordinates: [[[1, 2], [3, 2], [3, 4], [1, 2]]] }, properties: { ...FICHA, camada_id, camada: camada_id.toUpperCase(), cor: '--c', grupo: 'G', ...extra } });

test('validarColecao aceita FeatureCollection e recusa o que foge da forma', async () => {
  const { validarColecao } = await import('./mapa.js');
  const boa = { type: 'FeatureCollection', features: [feicao(1, 'a')] };
  assert.equal(validarColecao(boa), boa);
  for (const ruim of [null, 'x', {}, { type: 'FeatureCollection' }, { type: 'Feature', features: [] },
    { type: 'FeatureCollection', features: [{ properties: null }] },
    { type: 'FeatureCollection', features: [{ properties: { camada_id: 'a', camada: 'A' } }] }]) {
    assert.throws(() => validarColecao(ruim), /fora da forma|sem camada_id/);
  }
});

test('a ficha da consulta tem os dez campos do contrato: a unidade é um deles', async () => {
  const { CAMPOS_DA_FICHA } = await import('./mapa.js');
  assert.deepEqual(CAMPOS_DA_FICHA, ['camada', 'atributo', 'valor', 'unidade', 'fonte', 'data', 'situacao', 'ressalva', 'origem', 'metodo']);
});

test('validarColecao confere a geometria e todos os campos que a ficha mostra', async () => {
  const { validarColecao, CAMPOS_DA_FICHA } = await import('./mapa.js');
  const com = (mudar) => { const f = feicao(1, 'a'); mudar(f); return { type: 'FeatureCollection', features: [f] }; };
  assert.throws(() => validarColecao(com((f) => { delete f.geometry; })), /geometria válida/);
  assert.throws(() => validarColecao(com((f) => { f.geometry = { type: 'GeometryCollection', geometries: [] }; })), /geometria válida/); // tipo fora da lista
  assert.throws(() => validarColecao(com((f) => { f.geometry.coordinates = []; })), /geometria válida/);
  assert.throws(() => validarColecao(com((f) => { f.geometry.coordinates = [[[1, 2], [3, 4]]]; })), /geometria válida/); // anel curto
  assert.throws(() => validarColecao(com((f) => { f.geometry.coordinates[0][0] = [999, 2]; })), /geometria válida/); // fora de WGS 84
  assert.throws(() => validarColecao(com((f) => { f.geometry.coordinates[0][1] = ['3', 2]; })), /geometria válida/); // texto no lugar de número
  for (const campo of CAMPOS_DA_FICHA) {
    assert.throws(() => validarColecao(com((f) => { delete f.properties[campo]; })), new RegExp(`campo ${campo}`));
    assert.throws(() => validarColecao(com((f) => { f.properties[campo] = 3; })), new RegExp(`campo ${campo}`)); // número no lugar de texto
  }
  assert.doesNotThrow(() => validarColecao(com(() => {})));
});

test('camadasDaColecao lista cada camada uma vez, na ordem em que aparece', async () => {
  const { camadasDaColecao } = await import('./mapa.js');
  const lista = camadasDaColecao({ features: [feicao(1, 'b'), feicao(2, 'a'), feicao(3, 'b')] });
  assert.deepEqual(lista.map((c) => c.id), ['b', 'a']);
  assert.equal(lista[0].nome, 'B');
});

test('o grupo do painel vem da feição, por camada: sem grupo a feição é recusada, nunca vira grupo inventado', async () => {
  const { validarColecao, camadasDaColecao } = await import('./mapa.js');
  const semGrupo = { type: 'FeatureCollection', features: [feicao(1, 'a', { grupo: undefined })] };
  assert.throws(() => validarColecao(semGrupo), /sem camada_id, camada, cor ou grupo/);
  const grupos = camadasDaColecao({ features: [feicao(1, 'a', { grupo: 'Divisão' }), feicao(2, 'b', { grupo: 'Infraestrutura' })] });
  assert.deepEqual(grupos.map((c) => c.grupo), ['Divisão', 'Infraestrutura']);
});

test('os traços de talhão e de pivô são tokens da paleta (talhão com 45% no preenchimento); grupo fora deles usa a cor da camada', async () => {
  const { TRACO_POR_GRUPO } = await import('./mapa.js');
  assert.deepEqual(TRACO_POR_GRUPO.Divisão, { preenchimento: '--mapa-talhao-preenchimento', linha: '--mapa-talhao-linha', larguraLinha: 1.5, fator: 0.45 });
  assert.deepEqual(TRACO_POR_GRUPO.Infraestrutura, { preenchimento: '--mapa-pivo-preenchimento', linha: '--mapa-pivo-linha', larguraLinha: 2, fator: 1 });
  assert.equal(TRACO_POR_GRUPO.Ambiental, undefined); // negativo: sem entrada, a cor da camada decide
  for (const traco of Object.values(TRACO_POR_GRUPO)) {
    assert.match(traco.preenchimento, /^--mapa-/);
    assert.match(traco.linha, /^--mapa-/);
  }
});

// Achado do CodeRabbit (mapa.js, TRACO_POR_GRUPO): grupo hostil que é propriedade herdada do Object não pode virar traço.
test('o traço do grupo é só o próprio da lista: nome herdado do Object (constructor, __proto__, toString) cai na cor da camada', async () => {
  const { tracoDoGrupo } = await import('./mapa.js');
  assert.equal(tracoDoGrupo('Divisão').larguraLinha, 1.5);
  for (const grupo of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) assert.equal(tracoDoGrupo(grupo), undefined, grupo);
  assert.equal(tracoDoGrupo(undefined), undefined); // ausente: sem traço, a cor da camada
  assert.equal(tracoDoGrupo(''), undefined);
});

test('o controle é opacidade em porcentagem (0 a 100), presa entre 0 e 1 no motor; o inicial é 60 e a ortofoto nasce em 100', async () => {
  const { opacidadeDe, OPACIDADE_INICIAL, OPACIDADE_ORTOFOTO } = await import('./mapa.js');
  assert.equal(opacidadeDe(0), 0);
  assert.equal(opacidadeDe(60), 0.6);
  assert.equal(opacidadeDe(100), 1);
  assert.equal(opacidadeDe(150), 1); // acima do limite, presa em 1
  assert.equal(opacidadeDe(-10), 0); // abaixo do limite, presa em 0
  assert.equal(opacidadeDe('x'), 0); // valor que não é número não vira opacidade inventada
  assert.equal(OPACIDADE_INICIAL, 60);
  assert.equal(OPACIDADE_ORTOFOTO, 100);
});

test('a cor de camada da web sai da paleta: o número N de --cor-camada-provisoria-N, e nome fora dela não ganha cor', async () => {
  const { corDaCamada } = await import('./mapa.js');
  assert.equal(corDaCamada('--cor-camada-provisoria-1'), '1');
  assert.equal(corDaCamada('--cor-camada-provisoria-4'), '4');
  assert.equal(corDaCamada('--cor-camada-provisoria-7'), null); // fora da paleta de 6
  assert.equal(corDaCamada('--c'), null);
  assert.equal(corDaCamada(undefined), null);
});

test('o detalhe da camada conta as feições do tipo e não afirma vigência', async () => {
  const { detalheDaCamada } = await import('./mapa.js');
  const poligono = (situacao) => ({ geometry: { type: 'Polygon' }, properties: { situacao } });
  const linha = { geometry: { type: 'LineString' }, properties: { situacao: 'em análise' } };
  assert.equal(detalheDaCamada([poligono('vigente'), poligono('vigente')]), '2 polígonos');
  assert.equal(detalheDaCamada([poligono('em análise')]), '1 polígono · em análise');
  assert.equal(detalheDaCamada([poligono('vigente'), poligono('substituída')]), '2 polígonos · substituída');
  assert.equal(detalheDaCamada([linha, linha]), '2 linhas · em análise');
  assert.equal(detalheDaCamada([{ geometry: { type: 'Tipo novo' }, properties: { situacao: 'vigente' } }]), '1 feição');
  // Regressão (telas.md §4): a API manda "Vigente" capitalizada, e o filtro antigo (minúsculo) deixava o rótulo passar.
  assert.equal(detalheDaCamada([poligono('Vigente'), poligono('Vigente')]), '2 polígonos');
  assert.equal(detalheDaCamada([poligono('Vigente'), poligono('Substituída')]), '2 polígonos · Substituída'); // negativo: só vigente sai
});

test('o desenho vai de baixo para cima e o contorno fica logo acima do preenchimento', async () => {
  const { ordemDeDesenho } = await import('./mapa.js');
  assert.deepEqual(ordemDeDesenho(['a', 'b']), ['b-preenchimento', 'b-contorno', 'b-linhas', 'b-pontos', 'a-preenchimento', 'a-contorno', 'a-linhas', 'a-pontos']);
  assert.deepEqual(ordemDeDesenho([]), []);
});

test('mover sobe e desce uma posição, e nas pontas não muda nem altera a lista original', async () => {
  const { moverNaOrdem } = await import('./mapa.js');
  const ordem = ['a', 'b', 'c'];
  assert.deepEqual(moverNaOrdem(ordem, 'c', -1), ['a', 'c', 'b']);
  assert.deepEqual(moverNaOrdem(ordem, 'a', 1), ['b', 'a', 'c']);
  assert.deepEqual(moverNaOrdem(ordem, 'a', -1), ['a', 'b', 'c']);
  assert.deepEqual(moverNaOrdem(ordem, 'c', 1), ['a', 'b', 'c']);
  assert.deepEqual(moverNaOrdem(ordem, 'x', 1), ['a', 'b', 'c']);
  assert.deepEqual(ordem, ['a', 'b', 'c']);
});

test('ligadasNaOrdem mantém a ordem de desenho e some com as desligadas', async () => {
  const { ligadasNaOrdem } = await import('./mapa.js');
  assert.deepEqual(ligadasNaOrdem(['a', 'b', 'c'], new Set(['c', 'a'])), ['a', 'c']);
});

test('a consulta ordena pela ordem de desenho do código, não pela do motor, e tira feição repetida', async () => {
  const { ordenarConsulta } = await import('./mapa.js');
  const achadas = [feicao(5, 'c'), feicao(1, 'a'), feicao(3, 'b'), feicao(1, 'a')];
  assert.deepEqual(ordenarConsulta(achadas, ['a', 'b', 'c']).map((f) => f.id), [1, 3, 5]);
  assert.deepEqual(ordenarConsulta(achadas, ['c', 'a']).map((f) => f.id), [5, 1]); // b desligada não entra
});

test('limites cobrem todos os vértices', async () => {
  const { limitesDaColecao } = await import('./mapa.js');
  assert.deepEqual(limitesDaColecao({ features: [feicao(1, 'a')] }), [[1, 2], [3, 4]]);
});

test('o estado da região vem do status: sem alcance é sem permissão, falha é erro, vazio é sem informação', async () => {
  const { estadoDaResposta } = await import('./mapa.js');
  assert.equal(estadoDaResposta(404), 'sem_permissao');
  assert.equal(estadoDaResposta(403), 'sem_permissao');
  assert.equal(estadoDaResposta(500), 'erro');
  assert.equal(estadoDaResposta(302), 'erro');
  assert.equal(estadoDaResposta(200, 0), 'sem_informacao');
  assert.equal(estadoDaResposta(200, 3), 'pronto');
});

test('coordenada sai com vírgula e cinco casas', async () => {
  const { formatarCoordenada } = await import('./mapa.js');
  assert.equal(formatarCoordenada(0.3), '0,30000');
});

test('posição: ok centraliza, negada e esgotada mostram a mensagem, e a falta de API desabilita', async () => {
  const { pedirPosicao, geolocalizacaoDisponivel, mensagemDeErroDePosicao } = await import('./mapa.js');
  const falsa = (resultado) => ({ getCurrentPosition: (ok, erro) => (resultado.code ? erro(resultado) : ok(resultado)) });
  let centro;
  pedirPosicao(falsa({ coords: { longitude: 0.31, latitude: 0.32 } }), (c) => { centro = c; }, () => assert.fail());
  assert.deepEqual(centro, [0.31, 0.32]);
  const mensagens = [];
  for (const code of [1, 2, 3]) pedirPosicao(falsa({ code }), () => assert.fail(), (m) => mensagens.push(m));
  assert.match(mensagens[0], /negada/);
  assert.match(mensagens[1], /Não foi possível/);
  assert.match(mensagens[2], /Tempo esgotado/);
  assert.equal(mensagemDeErroDePosicao(undefined), mensagens[1]);
  assert.equal(geolocalizacaoDisponivel({ isSecureContext: true, navigator: { geolocation: {} } }), true);
  assert.equal(geolocalizacaoDisponivel({ isSecureContext: false, navigator: { geolocation: {} } }), false);
  assert.equal(geolocalizacaoDisponivel({ isSecureContext: true, navigator: {} }), false);
});

test('antesDaPrimeiraCamada: o satélite entra logo abaixo da camada mais baixa do produto, nunca por cima delas', async () => {
  const { antesDaPrimeiraCamada } = await import('./mapa.js');
  const estilo = [{ id: 'fundo-neutro' }, { id: 'camada-a-preenchimento' }, { id: 'camada-a-contorno' }];
  assert.equal(antesDaPrimeiraCamada(estilo), 'camada-a-preenchimento');
  assert.equal(antesDaPrimeiraCamada([{ id: 'fundo-neutro' }]), undefined); // sem camada do produto: vai para o topo
  assert.equal(antesDaPrimeiraCamada([]), undefined);
});

test('motivoParaDesligar: sem status, 401, 403, 429 e 5xx derrubam o satélite; 404 e 400 só avisam', async () => {
  const { motivoParaDesligar } = await import('./mapa.js');
  assert.equal(motivoParaDesligar(401), 'sessao');
  for (const s of [undefined, 0, 403, 429, 500, 503]) assert.equal(motivoParaDesligar(s), 'servico', String(s));
  for (const s of [400, 404]) assert.equal(motivoParaDesligar(s), 'parcial', String(s)); // 404: o provedor não tem imagem ali
});

test('aviso do fundo só para tile de fonte do fundo online, não de camada própria nem erro sem tile', async () => {
  const { erroDeTileDoFundo } = await import('./mapa.js');
  const fontes = { 'fundo-online': {} };
  assert.equal(erroDeTileDoFundo({ tile: {}, sourceId: 'fundo-online' }, fontes), true);
  assert.equal(erroDeTileDoFundo({ tile: {}, sourceId: 'camada-a' }, fontes), false);
  assert.equal(erroDeTileDoFundo({ sourceId: 'fundo-online' }, fontes), false);
  assert.equal(erroDeTileDoFundo({ tile: {}, sourceId: 'fundo-online' }, undefined), false);
  assert.equal(erroDeTileDoFundo(undefined, fontes), false);
});

test('comPrazo: devolve o valor a tempo e rejeita quando a promessa trava', async () => {
  const { comPrazo } = await import('./mapa.js');
  assert.equal(await comPrazo(Promise.resolve('ok'), 1000), 'ok');
  await assert.rejects(comPrazo(new Promise(() => {}), 20), /prazo do fundo/);
  await assert.rejects(comPrazo(Promise.reject(new Error('falhou')), 1000), /falhou/); // erro da própria promessa passa
});

test('erro de tile não é fatal; erro do motor sem tile é', async () => {
  const { erroDoMapaEhFatal } = await import('./mapa.js');
  assert.equal(erroDoMapaEhFatal({ tile: {}, sourceId: 'fundo-online' }), false);
  assert.equal(erroDoMapaEhFatal({ error: new Error('x') }), true);
  assert.equal(erroDoMapaEhFatal(undefined), true);
});

test('A10: o adaptador do mapa não conhece o provedor do fundo (só o módulo do fundo online cita o nome)', () => {
  const texto = require('node:fs').readFileSync(require('node:path').join(__dirname, 'mapa.js'), 'utf8');
  assert.doesNotMatch(texto, /google/i);
});

// ---- Ortofoto do pacote como camada (004b R8, A7) -------------------------------------------------------------------

test('a ortofoto tem um só id de desenho e as camadas do produto seguem com preenchimento e contorno', async () => {
  const { idsDeDesenho } = await import('./mapa.js');
  const { ID_ORTOFOTO } = await import('./fundo-aberto.js');
  assert.deepEqual(idsDeDesenho(ID_ORTOFOTO), { imagem: ID_ORTOFOTO });
  assert.deepEqual(idsDeDesenho('camada-a'), { preenchimento: 'camada-a-preenchimento', contorno: 'camada-a-contorno', linhas: 'camada-a-linhas', pontos: 'camada-a-pontos' });
});

test('na ordem de desenho a ortofoto ocupa uma posição e respeita subir e descer como qualquer camada', async () => {
  const { ordemDeDesenho, moverNaOrdem } = await import('./mapa.js');
  const ordem = ['camada-a', 'camada-ortofoto'];
  assert.deepEqual(ordemDeDesenho(ordem), ['camada-ortofoto', 'camada-a-preenchimento', 'camada-a-contorno', 'camada-a-linhas', 'camada-a-pontos']);
  assert.deepEqual(ordemDeDesenho(moverNaOrdem(ordem, 'camada-ortofoto', -1)), ['camada-a-preenchimento', 'camada-a-contorno', 'camada-a-linhas', 'camada-a-pontos', 'camada-ortofoto']);
});

test('o nome da ortofoto leva a data de captura em dia/mês/ano, e sem data fica só o nome', async () => {
  const { nomeDaOrtofoto } = await import('./mapa.js');
  assert.equal(nomeDaOrtofoto({ capturadaEm: '2026-01-15' }), 'Ortofoto (captura em 15/01/2026)');
  assert.equal(nomeDaOrtofoto({ capturadaEm: '' }), 'Ortofoto');
});

// ---- Geometria por tipo (ponto, linha e polígono): feliz e infeliz; a forma de cada tipo é a do GeoJSON --------------------

const colecaoCom = (geometria) => ({ type: 'FeatureCollection', features: [{ type: 'Feature', id: 1, geometry: geometria, properties: { ...FICHA, camada: 'A', camada_id: 'a', cor: '--c', grupo: 'G' } }] });

test('validarColecao aceita cada tipo de geometria GeoJSON na forma certa', async () => {
  const { validarColecao } = await import('./mapa.js');
  const aneis = [[1, 2], [3, 2], [3, 4], [1, 2]];
  for (const geometria of [
    { type: 'Point', coordinates: [1, 2] },
    { type: 'MultiPoint', coordinates: [[1, 2], [3, 4]] },
    { type: 'LineString', coordinates: [[1, 2], [3, 4]] },
    { type: 'MultiLineString', coordinates: [[[1, 2], [3, 4]], [[5, 6], [7, 8]]] },
    { type: 'Polygon', coordinates: [aneis] },
    { type: 'MultiPolygon', coordinates: [[aneis], [aneis]] },
  ]) {
    assert.doesNotThrow(() => validarColecao(colecaoCom(geometria)), geometria.type);
  }
});

test('validarColecao recusa tipo desconhecido, coordenada NaN, linha com um ponto e anel aberto', async () => {
  const { validarColecao } = await import('./mapa.js');
  const recusa = /geometria válida/;
  assert.throws(() => validarColecao(colecaoCom({ type: 'GeometryCollection', geometries: [] })), recusa); // tipo fora da lista
  assert.throws(() => validarColecao(colecaoCom({ type: 'Point', coordinates: [NaN, 2] })), recusa); // NaN não é coordenada
  assert.throws(() => validarColecao(colecaoCom({ type: 'Point', coordinates: [1, Infinity] })), recusa);
  assert.throws(() => validarColecao(colecaoCom({ type: 'LineString', coordinates: [[1, 2]] })), recusa); // linha com 1 ponto
  assert.throws(() => validarColecao(colecaoCom({ type: 'MultiPoint', coordinates: [] })), recusa);
  assert.throws(() => validarColecao(colecaoCom({ type: 'Polygon', coordinates: [[[1, 2], [3, 2], [3, 4], [1, 5]]] })), recusa); // anel aberto
});

test('limitesDaColecao lê ponto e linha, não só polígono', async () => {
  const { limitesDaColecao } = await import('./mapa.js');
  assert.deepEqual(limitesDaColecao(colecaoCom({ type: 'Point', coordinates: [5, 6] })), [[5, 6], [5, 6]]);
  assert.deepEqual(limitesDaColecao(colecaoCom({ type: 'LineString', coordinates: [[1, 2], [3, 4]] })), [[1, 2], [3, 4]]);
});

test('TOLERANCIA_DE_TOQUE_PX é a constante nomeada da caixa de toque (linha e ponto)', async () => {
  const { TOLERANCIA_DE_TOQUE_PX } = await import('./mapa.js');
  assert.equal(TOLERANCIA_DE_TOQUE_PX, 6);
});

// ---- Geometria cortada no limite (P2): o aviso diz quantas feições o mapa mostra de quantas existem --------------------

test('textoDoTruncamento diz N de M quando a geometria foi cortada, e nada quando não foi', async () => {
  const { textoDoTruncamento } = await import('./mapa.js');
  const feicoes = [{ type: 'Feature' }];
  assert.equal(textoDoTruncamento({ features: feicoes, total: 2, truncado: true }), 'Mapa mostra 1 de 2 feições.');
  assert.equal(textoDoTruncamento({ features: feicoes, total: 1, truncado: false }), null);
  assert.equal(textoDoTruncamento({ features: feicoes }), null); // sem a chave, não presume corte
});

test('o enquadramento deixa a fazenda fora do painel: à esquerda acima de 48 rem, na base abaixo (e nunca com número inválido)', async () => {
  // Largura é a da janela: o painel e o CSS mudam de lugar pelo mesmo ponto de quebra (48 rem = 768 px).
  const { margemDoEnquadramento, LARGURA_DO_PAINEL } = await import('./mapa.js');
  assert.deepEqual(margemDoEnquadramento(1280, 600), { top: 24, right: 24, bottom: 24, left: LARGURA_DO_PAINEL });
  assert.deepEqual(margemDoEnquadramento(320, 568), { top: 24, right: 24, left: 24, bottom: Math.round(568 * 0.45) + 24 });
  assert.deepEqual(margemDoEnquadramento(768, 500), { top: 24, right: 24, left: 24, bottom: Math.round(500 * 0.45) + 24 }); // 48 rem: ainda na base
  assert.deepEqual(margemDoEnquadramento(0, 0), { top: 24, right: 24, left: 24, bottom: 24 }); // contêiner sem medida não vira NaN
});

test('a margem da câmera: a da folha com a ficha aberta em tela estreita; fora disso, a do layout (fechar a ficha volta a ela)', async () => {
  const { margemDaCamera, margemDoEnquadramento } = await import('./mapa.js');
  assert.deepEqual(margemDaCamera(320, 500, true), { top: 24, right: 24, left: 24, bottom: 375 }); // caminho feliz: 75% de 500 embaixo
  assert.deepEqual(margemDaCamera(320, 500, false), margemDoEnquadramento(320, 500)); // ficha fechada: a margem da base, não zero
  assert.deepEqual(margemDaCamera(1280, 500, true), margemDoEnquadramento(1280, 500)); // larga: a ficha não muda a margem do painel à esquerda
  assert.deepEqual(margemDaCamera(768, 500, true), { top: 24, right: 24, left: 24, bottom: 375 }); // 48 rem: ainda é estreita
  assert.deepEqual(margemDaCamera(320, 0, true), { top: 24, right: 24, left: 24, bottom: 0 }); // contêiner sem medida não vira NaN
});


test('o selo da ficha leva o tom da situação do dado; situação fora da lista e nome hostil ficam neutros', async () => {
  const { tomDaSituacao } = await import('./mapa.js');
  assert.equal(tomDaSituacao('Vigente'), 'sucesso');
  assert.equal(tomDaSituacao('Em análise'), 'aviso');
  assert.equal(tomDaSituacao('Substituída'), 'neutro');
  assert.equal(tomDaSituacao('Arquivada'), 'neutro');
  assert.equal(tomDaSituacao('vigente'), 'neutro'); // negativo: minúscula não é a grafia da ficha, sem tom: fora da lista não ganha tom inventado
  assert.equal(tomDaSituacao('__proto__'), 'neutro'); // hostil: nome de propriedade do objeto não vira tom
  assert.equal(tomDaSituacao('constructor'), 'neutro');
});

// Seleção de ponto (R22, telas §4 linha 136): a feição tocada ganha anel branco de 3,5 px também quando é Point/MultiPoint.
test('a seleção tem anel de círculo para ponto e contorno de linha para polígono e linha, sem desenhar em dobro', async () => {
  const { camadasDaSelecao } = await import('./mapa.js');
  const [contorno, pontos] = camadasDaSelecao('#FFFFFF');
  assert.deepEqual([contorno.id, contorno.type, contorno.source], ['selecao-contorno', 'line', 'selecao']);
  assert.deepEqual(contorno.filter, ['!=', ['geometry-type'], 'Point']); // negativo: ponto não ganha contorno de linha
  assert.deepEqual([pontos.id, pontos.type, pontos.source], ['selecao-pontos', 'circle', 'selecao']);
  assert.deepEqual(pontos.filter, ['==', ['geometry-type'], 'Point']);
  assert.equal(pontos.paint['circle-stroke-color'], '#FFFFFF');
  assert.equal(pontos.paint['circle-stroke-width'], 3.5);
  assert.equal(pontos.paint['circle-color'], 'rgba(0, 0, 0, 0)'); // o miolo não cobre o ponto
});

test('marcarSelecao põe a feição (linha, polígono ou ponto) na mesma fonte e limpa com nulo', async () => {
  const { marcarSelecao, SELECAO } = await import('./mapa.js');
  let dados;
  const mapa = { getSource: (id) => { assert.equal(id, SELECAO.fonte); return { setData: (d) => { dados = d; } }; } };
  marcarSelecao(mapa, { geometry: { type: 'Point', coordinates: [1, 2] } });
  assert.deepEqual(dados.features[0].geometry, { type: 'Point', coordinates: [1, 2] });
  marcarSelecao(mapa, null);
  assert.deepEqual(dados, { type: 'FeatureCollection', features: [] }); // negativo: sem feição, nada fica desenhado
});

// Regressão (achado do review, mapa.js marcarSelecao): a consulta devolve o fragmento do tile; a seleção tem de desenhar a feição inteira.
const fragmento = (id, camada_id, coordenadas, extra = {}) => ({ ...feicao(id, camada_id, extra), geometry: { type: 'Polygon', coordinates: [coordenadas] } });
const INTEIRA = [[[0, 0], [10, 0], [10, 10], [0, 0]]];
const CORTADA = [[[0, 0], [5, 0], [5, 5], [0, 0]]];

test('a seleção acha a feição inteira na coleção pelo id e pela camada, nunca pelo fragmento do tile', async () => {
  const { feicaoDaColecao } = await import('./mapa.js');
  const colecao = { type: 'FeatureCollection', features: [{ ...feicao(1, 'a'), geometry: { type: 'Polygon', coordinates: INTEIRA } }, { ...feicao(1, 'b'), geometry: { type: 'Polygon', coordinates: CORTADA } }] };
  const achada = feicaoDaColecao(colecao, fragmento(1, 'a', CORTADA));
  assert.deepEqual(achada.geometry.coordinates, INTEIRA); // o id 1 existe em duas camadas: a da camada 'a' é a que vale
  assert.deepEqual(feicaoDaColecao(colecao, fragmento(1, 'b', INTEIRA)).geometry.coordinates, CORTADA);
  assert.equal(feicaoDaColecao(colecao, fragmento(9, 'a', CORTADA)), undefined); // negativo: id que não está na coleção
  assert.equal(feicaoDaColecao(colecao, fragmento(1, 'z', CORTADA)), undefined); // negativo: camada que não está na coleção
});

test('sem id no GeoJSON, a feição é achada pelas propriedades, mesmo se o motor devolver as chaves em outra ordem', async () => {
  const { feicaoDaColecao } = await import('./mapa.js');
  const { id, ...semId } = feicao(1, 'a', { indice: 2 });
  const colecao = { type: 'FeatureCollection', features: [{ ...semId, geometry: { type: 'Polygon', coordinates: INTEIRA } }] };
  const { properties } = colecao.features[0];
  const invertida = { ...Object.fromEntries(Object.entries(properties).reverse()) };
  assert.deepEqual(feicaoDaColecao(colecao, { geometry: { type: 'Polygon', coordinates: CORTADA }, properties: invertida }).geometry.coordinates, INTEIRA);
  assert.equal(feicaoDaColecao(colecao, { properties: { ...properties, indice: 3 } }), undefined); // negativo: outro índice é outra feição
});

test('a consulta não colapsa feições de camadas diferentes com o mesmo id, e colapsa o mesmo fragmento repetido', async () => {
  const { ordenarConsulta } = await import('./mapa.js');
  const achadas = [feicao(1, 'a'), feicao(1, 'b'), feicao(1, 'a')];
  assert.deepEqual(ordenarConsulta(achadas, ['a', 'b']).map((f) => f.properties.camada_id), ['a', 'b']);
});

test('limpar a seleção com feição não encontrada deixa a fonte vazia, sem desenhar fragmento', async () => {
  const { marcarSelecao, feicaoDaColecao, SELECAO } = await import('./mapa.js');
  let dados;
  const mapa = { getSource: (id) => { assert.equal(id, SELECAO.fonte); return { setData: (d) => { dados = d; } }; } };
  marcarSelecao(mapa, feicaoDaColecao({ type: 'FeatureCollection', features: [] }, fragmento(1, 'a', CORTADA)));
  assert.deepEqual(dados, { type: 'FeatureCollection', features: [] }); // negativo: nada da coleção, nada desenhado
});
