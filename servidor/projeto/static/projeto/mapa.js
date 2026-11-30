// Adaptador do mapa (004 R15): o resto da página só conhece estas funções, nunca o motor. O fundo vem de fora
// (`fundo-neutro.js` agora, o fundo online na Fase 3); trocá-lo não toca camada, painel nem ficha.
// Carrega o MapLibre embutido só quando a página tem o elemento `[data-mapa]`, então importar este módulo no Node é seguro.
import { fundo as fundoNeutro } from './fundo-neutro.js';
import { ID_ORTOFOTO, dataPtBr, erroDeFontePropria, fundoAberto, ortofoto as ortofotoDoPacote, pacoteDaPagina, registrarProtocolo, validarEstilo } from './fundo-aberto.js';
import { criarTroca } from './troca-fundo.js';

// Área rural de Porto Nacional (TO), em terra para o fundo online ter imagem; mesmo ponto de LON0, LAT0 em camadas_sinteticas.py. Só vale até as camadas chegarem; depois o mapa enquadra a extensão delas.
export const CENTRO_INICIAL = [-48.30, -10.75];
export const ZOOM_INICIAL = 12;
export const OPACIDADE_INICIAL = 60; // percentual (spec 012, R22): antes era transparência 40, que dá a mesma opacidade
export const OPACIDADE_ORTOFOTO = 100; // a ortofoto nasce opaca (antes transparência 0)

export function montarEstilo(fundo) {
  const objeto = (valor) => typeof valor === 'object' && valor !== null;
  if (!fundo || !objeto(fundo.fontes) || !Array.isArray(fundo.camadas)) {
    throw new Error('fundo fora da forma {fontes, camadas}');
  }
  return { version: 8, sources: { ...fundo.fontes }, layers: [...fundo.camadas] };
}

// Id da camada mais baixa do produto, ou `undefined` sem nenhuma: o fundo online entra logo abaixo dela e nunca cobre as camadas.
export const antesDaPrimeiraCamada = (camadas) => camadas.find((c) => c.id.startsWith('camada-'))?.id;

export function criarMapa(maplibre, elemento, fundo) {
  return new maplibre.Map({ container: elemento, style: montarEstilo(fundo), center: CENTRO_INICIAL, zoom: ZOOM_INICIAL });
}

// ---- Lógica pura das camadas (sem MapLibre nem DOM; testada em `mapa.test.js`) -------------------------------------

// Dado externo (a rota de camadas) é desconfiado até conferir a forma; o que falta é erro, nunca camada vazia calada.
// Achado real (review PR #36, Greptile e Sourcery, média): confere também a geometria e todo campo que a ficha mostra.
export const CAMPOS_DA_FICHA = ['camada', 'atributo', 'valor', 'unidade', 'fonte', 'data', 'situacao', 'ressalva', 'origem', 'metodo'];

const ehPosicao = (p) => Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]) && Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90;
const ehAnel = (anel) => Array.isArray(anel) && anel.length >= 4 && anel.every(ehPosicao);
const ehAnelFechado = (anel) => ehAnel(anel) && anel[0][0] === anel[anel.length - 1][0] && anel[0][1] === anel[anel.length - 1][1];
const ehLinha = (linha) => Array.isArray(linha) && linha.length >= 2 && linha.every(ehPosicao);
const ehPoligono = (poligono) => Array.isArray(poligono) && poligono.length > 0 && poligono.every(ehAnelFechado);

// Estrito por tipo (GeoJSON): coordenada numérica finita, linha com pelo menos 2 posições, anel de polígono fechado. Tipo fora
// desta lista é recusado. Nada de Multi* sem o formato certo.
const GEOMETRIAS_ACEITAS = {
  Polygon: (c) => Array.isArray(c) && c.length > 0 && c.every(ehAnelFechado),
  MultiPolygon: (c) => Array.isArray(c) && c.length > 0 && c.every(ehPoligono),
  Point: ehPosicao,
  MultiPoint: (c) => Array.isArray(c) && c.length > 0 && c.every(ehPosicao),
  LineString: ehLinha,
  MultiLineString: (c) => Array.isArray(c) && c.length > 0 && c.every(ehLinha),
};

export function validarColecao(colecao) {
  if (typeof colecao !== 'object' || colecao === null || colecao.type !== 'FeatureCollection' || !Array.isArray(colecao.features)) {
    throw new Error('camadas fora da forma FeatureCollection');
  }
  for (const feicao of colecao.features) {
    const p = feicao?.properties;
    if (typeof p !== 'object' || p === null || typeof p.camada_id !== 'string' || typeof p.cor !== 'string' || typeof p.grupo !== 'string') {
      throw new Error('feição sem camada_id, camada, cor ou grupo');
    }
    const g = feicao.geometry;
    if (!Object.hasOwn(GEOMETRIAS_ACEITAS, g?.type) || !GEOMETRIAS_ACEITAS[g.type](g.coordinates)) {
      throw new Error('feição sem geometria válida (Polygon, MultiPolygon, Point, MultiPoint, LineString ou MultiLineString)');
    }
    const faltando = CAMPOS_DA_FICHA.find((campo) => typeof p[campo] !== 'string');
    if (faltando) throw new Error(`feição sem camada_id, camada ou cor: falta o campo ${faltando} da ficha`);
  }
  return colecao;
}

// Camadas na ordem de aparição; a primeira fica por cima (ordem de desenho padrão).
export function camadasDaColecao(colecao) {
  const vistas = new Map();
  for (const { properties: p } of colecao.features) {
    if (!vistas.has(p.camada_id)) vistas.set(p.camada_id, { id: p.camada_id, nome: p.camada, cor: p.cor, grupo: p.grupo });
  }
  return [...vistas.values()];
}

// A ortofoto (004b R8) é uma camada raster só: um id de desenho, sem preenchimento nem contorno, e fora da consulta (sem valor de raster).
// Uma camada desenha cada tipo de geometria na própria camada do MapLibre: polígono (preenchimento e contorno), linha e ponto.
export const idsDeDesenho = (id) => (id === ID_ORTOFOTO ? { imagem: id } : {
  preenchimento: `${id}-preenchimento`, contorno: `${id}-contorno`, linhas: `${id}-linhas`, pontos: `${id}-pontos`,
});

// Tolerância do toque em linha e ponto, em pixels: uma linha de 2 px e um ponto de 10 px não se acham só no pixel exato.
export const TOLERANCIA_DE_TOQUE_PX = 6;

// Opacidade do controle (percentual de 0 a 100) vira a do motor (fração), presa entre 0 e 1.
// Valor que não é número não vira opacidade: sai 0 (a camada some em vez de aparecer com um valor inventado).
export const opacidadeDe = (percentual) => (Number.isFinite(Number(percentual)) ? Math.min(1, Math.max(0, Number(percentual) / 100)) : 0);

// Número da cor de camada (`--cor-camada-provisoria-N` -> "N") para `data-cor`; nome fora da paleta não ganha cor (null).
export const corDaCamada = (nome) => /^--cor-camada-provisoria-[1-6]$/.exec(nome)?.[0].slice(-1) ?? null;

// Traços por grupo do painel (spec 012, R22, telas §4 linha 136): talhões (Divisão) e pivôs (Infraestrutura). Cada valor é um token
// de camadas.css, não cor literal. Grupo fora desta lista usa a cor da camada, como antes. `fator` é a parte da opacidade do preenchimento.
export const TRACO_POR_GRUPO = {
  Divisão: { preenchimento: '--mapa-talhao-preenchimento', linha: '--mapa-talhao-linha', larguraLinha: 1.5, fator: 0.45 },
  Infraestrutura: { preenchimento: '--mapa-pivo-preenchimento', linha: '--mapa-pivo-linha', larguraLinha: 2, fator: 1 },
};
// Próprio da lista, não herdado: `constructor`, `toString` ou `__proto__` vindos do grupo da camada não viram traço.
export const tracoDoGrupo = (grupo) => (Object.hasOwn(TRACO_POR_GRUPO, grupo) ? TRACO_POR_GRUPO[grupo] : undefined);

// Detalhe do item do painel: "N polígonos" (ou linhas, pontos) e a situação. `vigente` fica de fora, em qualquer caixa (a API manda
// "Vigente", capitalizada, e o contrato diz "vigente"): não há vigência nesta fase (spec 012, R22, telas.md §4), então a situação não afirma vigência.
// shortcut: some quando a spec de vigência trouxer a situação real.
const TIPO_DE_FEICAO = { Polygon: ['polígono', 'polígonos'], MultiPolygon: ['polígono', 'polígonos'], LineString: ['linha', 'linhas'], MultiLineString: ['linha', 'linhas'], Point: ['ponto', 'pontos'], MultiPoint: ['ponto', 'pontos'] };
export function detalheDaCamada(feicoes) {
  const tipos = [...new Set(feicoes.map((f) => TIPO_DE_FEICAO[f.geometry.type]?.[1] ?? 'feições'))];
  const plural = tipos.length === 1 ? tipos[0] : 'feições';
  const quantidade = feicoes.length === 1 ? `1 ${TIPO_DE_FEICAO[feicoes[0].geometry.type]?.[0] ?? 'feição'}` : `${feicoes.length} ${plural}`;
  const situacoes = [...new Set(feicoes.map((f) => f.properties.situacao))].filter((s) => String(s).toLowerCase() !== 'vigente');
  return [quantidade, ...situacoes].join(' · ');
}

// `ordem` vai do topo para baixo; o desenho vai de baixo para cima, e cada camada leva o contorno logo acima do preenchimento.
export function ordemDeDesenho(ordem) {
  return [...ordem].reverse().flatMap((id) => Object.values(idsDeDesenho(id)));
}

// Sobe (-1) ou desce (+1) uma camada na ordem; nas pontas não muda.
export function moverNaOrdem(ordem, id, passo) {
  const de = ordem.indexOf(id);
  const para = de + passo;
  if (de < 0 || para < 0 || para >= ordem.length) return [...ordem];
  const nova = [...ordem];
  [nova[de], nova[para]] = [nova[para], nova[de]];
  return nova;
}

export const ligadasNaOrdem = (ordem, ligadas) => ordem.filter((id) => ligadas.has(id));

// Identidade da feição: a camada mais o `id` (ou, sem `id` no GeoJSON, as propriedades ordenadas: o motor devolve o mesmo
// conteúdo, mas não garante a ordem das chaves). Serve à deduplicação da consulta e a achar a feição inteira na coleção.
const chaveDaFeicao = (f) => {
  const p = f.properties;
  const porId = f.id ?? JSON.stringify(Object.keys(p).sort((a, b) => a.localeCompare(b)).map((k) => [k, p[k]]));
  return `${p.camada_id}\u0000${porId}`;
};

// Consulta: o MapLibre pode devolver a mesma feição mais de uma vez (feição cortada entre tiles). Fica uma por feição,
// na ordem de desenho do próprio código (a do retorno do motor não é documentada, e no Android também não).
export function ordenarConsulta(feicoes, ordem) {
  const vistos = new Set();
  const unicas = feicoes.filter((f) => {
    const chave = chaveDaFeicao(f);
    if (vistos.has(chave) || !ordem.includes(f.properties.camada_id)) return false;
    vistos.add(chave);
    return true;
  });
  return unicas.sort((a, b) => ordem.indexOf(a.properties.camada_id) - ordem.indexOf(b.properties.camada_id));
}

// Margem do enquadramento (spec 012, R22): a fazenda cabe na parte do mapa que o painel de camadas não cobre. Pela largura da
// JANELA (não do mapa, que o menu lateral encolhe): acima de 48 rem o painel fica à esquerda (300 px mais folga); abaixo, na base,
// com 45% da altura (telas.md §4, linha 140).
export const LARGURA_DO_PAINEL = 336;
export function margemDoEnquadramento(largura, altura) {
  return largura > 768 ? { top: 24, right: 24, bottom: 24, left: LARGURA_DO_PAINEL } : { top: 24, right: 24, left: 24, bottom: Math.round(altura * 0.45) + 24 };
}
// Margem que a câmera guarda agora: a da folha aberta em tela estreita (75% de baixo, decisão de 2026-11-29: o toque vai para o topo à
// vista); fora disso, a do layout (o painel de camadas). Fechar a ficha volta a esta. O `fitBounds` só a usa de forma absoluta.
export function margemDaCamera(largura, altura, fichaAberta) {
  if (largura > 768 || !fichaAberta) return margemDoEnquadramento(largura, altura);
  return { top: 24, right: 24, left: 24, bottom: Math.round(altura * 0.75) };
}

// Caixa [[oeste, sul], [leste, norte]] de todos os vértices, para enquadrar (R6).
// Posições de qualquer geometria (ponto, linha, polígono e os Multi*): a profundidade varia, então desce até o número.
const posicoesDe = (coordenadas) => (typeof coordenadas[0] === 'number' ? [coordenadas] : coordenadas.flatMap(posicoesDe));

export function limitesDaColecao(colecao) {
  const pontos = colecao.features.flatMap((f) => posicoesDe(f.geometry.coordinates));
  const lons = pontos.map((p) => p[0]);
  const lats = pontos.map((p) => p[1]);
  return [[Math.min(...lons), Math.min(...lats)], [Math.max(...lons), Math.max(...lats)]];
}

// Resposta da rota de camadas -> estado da região (R14): sem alcance (404 do `resolver_escopo`) e 403 são "sem permissão".
export function estadoDaResposta(status, quantidadeDeFeicoes = 1) {
  if (status === 403 || status === 404) return 'sem_permissao';
  if (status < 200 || status >= 300) return 'erro';
  return quantidadeDeFeicoes === 0 ? 'sem_informacao' : 'pronto';
}

export const formatarCoordenada = (valor) => valor.toLocaleString('pt-BR', { minimumFractionDigits: 5, maximumFractionDigits: 5 });

// ---- Posição do aparelho (R24): só depois do toque, só no navegador, nunca enviada ---------------------------------

export function geolocalizacaoDisponivel(ambiente) {
  return Boolean(ambiente.isSecureContext && ambiente.navigator?.geolocation);
}

export function mensagemDeErroDePosicao(erro) {
  if (erro?.code === 1) return 'Permissão de localização negada. O mapa segue como está.';
  if (erro?.code === 3) return 'Tempo esgotado ao obter a posição. Tente de novo.';
  return 'Não foi possível obter a posição do aparelho.';
}

export function pedirPosicao(geolocalizacao, aoAcertar, aoFalhar) {
  geolocalizacao.getCurrentPosition(
    (posicao) => aoAcertar([posicao.coords.longitude, posicao.coords.latitude]),
    (erro) => aoFalhar(mensagemDeErroDePosicao(erro)),
    { timeout: 10000, maximumAge: 60000 },
  );
}

// ---- Avisos de falha do motor --------------------------------------------------------------------------------------

// O aviso de falha nasce visível no HTML e só some quando o mapa é criado: se o próprio `mapa.js` ou o MapLibre não
// carregar (MIME errado, 404, CSP), a região mostra o aviso em vez de ficar vazia.
function aviso(elemento) {
  return elemento.parentElement?.querySelector('[data-mapa-aviso]');
}

export function esconderAviso(elemento) {
  const caixa = aviso(elemento);
  if (caixa) caixa.hidden = true;
}

// Tile que não chega (rede, cota, 403 do fundo online) não derruba o mapa nem as camadas: o motor emite `error` com `tile`.
export const erroDoMapaEhFatal = (evento) => !evento?.tile;

// Tile que falhou numa fonte do fundo online (não de camada própria): o fundo some ou fica incompleto, então a pessoa é avisada.
// Status do erro de tile do fundo online -> o que fazer. Sem status = falha de rede; 401 = sessão recusada; 403, 429 e 5xx = serviço
// ou cota. 404 e 400 só dizem que não há imagem ali (o provedor responde 404 sem cobertura): não derrubam o satélite todo.
export function motivoParaDesligar(status) {
  if (status === 401) return 'sessao';
  if (status === undefined || status === 0 || status === 403 || status === 429 || status >= 500) return 'servico';
  return 'parcial';
}

export const erroDeTileDoFundo = (evento, fontesDoFundo) => Boolean(evento?.tile) && Object.hasOwn(fontesDoFundo ?? {}, evento.sourceId);

// Falha de WebGL2, do módulo ou do motor: marca o elemento e mostra o aviso da região.
export function mostrarErro(elemento) {
  elemento.dataset.mapaErro = 'sim';
  const caixa = aviso(elemento);
  if (caixa) caixa.hidden = false;
}

// ---- Painéis (DOM). Todo texto de dado entra por `textContent`, nunca `innerHTML` (R13) ---------------------------------

const regiao = (id) => ({
  estado: document.querySelector(`[data-estado-de="${id}"]`),
  conteudo: document.querySelector(`[data-conteudo-de="${id}"]`),
});

const modelo = (nome) => document.querySelector(`template[data-modelo="${nome}"]`).content.firstElementChild.cloneNode(true);

// Estados da região (R14): vazio, carregando, erro, sem_permissao e sem_informacao; `texto` troca a frase do modelo.
export function definirEstado(id, estado, texto) {
  const { estado: caixa } = regiao(id);
  const bloco = modelo(estado);
  const alvo = bloco.querySelector('.ag-vazio-texto, .ag-aviso-texto');
  if (texto && alvo) alvo.textContent = texto;
  caixa.replaceChildren(bloco);
}

const limparEstado = (id) => regiao(id).estado.replaceChildren();

const TEXTO_CONSULTA = 'Escolha um ponto no mapa para consultar.';
const TEXTO_FICHA = 'A ficha, as fontes e as ressalvas aparecem aqui.';

// Achado real (review PR #36, Sourcery, média): consulta e ficha voltam ao vazio, porque o resultado antigo não vale para as camadas ligadas e a ordem de agora.
function limparConsulta() {
  mostrarFlutuante(false);
  for (const [id, texto] of [['consulta', TEXTO_CONSULTA], ['ficha', TEXTO_FICHA]]) {
    definirEstado(id, 'vazio', texto);
    regiao(id).conteudo.replaceChildren();
  }
}

function elemento(tag, classe, texto) {
  const no = document.createElement(tag);
  if (classe) no.className = classe;
  if (texto !== undefined) no.textContent = texto;
  return no;
}

function botao(texto, rotulo, aoClicar) {
  const b = elemento('button', 'ag-botao botao-camada', texto);
  b.dataset.variante = 'secundario';
  b.dataset.tamanho = 'md';
  b.type = 'button';
  b.setAttribute('aria-label', rotulo);
  b.addEventListener('click', aoClicar);
  return b;
}

// Ícones de olho vêm do servidor (`<template data-icone>` em mapa.html): o JavaScript não embute SVG.
const icone = (nome) => document.querySelector(`template[data-icone="${nome}"]`).content.firstElementChild.cloneNode(true);

// Painel de camadas (spec 012, R22): o shell é `componentes/painel_camadas.html`; aqui entram os itens e a legenda.
// Cada controle nasce uma vez; mudança de estado só troca texto, ícone e atributos (recriar o que está focado perde o foco).
function montarPainelDeCamadas(estado, aoMudar) {
  const { conteudo } = regiao('camadas');
  // A legenda é o último filho da lista (spec 012, R22): rola junto com as camadas, em vez de tomar a altura delas.
  const rodape = elemento('div', 'ag-camadas-rodape');
  conteudo.replaceChildren(rodape);
  const itens = new Map(estado.ordem.map((id) => {
    const camada = estado.camadas.get(id);
    const item = elemento('div', 'ag-camada');
    item.dataset.camada = id;
    if (camada.numeroCor) { // a ortofoto é imagem: sem amostra de cor
      const amostra = elemento('span', 'ag-camada-amostra');
      amostra.dataset.cor = camada.numeroCor;
      amostra.setAttribute('aria-hidden', 'true');
      item.append(amostra);
    }
    const nome = elemento('span', 'ag-camada-nome');
    nome.append(elemento('b', '', camada.nome), elemento('span', '', camada.detalhe));
    const olho = elemento('button', 'ag-botao');
    olho.type = 'button';
    olho.dataset.variante = 'fantasma';
    olho.dataset.tamanho = 'sm';
    olho.addEventListener('click', () => aoMudar({ tipo: 'ligar', id, ligada: !estado.ligadas.has(id) }));
    const controle = elemento('label', 'ag-camada-opacidade');
    const faixa = document.createElement('input');
    faixa.type = 'range';
    faixa.min = '0';
    faixa.max = '100';
    faixa.setAttribute('aria-label', `Opacidade de ${camada.nome}, em porcentagem`);
    faixa.addEventListener('input', () => aoMudar({ tipo: 'opacidade', id, valor: Number(faixa.value) }));
    const valor = elemento('span', 'ag-camada-opacidade-valor');
    controle.append(faixa, valor);
    const subir = botao('Subir', `Subir ${camada.nome} na ordem de desenho`, () => aoMudar({ tipo: 'mover', id, passo: -1 }));
    const descer = botao('Descer', `Descer ${camada.nome} na ordem de desenho`, () => aoMudar({ tipo: 'mover', id, passo: 1 }));
    const ordem = elemento('div', 'ag-camada-ordem');
    ordem.append(subir, descer);
    item.append(nome, olho, controle, ordem);
    return [id, { item, olho, controle, faixa, valor, subir, descer }];
  }));

  // Olho e faixa refletem o estado: oculta vira `data-oculta` (o nome e a amostra saem do foco) e some com o controle de opacidade.
  function sincronizar(id) {
    const { item, olho, controle, faixa, valor } = itens.get(id);
    const { nome } = estado.camadas.get(id);
    const visivel = estado.ligadas.has(id);
    const percentual = estado.opacidade.get(id);
    item.toggleAttribute('data-oculta', !visivel);
    olho.replaceChildren(elemento('span', 'so-leitor', `${visivel ? 'Ocultar' : 'Mostrar'} ${nome}`), icone(visivel ? 'eye' : 'eye-off'));
    controle.hidden = !visivel;
    faixa.value = String(percentual);
    valor.textContent = `${percentual}%`;
  }

  // Os cabeçalhos de grupo (R22, item 124) são refeitos a cada ordenação: uma linha de cabeçalho antes de cada sequência do mesmo grupo.
  function ordenarLista() {
    const lista = conteudo;
    const foco = document.activeElement;
    lista.querySelectorAll(':scope > .ag-camadas-grupo').forEach((cabecalho) => cabecalho.remove());
    let grupoAnterior;
    estado.ordem.forEach((id, posicao) => {
      const { item, subir, descer } = itens.get(id);
      const { grupo } = estado.camadas.get(id);
      if (grupo !== grupoAnterior) rodape.before(elemento('p', 'ag-camadas-grupo', grupo));
      grupoAnterior = grupo;
      rodape.before(item);
      subir.disabled = posicao === 0;
      descer.disabled = posicao === estado.ordem.length - 1;
    });
    // Mover o item tira o foco do botão; devolve a ele, ou ao outro botão do item quando a ponta o desabilitou.
    if (foco instanceof HTMLElement && lista.contains(foco)) {
      const alvo = foco.disabled ? foco.closest('.ag-camada-ordem')?.querySelector('button:not(:disabled)') : foco; // o olho não entra: o foco segue a ordem
      alvo?.focus();
    }
  }

  // Legenda do rodapé: título e itens das camadas visíveis; sem camada visível, o rodapé some (R22).
  function desenharLegenda() {
    const visiveis = ligadasNaOrdem(estado.ordem, estado.ligadas).filter((id) => estado.camadas.get(id).numeroCor);
    rodape.hidden = visiveis.length === 0;
    const legenda = elemento('div', 'ag-legenda');
    legenda.dataset.legenda = '';
    legenda.append(elemento('p', 'ag-camadas-grupo ag-legenda-titulo', 'Legenda'));
    for (const id of visiveis) {
      const camada = estado.camadas.get(id);
      const item = elemento('span', 'ag-legenda-item');
      const cor = elemento('i');
      cor.dataset.cor = camada.numeroCor;
      cor.setAttribute('aria-hidden', 'true');
      item.append(cor, camada.nome);
      legenda.append(item);
    }
    rodape.replaceChildren(legenda);
  }

  conteudo.dataset.listaCamadas = '';
  ordenarLista();
  estado.ordem.forEach(sincronizar);
  desenharLegenda();
  return (mudanca) => {
    if (mudanca.tipo === 'mover') ordenarLista();
    if (mudanca.tipo === 'ligar' || mudanca.tipo === 'opacidade') sincronizar(mudanca.id);
    desenharLegenda();
  };
}

// Flutuante da consulta e da ficha (spec 012, R22): nasce oculto e só aparece depois de um toque no mapa.
const flutuante = () => document.querySelector('[data-ficha-flutuante]');
// Abaixo de 48 rem a ficha é folha sobre o painel e a faixa de controles (telas.md §4, linha 140): esses dois ficam inertes enquanto ela
// está aberta, para o foco não cair em controle encoberto (WCAG 2.4.11). Acima de 48 rem nada muda.
const estreita = () => window.matchMedia('(max-width: 48rem)').matches;
function mostrarFlutuante(ligado) {
  flutuante().hidden = !ligado;
  atualizarInert();
  if (!ligado) ajustarMargem();
}
// Mapa da tela, para a margem da câmera acompanhar a ficha. Nasce nulo: antes do mapa, não há câmera para ajustar.
let mapaDaTela = null;
// Fechar a ficha ou cruzar 48 rem devolve a câmera à margem da tela: só a margem muda (zoom e centro ficam). Sem diferença, não anima:
// um `easeTo` novo cortaria o enquadramento em curso (Enquadrar) ao ocultar uma camada.
function ajustarMargem() {
  if (!mapaDaTela) return;
  const alvo = margemDaCamera(window.innerWidth, mapaDaTela.getContainer().clientHeight, !flutuante().hidden);
  const atual = mapaDaTela.getPadding();
  if (['top', 'right', 'bottom', 'left'].some((lado) => atual[lado] !== alvo[lado])) mapaDaTela.easeTo({ padding: alvo });
}
// Recalcula o `inert` pela visibilidade atual da ficha e pela largura: a mudança de tamanho com a ficha aberta também conta.
function atualizarInert() {
  const aberta = !flutuante().hidden;
  for (const cobertos of ['.ag-camadas', '.ag-mapa-controles']) document.querySelector(cobertos).inert = aberta && estreita();
}

// Tom do selo da ficha (spec 012, R22, telas §4 item 137): o componente Selo com o tom da situação do dado. Situação fora da lista é neutra.
// A ficha já traz a situação capitalizada (`ficha.py`: `.capitalize()`), por isso as chaves são essas.
const TOM_DA_SITUACAO = { Vigente: 'sucesso', 'Em análise': 'aviso', 'Substituída': 'neutro', Arquivada: 'neutro' };
export const tomDaSituacao = (situacao) => (Object.hasOwn(TOM_DA_SITUACAO, situacao) ? TOM_DA_SITUACAO[situacao] : 'neutro');

function mostrarFicha(propriedades) {
  const { conteudo } = regiao('ficha');
  limparEstado('ficha');
  const ficha = modelo('ficha');
  for (const dd of ficha.querySelectorAll('[data-campo]')) dd.textContent = propriedades[dd.dataset.campo];
  conteudo.replaceChildren(ficha);
  // Topo da ficha: nível pai (a camada da feição), nome (o atributo) e selo (a situação, como o dado traz).
  flutuante().querySelector('[data-ficha-pai]').textContent = propriedades.camada;
  flutuante().querySelector('[data-ficha-nome]').textContent = propriedades.atributo;
  const selo = flutuante().querySelector('[data-ficha-selo]');
  selo.dataset.tom = tomDaSituacao(propriedades.situacao);
  flutuante().querySelector('[data-ficha-situacao]').textContent = propriedades.situacao;
}

// Ponto sem feição: o topo da ficha sai junto com o corpo, para não sobrar o nome da consulta anterior.
function limparCabecalhoDaFicha() {
  const topo = flutuante();
  topo.querySelector('[data-ficha-pai]').textContent = '';
  topo.querySelector('[data-ficha-nome]').textContent = 'Ficha técnica';
  topo.querySelector('[data-ficha-selo]').dataset.tom = 'neutro';
  topo.querySelector('[data-ficha-situacao]').textContent = '';
}

// `aoEscolher(feicao)` acompanha a escolha do item da lista: o contorno de seleção segue a feição que a ficha mostra.
function mostrarConsulta(itens, lngLat, aoEscolher) {
  mostrarFlutuante(true);
  const { conteudo } = regiao('consulta');
  const coordenadas = elemento('p', 'consulta-coordenadas');
  coordenadas.dataset.coordenadasConsulta = ''; // não é o `[data-coordenadas]` do ponteiro: são dois lugares
  coordenadas.textContent = `Latitude ${formatarCoordenada(lngLat.lat)}, longitude ${formatarCoordenada(lngLat.lng)}`;
  if (itens.length === 0) {
    conteudo.replaceChildren(coordenadas);
    definirEstado('consulta', 'sem_informacao');
    definirEstado('ficha', 'vazio', TEXTO_FICHA);
    regiao('ficha').conteudo.replaceChildren();
    limparCabecalhoDaFicha();
    return;
  }
  limparEstado('consulta');
  const lista = elemento('ul', 'lista-consulta');
  lista.dataset.listaConsulta = '';
  for (const feicao of itens) {
    const p = feicao.properties;
    const item = elemento('li', 'consulta-item');
    const b = elemento('button', 'ag-botao consulta-botao', `${p.camada}: ${p.atributo}, ${p.valor} (${p.situacao}, ${p.origem})`);
    b.dataset.variante = 'secundario';
    b.dataset.tamanho = 'md';
    b.type = 'button';
    b.addEventListener('click', () => { mostrarFicha(p); aoEscolher(feicao); });
    item.append(b);
    lista.append(item);
  }
  conteudo.replaceChildren(coordenadas, lista);
  mostrarFicha(itens[0].properties);
}

// ---- Montagem -------------------------------------------------------------------------------------------------------

// Seleção (R22): a feição da consulta ganha contorno branco de 3,5 px, em camada própria e sempre por cima das camadas.
export const SELECAO = { fonte: 'selecao', camada: 'selecao-contorno', pontos: 'selecao-pontos' };
// A consulta devolve o fragmento que o tile cortou; a seleção desenha a feição inteira da coleção carregada. Sem achar, nada.
export function feicaoDaColecao(colecao, consultada) {
  const chave = chaveDaFeicao(consultada);
  return colecao.features.find((f) => f.properties.camada_id === consultada.properties.camada_id && chaveDaFeicao(f) === chave);
}
export function marcarSelecao(mapa, feicao) {
  mapa.getSource(SELECAO.fonte).setData({ type: 'FeatureCollection', features: feicao ? [{ type: 'Feature', geometry: feicao.geometry, properties: {} }] : [] });
}
// Uma fonte, duas camadas: o contorno de linha desenha polígono e linha; o anel de círculo desenha ponto (Point e MultiPoint).
// Cada uma filtra o próprio tipo, para a feição não sair em dobro.
export function camadasDaSelecao(cor) {
  return [
    { id: SELECAO.camada, type: 'line', source: SELECAO.fonte, filter: ['!=', ['geometry-type'], 'Point'], paint: { 'line-color': cor, 'line-width': 3.5 } },
    { id: SELECAO.pontos, type: 'circle', source: SELECAO.fonte, filter: ['==', ['geometry-type'], 'Point'], paint: { 'circle-color': 'rgba(0, 0, 0, 0)', 'circle-radius': 8, 'circle-stroke-color': cor, 'circle-stroke-width': 3.5 } },
  ];
}

function desenharCamadas(mapa, colecao, estado, imagem) {
  mapa.addSource('camadas', { type: 'geojson', data: colecao });
  mapa.addSource(SELECAO.fonte, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  for (const id of [...estado.ordem].reverse()) {
    if (id === ID_ORTOFOTO) { // a ortofoto entra desligada (`ortofotoDoPacote`) e com a opacidade do painel
      for (const [fonte, definicao] of Object.entries(imagem.fontes)) mapa.addSource(fonte, definicao);
      for (const camada of imagem.camadas) mapa.addLayer({ ...camada, paint: { ...camada.paint, 'raster-opacity': opacidadeDe(estado.opacidade.get(id)) } });
      continue;
    }
    const { preenchimento, contorno, linhas, pontos } = idsDeDesenho(id);
    const { preenchimento: corDoPreenchimento, linha, larguraLinha, fator } = estado.camadas.get(id);
    const opacidade = opacidadeDe(estado.opacidade.get(id));
    const daCamada = (tipo) => ['all', ['==', ['get', 'camada_id'], id], ['==', ['geometry-type'], tipo]];
    mapa.addLayer({ id: preenchimento, type: 'fill', source: 'camadas', filter: daCamada('Polygon'), paint: { 'fill-color': corDoPreenchimento, 'fill-opacity': opacidade * fator } });
    mapa.addLayer({ id: contorno, type: 'line', source: 'camadas', filter: daCamada('Polygon'), paint: { 'line-color': linha, 'line-width': larguraLinha, 'line-opacity': opacidade } });
    mapa.addLayer({ id: linhas, type: 'line', source: 'camadas', filter: daCamada('LineString'), paint: { 'line-color': corDoPreenchimento, 'line-width': 3, 'line-opacity': opacidade } });
    mapa.addLayer({ id: pontos, type: 'circle', source: 'camadas', filter: daCamada('Point'), paint: { 'circle-color': corDoPreenchimento, 'circle-radius': 5, 'circle-opacity': opacidade } });
    // Ponteiro de mão sobre feição clicável (R22): só nas camadas que a consulta lê (polígono, linha e ponto).
    for (const clicavel of [preenchimento, linhas, pontos]) {
      mapa.on('mouseenter', clicavel, () => { mapa.getCanvas().style.cursor = 'pointer'; });
      mapa.on('mouseleave', clicavel, () => { mapa.getCanvas().style.cursor = ''; });
    }
  }
  for (const camada of camadasDaSelecao(estado.selecao)) mapa.addLayer(camada);
}

function aplicar(mapa, estado, mudanca) {
  const { id } = mudanca;
  const { preenchimento, contorno, linhas, pontos, imagem } = idsDeDesenho(id);
  if (mudanca.tipo === 'ligar') {
    estado.ligadas[mudanca.ligada ? 'add' : 'delete'](id);
    for (const camada of Object.values(idsDeDesenho(id))) mapa.setLayoutProperty(camada, 'visibility', mudanca.ligada ? 'visible' : 'none');
  } else if (mudanca.tipo === 'opacidade') {
    estado.opacidade.set(id, mudanca.valor);
    if (imagem) {
      mapa.setPaintProperty(imagem, 'raster-opacity', opacidadeDe(mudanca.valor));
    } else {
      mapa.setPaintProperty(preenchimento, 'fill-opacity', opacidadeDe(mudanca.valor) * estado.camadas.get(id).fator);
      mapa.setPaintProperty(contorno, 'line-opacity', opacidadeDe(mudanca.valor));
      mapa.setPaintProperty(linhas, 'line-opacity', opacidadeDe(mudanca.valor));
      mapa.setPaintProperty(pontos, 'circle-opacity', opacidadeDe(mudanca.valor));
    }
  } else if (mudanca.tipo === 'mover') {
    estado.ordem = moverNaOrdem(estado.ordem, id, mudanca.passo);
    for (const camada of ordemDeDesenho(estado.ordem)) mapa.moveLayer(camada);
    mapa.moveLayer(SELECAO.camada);
    mapa.moveLayer(SELECAO.pontos);
  }
}

let limitesDaFazenda = null; // caixa das camadas carregadas: "Enquadrar a fazenda" volta a ela

// Zoom, enquadrar, coordenadas e fechar a ficha (R22): as coordenadas começam no centro e seguem o ponteiro; sem camada, enquadrar não faz nada.
function ligarControlesDoMapa(mapa) {
  mapaDaTela = mapa;
  const coordenadas = document.querySelector('[data-coordenadas]');
  const escrever = (lngLat) => { coordenadas.textContent = `${formatarCoordenada(lngLat.lat)}, ${formatarCoordenada(lngLat.lng)}`; };
  escrever(mapa.getCenter());
  mapa.on('mousemove', (e) => escrever(e.lngLat));
  document.querySelector('[data-zoom="mais"]').addEventListener('click', () => mapa.zoomIn());
  document.querySelector('[data-zoom="menos"]').addEventListener('click', () => mapa.zoomOut());
  document.querySelector('[data-zoom="enquadrar"]').addEventListener('click', () => {
    // Absoluta: a câmera já guarda a margem atual, e a relativa somaria as duas (medido: a fazenda ficava sob a folha).
    if (limitesDaFazenda) mapa.fitBounds(limitesDaFazenda, { padding: margemDaCamera(window.innerWidth, mapa.getContainer().clientHeight, !flutuante().hidden), absolutePadding: true });
  });
  document.querySelector('[data-fechar-ficha]').addEventListener('click', () => mostrarFlutuante(false));
  // Esc fecha a folha abaixo de 48 rem (telas.md §4, linha 140); acima, a ficha só fecha pelo botão, como antes.
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !flutuante().hidden && estreita()) mostrarFlutuante(false); });
  window.matchMedia('(max-width: 48rem)').addEventListener('change', () => { atualizarInert(); ajustarMargem(); });
}

// Recolher o painel: o botão "Recolher camadas" (nasce oculto) esconde o painel e o "Camadas" o devolve.
function ligarRecolherCamadas() {
  const painel = document.querySelector('.ag-camadas');
  const recolher = painel.querySelector('button');
  const reabrir = document.querySelector('[data-reabrir-camadas]');
  recolher.hidden = false;
  recolher.addEventListener('click', () => { painel.hidden = true; reabrir.hidden = false; recolher.blur(); });
  reabrir.addEventListener('click', () => { painel.hidden = false; reabrir.hidden = true; });
}

let recentralizado = false; // achado real (review PR #36, Sourcery, média): a pessoa já escolheu o centro, o enquadramento inicial não o desfaz

// Crédito da ortofoto (R8): aparece enquanto a camada está ligada, sobre qualquer fundo, abaixo do mapa como o do fundo.
function mostrarAtribuicaoDaOrtofoto(alvo, imagem, ligada) {
  const caixa = regiaoDoMapa(alvo).querySelector('[data-atribuicao-ortofoto]');
  if (!caixa) return;
  caixa.textContent = imagem?.atribuicao ?? '';
  caixa.hidden = !ligada || !imagem?.atribuicao;
}

// Geometria cortada no limite do servidor: a pessoa vê quantas feições o mapa mostra de quantas existem (nunca "tudo").
export function textoDoTruncamento(colecao) {
  if (colecao.truncado !== true) return null;
  return `Mapa mostra ${colecao.features.length} de ${colecao.total} feições.`;
}

function ligarCamadas(mapa, alvo, colecao, imagem) {
  const lista = camadasDaColecao(colecao);
  const avisoDeCorte = regiaoDoMapa(alvo).querySelector('[data-mapa-truncado]');
  if (avisoDeCorte) {
    avisoDeCorte.textContent = textoDoTruncamento(colecao) ?? '';
    avisoDeCorte.hidden = textoDoTruncamento(colecao) === null;
  }
  const estilo = getComputedStyle(document.documentElement);
  const camadas = new Map(lista.map((c) => {
    const resolver = (nome) => {
      const valor = estilo.getPropertyValue(nome).trim();
      if (!valor) throw new Error(`cor ${nome} sem valor em camadas.css`);
      return valor;
    };
    const corResolvida = resolver(c.cor);
    const traco = tracoDoGrupo(c.grupo);
    const detalhe = detalheDaCamada(colecao.features.filter((f) => f.properties.camada_id === c.id));
    const visual = traco
      ? { preenchimento: resolver(traco.preenchimento), linha: resolver(traco.linha), larguraLinha: traco.larguraLinha, fator: traco.fator }
      : { preenchimento: corResolvida, linha: corResolvida, larguraLinha: 2, fator: 1 };
    return [c.id, { ...c, corResolvida, ...visual, numeroCor: corDaCamada(c.cor), detalhe }];
  }));
  const estado = {
    camadas, ordem: lista.map((c) => c.id), ligadas: new Set(lista.map((c) => c.id)),
    opacidade: new Map(lista.map((c) => [c.id, OPACIDADE_INICIAL])), selecao: estilo.getPropertyValue('--mapa-selecao').trim(),
  };
  if (!estado.selecao) throw new Error('--mapa-selecao sem valor em camadas.css');
  if (imagem) { // ortofoto do pacote: a camada mais baixa do produto, desligada e opaca, até a pessoa ligar (R8)
    camadas.set(ID_ORTOFOTO, { id: ID_ORTOFOTO, nome: imagem.nome, raster: true, numeroCor: null, detalhe: 'imagem', grupo: 'Imagem' });
    estado.ordem.push(ID_ORTOFOTO);
    estado.opacidade.set(ID_ORTOFOTO, OPACIDADE_ORTOFOTO);
  }
  desenharCamadas(mapa, colecao, estado, imagem);
  limitesDaFazenda = limitesDaColecao(colecao);
  if (!recentralizado) mapa.fitBounds(limitesDaFazenda, { padding: margemDaCamera(window.innerWidth, alvo.clientHeight, false), absolutePadding: true, duration: 0 });
  const atualizarPainel = montarPainelDeCamadas(estado, (mudanca) => {
    aplicar(mapa, estado, mudanca);
    if (mudanca.tipo === 'ligar' && mudanca.id === ID_ORTOFOTO) mostrarAtribuicaoDaOrtofoto(alvo, imagem, mudanca.ligada);
    atualizarPainel(mudanca);
    if (mudanca.tipo !== 'opacidade') { limparConsulta(); marcarSelecao(mapa, null); }
  });
  limparEstado('camadas');
  mapa.on('click', (e) => {
    const ligadas = ligadasNaOrdem(estado.ordem, estado.ligadas);
    const delinear = (chave) => ligadas.map((id) => idsDeDesenho(id)[chave]).filter(Boolean);
    // Polígono: o toque tem de cair dentro. Linha e ponto: a caixa de TOLERANCIA_DE_TOQUE_PX em volta do toque.
    const { x, y } = e.point;
    const caixa = [[x - TOLERANCIA_DE_TOQUE_PX, y - TOLERANCIA_DE_TOQUE_PX], [x + TOLERANCIA_DE_TOQUE_PX, y + TOLERANCIA_DE_TOQUE_PX]];
    const emPoligono = delinear('preenchimento');
    const emLinhaOuPonto = [...delinear('linhas'), ...delinear('pontos')];
    const achadas = [
      ...(emPoligono.length ? mapa.queryRenderedFeatures(e.point, { layers: emPoligono }) : []),
      ...(emLinhaOuPonto.length ? mapa.queryRenderedFeatures(caixa, { layers: emLinhaOuPonto }) : []),
    ];
    const consultadas = ordenarConsulta(achadas, ligadas);
    const selecionar = (consultada) => marcarSelecao(mapa, consultada && feicaoDaColecao(colecao, consultada));
    mostrarConsulta(consultadas, e.lngLat, selecionar);
    selecionar(consultadas[0]);
    // Abaixo de 48 rem a folha cobre a metade de baixo: o toque vai para o centro da faixa visível do topo (0 a 25% da altura; padding de baixo de 75% põe o centro em 12,5%, decisão de 2026-11-29).
    if (estreita()) mapa.easeTo({ center: e.lngLat, padding: margemDaCamera(window.innerWidth, mapa.getContainer().clientHeight, !flutuante().hidden) });
  });
  alvo.dataset.mapaCamadas = String(lista.length);
}

function ligarRecentralizar(mapa) {
  const botaoPosicao = document.querySelector('[data-recentralizar]');
  const mensagem = document.querySelector('[data-mapa-mensagem]');
  if (!botaoPosicao || !mensagem) return;
  const dizer = (texto) => {
    mensagem.querySelector('.ag-aviso-texto').textContent = texto;
    mensagem.hidden = !texto;
  };
  if (!geolocalizacaoDisponivel(window)) {
    botaoPosicao.disabled = true;
    dizer('A posição do aparelho só funciona em conexão segura (HTTPS) e em navegador com localização.');
    return;
  }
  // Nasce desabilitado no HTML e só habilita aqui, com o clique já ligado: em runner lento o toque cedo demais se perdia (CI da PR #36).
  botaoPosicao.disabled = false;
  botaoPosicao.addEventListener('click', () => {
    dizer('');
    pedirPosicao(navigator.geolocation, (centro) => {
      recentralizado = true;
      mapa.jumpTo({ center: centro });
    }, dizer);
  });
}

const TEMPO_LIMITE_PADRAO_MS = 15000;

// Achado real (review PR #36, Qodo, média): falha de carregamento vale para as três regiões; consulta e ficha não ficam pedindo um toque que não responde.
function falharRegioes(estado, texto) {
  for (const id of ['camadas', 'consulta', 'ficha']) definirEstado(id, estado, texto);
}

async function carregarCamadas(mapa, alvo, imagem) {
  definirEstado('camadas', 'carregando');
  const controle = new AbortController();
  const prazo = Number(alvo.dataset.camadasTempoLimite) || TEMPO_LIMITE_PADRAO_MS;
  const relogio = setTimeout(() => controle.abort(), prazo); // achado real (review PR #36, Sourcery, média): sem prazo o "Carregando…" nunca acabava
  const FALHA = 'Não foi possível carregar as camadas.';
  try {
    // Achado real (review PR #36, Qodo e Sourcery, média): `manual`, porque sessão expirada responde redirecionamento ao login e seguir devolveria HTML com 200.
    const resposta = await fetch(alvo.dataset.camadasUrl, {
      credentials: 'same-origin', headers: { Accept: 'application/geo+json' }, redirect: 'manual', signal: controle.signal,
    });
    if (resposta.type === 'opaqueredirect') {
      window.location.assign(`/entrar?proximo=${encodeURIComponent(window.location.pathname)}&expirou=1`);
      return;
    }
    let estado = estadoDaResposta(resposta.status);
    let colecao;
    if (estado === 'pronto') {
      colecao = validarColecao(await resposta.json());
      estado = estadoDaResposta(resposta.status, colecao.features.length);
    }
    if (estado !== 'pronto') {
      falharRegioes(estado, estado === 'erro' ? FALHA : undefined);
      return;
    }
    ligarCamadas(mapa, alvo, colecao, imagem);
  } catch {
    falharRegioes('erro', FALHA); // rede, prazo, JSON quebrado, forma errada ou erro ao desenhar
  } finally {
    clearTimeout(relogio);
  }
}

// Sem prazo, um módulo ou uma sessão presos seguram a criação do mapa inteiro, neutro e camadas incluídos (review PR #43).
export const PRAZO_FUNDO_MS = 12000;
export function comPrazo(promessa, ms) {
  let relogio;
  const estouro = new Promise((_, rejeitar) => { relogio = setTimeout(() => rejeitar(new Error('prazo do fundo esgotado')), ms); });
  return Promise.race([promessa, estouro]).finally(() => clearTimeout(relogio));
}

// Fundo online opcional: a página só entrega chave e módulo com a flag ligada. O módulo vem do atributo, então este
// arquivo não conhece o provedor (A10). Falha na sessão = fundo neutro e aviso, nunca mapa quebrado (R12).
// Atribuições e o aviso de corte ficam no rodapé da região do mapa, fora do quadro (o painel de camadas não as cobre em tela estreita).
const regiaoDoMapa = (alvo) => alvo.closest('.regiao-mapa') ?? alvo.parentElement;

// Aviso do fundo em região própria: o `[data-mapa-mensagem]` é da posição do aparelho, que o apaga ao clicar (review PR #43, Qodo).
function avisarFundo(alvo, texto) {
  const caixa = alvo.parentElement.querySelector('[data-mapa-fundo-aviso]');
  if (!caixa) return;
  caixa.querySelector('.ag-aviso-texto').textContent = texto;
  caixa.hidden = false;
}

// Nome do fundo que fica de pé quando o online cai ou nem abre: o do pacote da fazenda, ou o neutro sem pacote (R9).
const nomeDoFundo = (troca) => (troca.estado().ativo === 'proprio' ? 'fundo do mapa da fazenda' : 'fundo neutro');

async function carregarFundoOnline(alvo, troca) {
  const { fundoOnlineChave: chave, fundoOnlineModulo: modulo } = alvo.dataset;
  if (!chave || !modulo) return null;
  try {
    return await comPrazo((async () => (await import(modulo)).criarFundo({ chave }))(), PRAZO_FUNDO_MS);
  } catch {
    alvo.dataset.fundoOnlineErro = 'sim';
    avisarFundo(alvo, `O fundo do mapa está indisponível. Mostrando o ${nomeDoFundo(troca)}.`);
    return null;
  }
}

// O satélite só carrega quando a pessoa o liga: cada tile do fundo online é cobrado, então quem abre a fazenda para outra coisa não paga.
// Antes do clique o mapa tem só o fundo de base (o da fazenda, ou o neutro sem pacote): 0 sessão, 0 tile. Depois de ligado, o cache que o provedor
// autoriza (HTTP, pelos cabeçalhos, 24 h) segue valendo: tile fresco aparece mesmo sem rede. Faltando serviço (sem rede, sessão
// recusada, cota), o satélite se desliga inteiro e o fundo de base volta; fundo online e fundo próprio nunca juntos (D088; R9, R10,
// R22 da 004b), por `troca-fundo.js`. O segmentado "Fundo do mapa" (componentes/segmentado.html) tem as duas opções; a de base volta por ele.
// Devolve `habilitar` (mapa pronto) e `desligar(texto)`; `{fundo}` no texto vira o nome do fundo que ficou.
function prepararSatelite(mapa, alvo, troca, aoMudar) {
  const opcoes = document.querySelector('.ag-mapa-fundo-seletor');
  const satelite = opcoes?.querySelector('[data-valor="satelite"]');
  if (!satelite) return { habilitar() {}, desligar() {} };
  const base = opcoes.querySelector('[data-valor="base"]');
  const atribuicao = regiaoDoMapa(alvo).querySelector('[data-mapa-atribuicao]');
  const marcar = (ativa) => {
    satelite.setAttribute('aria-pressed', String(ativa === 'satelite'));
    base.setAttribute('aria-pressed', String(ativa === 'base'));
  };
  satelite.disabled = true; // nasce desabilitado: habilita com o mapa pronto
  let desejado = 'base'; // a última escolha da pessoa: o satélite só entra se ela ainda o quer quando o fundo chega
  async function ligar() {
    satelite.disabled = true;
    const online = await carregarFundoOnline(alvo, troca);
    if (!online) {
      satelite.disabled = false; // `carregarFundoOnline` já avisou; a pessoa pode tentar de novo
      return;
    }
    if (desejado !== 'satelite') {
      online.parar?.(); // carregado à toa: não renova sessão nem consulta crédito
      satelite.disabled = false;
      return;
    }
    troca.usarOnline(online);
    atribuicao.hidden = false;
    online.aoCriarMapa(mapa, { dados: atribuicao.querySelector('[data-atribuicao-dados]') });
    alvo.parentElement.querySelector('[data-mapa-fundo-aviso]')?.setAttribute('hidden', '');
    delete alvo.dataset.fundoOnlineErro; // recuperou: o erro da tentativa anterior não vale mais (achado Sourcery, baixa)
    delete alvo.dataset.fundoOnlineSessao;
    alvo.dataset.mapaSatelite = 'sim';
    satelite.disabled = false;
    marcar('satelite');
    aoMudar();
  }
  function voltar() {
    troca.usarProprio({ manual: true });
    atribuicao.hidden = true;
    alvo.dataset.mapaSatelite = 'nao';
    marcar('base');
    alvo.parentElement.querySelector('[data-mapa-fundo-aviso]')?.setAttribute('hidden', '');
    aoMudar();
  }
  function desligar(texto) {
    if (troca.estado().ativo !== 'online') return;
    troca.falhouOnline(); // para o fundo online (sem renovar sessão nem consultar crédito) e recoloca o da fazenda
    atribuicao.hidden = true;
    alvo.dataset.mapaSatelite = 'nao';
    marcar('base');
    satelite.disabled = false;
    avisarFundo(alvo, texto.replace('{fundo}', nomeDoFundo(troca)));
    aoMudar();
  }
  // Falha que escapa de `carregarFundoOnline` (ex.: ao pôr o fundo no mapa): sem o `catch`, o satélite ficaria desabilitado e o fundo pela metade.
  // Se o fundo online já tinha entrado no `troca`, `desligar` devolve o de base; se a falha veio antes, só o aviso e o botão voltam.
  const FALHA_SATELITE = 'O satélite não abriu. Mostrando o {fundo}.';
  satelite.addEventListener('click', () => {
    desejado = 'satelite';
    if (troca.estado().ativo === 'online') return;
    ligar().catch(() => {
      satelite.disabled = false;
      if (troca.estado().ativo === 'online') desligar(FALHA_SATELITE);
      else avisarFundo(alvo, FALHA_SATELITE.replace('{fundo}', nomeDoFundo(troca)));
    });
  });
  base.addEventListener('click', () => {
    desejado = 'base';
    if (troca.estado().ativo === 'online') voltar();
  });
  return {
    habilitar() { satelite.disabled = false; },
    desligar,
  };
}

export const nomeDaOrtofoto = (ortofoto) => (ortofoto.capturadaEm ? `Ortofoto (captura em ${dataPtBr(ortofoto.capturadaEm)})` : 'Ortofoto');

// Pacote da fazenda (004b R7, R8): protocolo `pmtiles://`, estilo compartilhado e as duas fontes. Qualquer falha aqui deixa o mapa no
// fundo neutro com aviso, nunca quebrado (R9); sem `data-pacote-fundo` (sem pacote, sem permissão) nada disso roda.
async function prepararPacote(maplibre, alvo) {
  const pacote = pacoteDaPagina(alvo.dataset);
  if (!pacote) return { proprio: null, imagem: null };
  try {
    return await comPrazo((async () => {
      registrarProtocolo(maplibre, globalThis.pmtiles);
      const resposta = await fetch(pacote.estilo, { credentials: 'same-origin' });
      if (!resposta.ok) throw new Error(`estilo base ${resposta.status}`);
      const estilo = validarEstilo(await resposta.json());
      const origem = window.location.origin;
      const proprio = fundoAberto({ estilo, url: pacote.fundo.url, origem });
      const imagem = pacote.ortofoto ? { ...ortofotoDoPacote({ estilo, url: pacote.ortofoto.url, origem }), nome: nomeDaOrtofoto(pacote.ortofoto), atribuicao: pacote.ortofoto.atribuicao } : null;
      return { proprio, imagem };
    })(), PRAZO_FUNDO_MS);
  } catch {
    alvo.dataset.fundoProprioErro = 'sim';
    avisarFundo(alvo, 'O fundo do mapa da fazenda está indisponível. Mostrando o fundo neutro.');
    return { proprio: null, imagem: null };
  }
}

// Atribuição do fundo ativo (R10): a do OpenStreetMap só enquanto o fundo da fazenda é o ativo; a do fundo online o `prepararSatelite` mostra.
function mostrarAtribuicaoAberta(alvo, troca) {
  const caixa = regiaoDoMapa(alvo).querySelector('[data-atribuicao-aberta]');
  alvo.dataset.fundoAtivo = troca.estado().ativo;
  if (!caixa) return;
  caixa.textContent = alvo.dataset.pacoteAtribuicao ?? '';
  caixa.hidden = troca.estado().ativo !== 'proprio';
}

// Erro de fonte do pacote: sem `tile` é o arquivo que não abriu (403, 404, rede) e o fundo da fazenda sai; com `tile` é um pedaço que
// falhou e só se avisa. A ortofoto nunca derruba o mapa.
function tratarErroDoPacote(e, alvo, troca) {
  const fundo = e.sourceId === 'fundo';
  if (fundo && !e.tile) {
    alvo.dataset.fundoProprioErro = 'sim';
    troca.falhouProprio();
    mostrarAtribuicaoAberta(alvo, troca);
    avisarFundo(alvo, 'O fundo do mapa da fazenda não abriu. Mostrando o fundo neutro.');
  } else {
    avisarFundo(alvo, fundo ? 'Parte do fundo do mapa da fazenda não carregou. As camadas seguem normais.' : 'A ortofoto não carregou. As outras camadas seguem normais.');
  }
}

async function iniciar() {
  const alvo = document.querySelector('[data-mapa]');
  if (!alvo) return;
  try {
    const maplibre = await import('./terceiros/maplibre/maplibre-gl.mjs');
    const { proprio, imagem } = await prepararPacote(maplibre, alvo);
    const mapa = criarMapa(maplibre, alvo, fundoNeutro());
    const troca = criarTroca(mapa, { proprio, antes: () => antesDaPrimeiraCamada(mapa.getStyle().layers) });
    const satelite = prepararSatelite(mapa, alvo, troca, () => mostrarAtribuicaoAberta(alvo, troca));
    alvo.mapa = mapa; // os testes de navegador projetam coordenadas e consultam o estilo por aqui
    esconderAviso(alvo);
    ligarRecentralizar(mapa);
    ligarControlesDoMapa(mapa);
    ligarRecolherCamadas();
    mapa.once('load', async () => {
      alvo.dataset.mapaFundo = mapa.getPaintProperty('fundo-neutro', 'background-color');
      troca.usarProprio();
      mostrarAtribuicaoAberta(alvo, troca);
      await carregarCamadas(mapa, alvo, imagem);
      alvo.dataset.mapaPronto = 'sim';
      satelite.habilitar();
    });
    mapa.on('error', (e) => {
      if (erroDeFontePropria(e)) {
        tratarErroDoPacote(e, alvo, troca);
        return; // fonte do pacote nunca é fatal: o neutro e as camadas seguem
      }
      if (erroDeTileDoFundo(e, troca.online()?.fontes)) {
        alvo.dataset.fundoOnlineErro = 'sim';
        const motivo = motivoParaDesligar(e.error?.status);
        if (motivo === 'sessao') {
          troca.online()?.descartarSessao?.(); // 401: esquece a guardada, a próxima ativação cria outra (review PR #44, CodeRabbit)
          satelite.desligar('A sessão do satélite não vale mais. Ative o satélite de novo.');
        } else if (motivo === 'servico') {
          satelite.desligar('Sem rede ou sem resposta do fundo online: o satélite foi desligado e o mapa voltou ao {fundo}. Ative o satélite de novo quando quiser.');
        } else {
          avisarFundo(alvo, 'Parte do fundo do mapa não carregou. As camadas seguem normais.'); // 400 e 404: sem imagem naquele ponto
        }
      }
      if (erroDoMapaEhFatal(e)) mostrarErro(alvo);
    });
  } catch {
    mostrarErro(alvo);
  }
}

if (typeof document !== 'undefined') void iniciar(); // `iniciar` captura o próprio erro
