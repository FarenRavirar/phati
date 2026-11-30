// Executa o casca.js real com um DOM mínimo: gaveta, seletor de escopo, Esc e a ausência de casca. Sem pacote novo: `node:test`.
const test = require('node:test');
const assert = require('node:assert/strict');
const { iniciarCasca } = require('./casca.js');

const aguardar = () => new Promise((resolver) => setImmediate(resolver));

// Nó mínimo: `hidden`, atributos e ouvintes; `querySelector` devolve o filho previsto, `closest` vale para o alvo do clique.
function no(tipo, { filhos = {}, atributos = {}, hidden = false, pai = null, marcas = [], offsetParent = {} } = {}) {
  const ouvintes = {};
  const n = {
    tipo, tagName: tipo.toUpperCase(), hidden, atributos, dataset: {}, filhos, pai, foco: 0, marcas, offsetParent, innerHTML: '', value: '',
    setAttribute(nome, valor) { n.atributos[nome] = String(valor); },
    removeAttribute(nome) { delete n.atributos[nome]; },
    hasAttribute(nome) { return nome in n.atributos; },
    addEventListener(evento, funcao) { (ouvintes[evento] = ouvintes[evento] || []).push(funcao); },
    dispara(evento, alvo = n) { for (const f of ouvintes[evento] || []) f({ key: evento.replace('keydown', ''), target: alvo }); },
    focus() { n.foco += 1; },
    querySelector(seletor) { return filhos[seletor] || null; },
    closest(seletor) {
      for (let atual = n; atual; atual = atual.pai) if (atual.tipo === seletor || atual.marcas.includes(seletor)) return atual;
      return null;
    },
  };
  return n;
}

// Documento com a casca: botão Abrir menu, fundo, sidebar com um link, botão e lista do seletor.
function casca() {
  const link = no('a');
  const abrir = no('button', { atributos: { 'data-abrir-menu': '' }, hidden: true });
  const fundo = no('div');
  const botao = no('button', { hidden: true });
  const lista = no('div', { hidden: true });
  const resumo = no('summary');
  // Link do seletor de escopo, escondido: o foco da gaveta não pode cair nele (o `a` genérico responde a ele).
  const linkEscondido = no('a', { hidden: true });
  const sidebar = no('aside', { filhos: { '.ag-nav-principal a': link, a: linkEscondido } });
  link.pai = sidebar;
  const raiz = no('div', { filhos: {
    '[data-abrir-menu]': abrir, '[data-gaveta-fundo]': fundo, '.ag-sidebar': sidebar,
    '[data-escopo-abrir]': botao, '[data-escopo-lista]': lista, '.ag-sidebar-resumo': resumo,
  } });
  const ouvintesDoDocumento = {};
  const documento = {
    querySelector(seletor) { return seletor === '.ag-casca' ? raiz : null; },
    addEventListener(evento, funcao) { (ouvintesDoDocumento[evento] = ouvintesDoDocumento[evento] || []).push(funcao); },
    tecla(tecla) { for (const f of ouvintesDoDocumento.keydown || []) f({ key: tecla }); },
  };
  return { documento, raiz, abrir, fundo, botao, lista, link, linkEscondido, sidebar, resumo };
}

test('a gaveta abre pelo botão, leva o foco ao primeiro link e marca a casca', () => {
  const c = casca();
  iniciarCasca(c.documento);
  assert.equal(c.raiz.dataset.js, '');
  assert.equal(c.abrir.hidden, false);
  assert.equal(c.resumo.hidden, true);
  c.abrir.dispara('click');
  assert.equal(('gaveta' in c.raiz.dataset), true);
  assert.equal(c.abrir.atributos['aria-expanded'], 'true');
  assert.equal(c.link.foco, 1);
  assert.equal(c.linkEscondido.foco, 0); // negativo: link escondido não recebe foco
});

test('escolher um item fecha a gaveta, sem devolver o foco ao botão', () => {
  const c = casca();
  iniciarCasca(c.documento);
  c.abrir.dispara('click');
  c.sidebar.dispara('click', c.link); // o clique sobe da link até a sidebar, onde o ouvinte está
  assert.equal(('gaveta' in c.raiz.dataset), false);
  assert.equal(c.abrir.foco, 0);
});

test('clique no fundo fecha a gaveta e devolve o foco ao botão que a abriu', () => {
  const c = casca();
  iniciarCasca(c.documento);
  c.abrir.dispara('click');
  c.fundo.dispara('click');
  assert.equal(('gaveta' in c.raiz.dataset), false);
  assert.equal(c.abrir.foco, 1);
});

test('Esc fecha a gaveta aberta e devolve o foco ao botão', () => {
  const c = casca();
  iniciarCasca(c.documento);
  c.abrir.dispara('click');
  c.documento.tecla('Escape');
  assert.equal(('gaveta' in c.raiz.dataset), false);
  assert.equal(c.abrir.foco, 1);
});

test('Esc sem nada aberto não mexe em foco nem estado (negativo)', () => {
  const c = casca();
  iniciarCasca(c.documento);
  c.documento.tecla('Escape');
  assert.equal(c.abrir.foco, 0);
  assert.equal(c.botao.foco, 0);
});

test('tecla que não é Esc não fecha a gaveta (negativo)', () => {
  const c = casca();
  iniciarCasca(c.documento);
  c.abrir.dispara('click');
  c.documento.tecla('Enter');
  assert.equal(('gaveta' in c.raiz.dataset), true);
});

test('o seletor de escopo abre e fecha pelo botão e marca aria-expanded', () => {
  const c = casca();
  iniciarCasca(c.documento);
  c.botao.dispara('click');
  assert.equal(c.lista.hidden, false);
  assert.equal(c.botao.atributos['aria-expanded'], 'true');
  c.botao.dispara('click');
  assert.equal(c.lista.hidden, true);
  assert.equal(c.botao.atributos['aria-expanded'], 'false');
});

test('Esc fecha o seletor e devolve o foco ao botão dele, sem tocar na gaveta', () => {
  const c = casca();
  iniciarCasca(c.documento);
  c.botao.dispara('click');
  c.abrir.dispara('click');
  c.documento.tecla('Escape');
  assert.equal(c.lista.hidden, true);
  assert.equal(c.botao.foco, 1);
  assert.equal(('gaveta' in c.raiz.dataset), true);
});

test('sem casca na página, nada é ligado e nada quebra (negativo)', () => {
  const sem = { querySelector: () => null, addEventListener() { throw new Error('não deveria ligar ouvinte'); } };
  assert.equal(iniciarCasca(sem), null);
});

// Casca com sino e busca: o documento guarda os ouvintes de teclado e de clique; `rede` e `temporizador` substituem o
// `fetch` e o `setTimeout` reais, então cada teste decide quando a resposta e o prazo chegam.
function documentoCom(raiz) {
  const ouvintes = {};
  return {
    querySelector(seletor) { return seletor === '.ag-casca' ? raiz : null; },
    addEventListener(evento, funcao) { (ouvintes[evento] = ouvintes[evento] || []).push(funcao); },
    tecla(key, { alvo = null, ctrlKey = false, metaKey = false, altKey = false } = {}) {
      const evento = { key, target: alvo, ctrlKey, metaKey, altKey, prevenido: false, preventDefault() { this.prevenido = true; } };
      for (const f of ouvintes.keydown || []) f(evento);
      return evento;
    },
    clique(alvo) { for (const f of ouvintes.click || []) f({ target: alvo }); },
  };
}

function rede() {
  const chamadas = [];
  const fetch = (url, opcoes) => new Promise((resolve, reject) => chamadas.push({ url, opcoes, resolve, reject }));
  return { fetch, chamadas };
}

const resposta = ({ ok = true, redirected = false, texto = '' } = {}) => ({ ok, redirected, text: async () => texto });

function temporizador() {
  const agendados = [];
  return {
    agendar(funcao, ms) { const t = { funcao, ms, cancelado: false, rodou: false }; agendados.push(t); return t; },
    cancelar(t) { if (t) t.cancelado = true; },
    agendados,
    // Roda o que ainda não foi cancelado nem rodou: o prazo da busca que a última tecla deixou de pé.
    rodar() { for (const t of agendados) if (!t.cancelado && !t.rodou) { t.rodou = true; t.funcao(); } },
  };
}

// Casca completa: sino (botão, painel, conteúdo com esqueleto, erro) e busca (campo, resultados, conteúdo, erro).
function cascaCompleta() {
  const link = no('a');
  const sidebar = no('aside', { filhos: { '.ag-nav-principal a': link } });
  link.pai = sidebar;
  const sinoBotao = no('button', { hidden: true });
  const sinoPainel = no('div', { hidden: true });
  const sinoConteudo = no('div');
  sinoConteudo.innerHTML = '<span class="esqueleto">carregando</span>';
  const sinoErro = no('div', { hidden: true });
  const caixaSino = no('div', { marcas: ['[data-sino-caixa]'] });
  sinoBotao.pai = caixaSino; sinoPainel.pai = caixaSino;
  sinoConteudo.pai = sinoPainel; sinoErro.pai = sinoPainel;
  const busca = no('div', { hidden: true, marcas: ['[data-busca]'] });
  const campo = no('input', { marcas: ['[data-busca-campo]'] });
  campo.pai = busca;
  const resultados = no('div', { hidden: true });
  const conteudoBusca = no('div');
  conteudoBusca.innerHTML = '<span class="esqueleto">carregando</span>';
  const erroBusca = no('div', { hidden: true });
  for (const filho of [conteudoBusca, erroBusca]) filho.pai = resultados;
  resultados.pai = busca;
  const raiz = no('div', { filhos: {
    '[data-abrir-menu]': no('button', { atributos: {}, hidden: true }), '[data-gaveta-fundo]': no('div'), '.ag-sidebar': sidebar,
    '[data-escopo-abrir]': no('button', { hidden: true }), '[data-escopo-lista]': no('div', { hidden: true }), '.ag-sidebar-resumo': no('summary'),
    '[data-sino-abrir]': sinoBotao, '[data-sino-painel]': sinoPainel, '[data-sino-conteudo]': sinoConteudo, '[data-sino-erro]': sinoErro,
    '[data-busca]': busca, '[data-busca-campo]': campo, '[data-busca-resultados]': resultados,
    '[data-busca-conteudo]': conteudoBusca, '[data-busca-erro]': erroBusca,
  } });
  const documento = documentoCom(raiz);
  const r = rede();
  const t = temporizador();
  const iniciar = () => iniciarCasca(documento, { fetch: r.fetch, setTimeout: t.agendar, clearTimeout: t.cancelar });
  return { documento, raiz, sinoBotao, sinoPainel, sinoConteudo, sinoErro, caixaSino, busca, campo, resultados, conteudoBusca, erroBusca, rede: r, temporizador: t, iniciar };
}

test('sino e busca aparecem com JS e a casca fica sem erro visível', () => {
  const c = cascaCompleta();
  c.iniciar();
  assert.equal(c.sinoBotao.hidden, false);
  assert.equal(c.busca.hidden, false);
  assert.equal(c.sinoPainel.hidden, true);
  assert.equal(c.resultados.hidden, true);
});

test('o sino busca o fragmento de /sino/ com a sessão e mostra o HTML recebido', async () => {
  const c = cascaCompleta();
  c.iniciar();
  c.sinoBotao.dispara('click');
  assert.equal(c.sinoPainel.hidden, false);
  assert.equal(c.sinoBotao.atributos['aria-expanded'], 'true');
  assert.equal(c.sinoConteudo.innerHTML, '<span class="esqueleto">carregando</span>'); // esqueleto enquanto carrega
  assert.equal(c.rede.chamadas[0].url, '/sino/');
  assert.equal(c.rede.chamadas[0].opcoes.credentials, 'same-origin');
  c.rede.chamadas[0].resolve(resposta({ texto: '<section>Convites</section>' }));
  await aguardar();
  assert.equal(c.sinoConteudo.innerHTML, '<section>Convites</section>');
  assert.equal(c.sinoErro.hidden, true);
});

test('sino com resposta redirecionada (sessão expirada) mostra erro e nunca injeta a página de login (negativo)', async () => {
  const c = cascaCompleta();
  c.iniciar();
  c.sinoBotao.dispara('click');
  c.rede.chamadas[0].resolve(resposta({ ok: true, redirected: true, texto: '<form>Entrar</form>' }));
  await aguardar();
  assert.equal(c.sinoErro.hidden, false);
  assert.equal(c.sinoConteudo.innerHTML, '');
});

test('sino com erro do servidor (500) mostra o erro (negativo)', async () => {
  const c = cascaCompleta();
  c.iniciar();
  c.sinoBotao.dispara('click');
  c.rede.chamadas[0].resolve(resposta({ ok: false, texto: 'erro' }));
  await aguardar();
  assert.equal(c.sinoErro.hidden, false);
});

test('Esc fecha o sino, devolve o foco ao botão e cancela o pedido em curso', () => {
  const c = cascaCompleta();
  c.iniciar();
  c.sinoBotao.dispara('click');
  c.documento.tecla('Escape');
  assert.equal(c.sinoPainel.hidden, true);
  assert.equal(c.sinoBotao.foco, 1);
  assert.equal(c.rede.chamadas[0].opcoes.signal.aborted, true);
});

test('clique fora fecha o sino; clique dentro dele não (negativo)', () => {
  const c = cascaCompleta();
  c.iniciar();
  c.sinoBotao.dispara('click');
  c.documento.clique(c.sinoConteudo);
  assert.equal(c.sinoPainel.hidden, false);
  c.documento.clique(c.raiz);
  assert.equal(c.sinoPainel.hidden, true);
});

test('a tecla / foca a busca quando ela está visível e impede o caractere', () => {
  const c = cascaCompleta();
  c.iniciar();
  const evento = c.documento.tecla('/', { alvo: c.raiz });
  assert.equal(c.campo.foco, 1);
  assert.equal(evento.prevenido, true);
});

test('a tecla / não age dentro de campo de texto, com modificador, ou com a busca escondida (negativos)', () => {
  const c = cascaCompleta();
  c.iniciar();
  const outroCampo = no('input');
  const sobEditavel = c.documento.tecla('/', { alvo: outroCampo });
  assert.equal(sobEditavel.prevenido, false);
  assert.equal(c.campo.foco, 0);
  const comModificador = c.documento.tecla('/', { alvo: c.raiz, ctrlKey: true });
  assert.equal(comModificador.prevenido, false);
  c.campo.offsetParent = null; // abaixo de 64rem o pacote esconde a busca por CSS
  c.documento.tecla('/', { alvo: c.raiz });
  assert.equal(c.campo.foco, 0);
});

test('a busca espera a última tecla, consulta /busca/ com o texto codificado e cancela a consulta anterior', () => {
  const c = cascaCompleta();
  c.iniciar();
  c.campo.value = 'a';
  c.campo.dispara('input');
  c.campo.value = 'ab c';
  c.campo.dispara('input');
  assert.equal(c.temporizador.agendados[0].cancelado, true);
  c.temporizador.rodar();
  assert.equal(c.rede.chamadas.length, 1);
  assert.equal(c.rede.chamadas[0].url, '/busca/?q=ab%20c');
  assert.equal(c.resultados.hidden, false);
});

test('texto vazio ou só de espaços não consulta nada e fecha os resultados (negativo)', () => {
  const c = cascaCompleta();
  c.iniciar();
  c.campo.value = '   ';
  c.campo.dispara('input');
  c.temporizador.rodar();
  assert.equal(c.rede.chamadas.length, 0);
  assert.equal(c.resultados.hidden, true);
});

test('resposta de uma consulta velha não sobrescreve a nova', async () => {
  const c = cascaCompleta();
  c.iniciar();
  c.campo.value = 'ana';
  c.campo.dispara('input');
  c.temporizador.rodar();
  c.campo.value = 'bruno';
  c.campo.dispara('input');
  c.temporizador.rodar();
  const [velha, nova] = c.rede.chamadas;
  assert.equal(velha.opcoes.signal.aborted, true);
  nova.resolve(resposta({ texto: '<p>NOVA</p>' }));
  await aguardar();
  velha.resolve(resposta({ texto: '<p>VELHA</p>' }));
  await aguardar();
  assert.equal(c.conteudoBusca.innerHTML, '<p>NOVA</p>');
});

test('busca com resposta recusada mostra erro e nunca a página de login (negativo)', async () => {
  const c = cascaCompleta();
  c.iniciar();
  c.campo.value = 'ana';
  c.campo.dispara('input');
  c.temporizador.rodar();
  c.rede.chamadas[0].resolve(resposta({ redirected: true, texto: '<form>Entrar</form>' }));
  await aguardar();
  assert.equal(c.erroBusca.hidden, false);
  assert.equal(c.conteudoBusca.innerHTML, '');
});

test('Esc fecha os resultados da busca e devolve o foco ao campo; clique fora também fecha', () => {
  const c = cascaCompleta();
  c.iniciar();
  c.resultados.hidden = false;
  c.documento.tecla('Escape');
  assert.equal(c.resultados.hidden, true);
  assert.equal(c.campo.foco, 1);
  c.resultados.hidden = false;
  c.documento.clique(c.raiz);
  assert.equal(c.resultados.hidden, true);
});

test('clique fora cancela a consulta ainda no prazo: os resultados não abrem depois (negativo)', () => {
  const c = cascaCompleta();
  c.iniciar();
  c.campo.value = 'ana';
  c.campo.dispara('input'); // resultados ainda escondidos, só o temporizador pendente
  c.documento.clique(c.raiz);
  assert.equal(c.temporizador.agendados[0].cancelado, true);
  c.temporizador.rodar();
  assert.equal(c.rede.chamadas.length, 0);
  assert.equal(c.resultados.hidden, true);
});

test('Esc cancela a consulta ainda no prazo, devolve o foco ao campo e não abre os resultados depois (negativo)', () => {
  const c = cascaCompleta();
  c.iniciar();
  c.campo.value = 'ana';
  c.campo.dispara('input');
  c.documento.tecla('Escape');
  assert.equal(c.temporizador.agendados[0].cancelado, true);
  assert.equal(c.campo.foco, 1);
  c.temporizador.rodar();
  assert.equal(c.rede.chamadas.length, 0);
  assert.equal(c.resultados.hidden, true);
});

test('Esc com busca pendente fecha a busca antes da gaveta, na mesma ordem de antes', () => {
  const c = cascaCompleta();
  c.iniciar();
  c.raiz.dataset.gaveta = '';
  c.campo.value = 'ana';
  c.campo.dispara('input');
  c.documento.tecla('Escape');
  assert.equal(('gaveta' in c.raiz.dataset), true); // a gaveta fica aberta: o Esc foi da busca
  c.documento.tecla('Escape');
  assert.equal(('gaveta' in c.raiz.dataset), false);
});
