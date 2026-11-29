// Executa o agrion-componentes.js real: fechar aviso, arrastar e soltar na zona de envio, e diálogo nativo.
const test = require('node:test');
const assert = require('node:assert/strict');
const componentes = require('./agrion-componentes.js');

function camel(texto) {
  return texto.replace(/-([a-z])/g, (_, letra) => letra.toUpperCase());
}

// Casa só os seletores que o script usa: `.classe`, `[data-x-y]` e tag simples.
function casa(no, seletor) {
  if (seletor.startsWith('.')) return no.classes.includes(seletor.slice(1));
  const dado = /^\[data-([a-z-]+)\]$/.exec(seletor);
  if (dado) return camel(dado[1]) in no.dataset;
  return no.localName === seletor;
}

// Nó mínimo: `closest` sobe pelos pais; `querySelector` devolve o filho previsto no teste.
function no(tipo, { classes = [], pai = null, dataset = {}, filhos = {}, ...resto } = {}) {
  const n = {
    localName: tipo, classes, pai, dataset, filhos, atributos: {}, hidden: false, cliques: 0, fechado: 0, abertos: 0,
    ...resto,
    closest(seletor) {
      for (let atual = n; atual; atual = atual.pai) if (casa(atual, seletor)) return atual;
      return null;
    },
    querySelector: (seletor) => filhos[seletor] || null,
    classList: { contains: (classe) => classes.includes(classe) },
    setAttribute(nome, valor) { n.atributos[nome] = valor; },
    hasAttribute(nome) { return nome in n.atributos; },
    removeAttribute(nome) { delete n.atributos[nome]; },
    click() { n.cliques += 1; },
    close() { n.fechado += 1; },
    showModal() { n.abertos += 1; },
    dispatchEvent(evento) { n.disparado = evento.type; },
  };
  return n;
}

function evento(alvo, resto = {}) {
  const e = { target: alvo, prevenido: 0, ...resto };
  e.preventDefault = () => { e.prevenido += 1; };
  return e;
}

function documento(dialogos = {}, botoesFechar = [], selecao = '', copiar = [], clipboard = undefined) {
  const janelas = [];
  return {
    janelas,
    getElementById: (id) => dialogos[id] || null,
    querySelectorAll: (seletor) => {
      if (seletor === '.ag-aviso-fechar') return botoesFechar;
      return seletor === '[data-copiar-link]' ? copiar : [];
    },
    addEventListener() {},
    getSelection: () => ({ toString: () => selecao }),
    location: { href: 'https://portal.exemplo/empresa/1/fazenda/2/?aba=divisao' },
    defaultView: { open: (...args) => janelas.push(args), navigator: { clipboard } },
  };
}

// Clipboard fake: grava o que foi copiado; `falha` faz a promessa recusar (permissão negada, contexto sem HTTPS).
function area(falha = false) {
  const copiados = [];
  return {
    copiados,
    writeText(texto) {
      if (falha) return Promise.reject(new Error('negado'));
      copiados.push(texto);
      return Promise.resolve();
    },
  };
}

// Linha clicável como o HTML de `componentes/tabela.html`: a primeira célula leva o link; a segunda é texto.
function linhaComLink(destino = '/empresa/1/fazenda/2/') {
  const filhos = {};
  const linha = no('tr', { dataset: { clicavel: '' }, filhos });
  const primeira = no('td', { pai: linha });
  const segunda = no('td', { pai: linha });
  const link = no('a', { href: destino, pai: primeira });
  filhos['td:first-child a'] = link;
  return { link, linha, primeira, segunda };
}

test('Fechar aviso esconde o aviso que contém o botão; botão sem aviso não faz nada', () => {
  const aviso = no('div', { classes: ['ag-aviso'] });
  const botao = no('button', { classes: ['ag-aviso-fechar'], pai: aviso });
  assert.equal(componentes.fecharAviso(botao), true);
  assert.equal(aviso.hidden, true);
  assert.equal(componentes.fecharAviso(no('button', { classes: ['ag-aviso-fechar'] })), false);
});

test('ao carregar, o script libera o botão Fechar aviso que nasce hidden', () => {
  const botao = no('button', { classes: ['ag-aviso-fechar'], hidden: true });
  componentes.iniciar(documento({}, [botao]));
  assert.equal(botao.hidden, false);
});

test('clique na zona de envio (label) não é tratado aqui: o navegador abre o seletor sozinho (negativo)', () => {
  const zona = no('label', { classes: ['ag-envio'] });
  const e = evento(no('span', { pai: zona }));
  assert.equal(componentes.aoClicar(documento(), e), false);
  assert.equal(e.prevenido, 0);
});

test('arrastar sobre a zona marca; soltar o arquivo põe no input e avisa a troca', () => {
  const entrada = no('input');
  const zona = no('label', { classes: ['ag-envio'], filhos: { 'input[type="file"]': entrada } });
  const arrasto = evento(zona);
  assert.equal(componentes.aoArrastar(arrasto, true), true);
  assert.equal(zona.dataset.arrastando, '');
  assert.equal(arrasto.prevenido, 1);
  const arquivos = [{ name: 'camada.zip' }];
  componentes.aoSoltar(evento(zona, { dataTransfer: { files: arquivos } }));
  assert.equal(entrada.files, arquivos);
  assert.equal(entrada.disparado, 'change');
  assert.equal('arrastando' in zona.dataset, false);
});

test('soltar sem arquivo não troca o input; arrastar fora da zona não é tratado', () => {
  const entrada = no('input');
  const zona = no('label', { classes: ['ag-envio'], filhos: { 'input[type="file"]': entrada } });
  componentes.aoSoltar(evento(zona, { dataTransfer: { files: [] } }));
  assert.equal(entrada.files, undefined);
  assert.equal(entrada.disparado, undefined);
  const fora = evento(no('div'));
  assert.equal(componentes.aoArrastar(fora, true), false);
  assert.equal(fora.prevenido, 0);
});

test('soltar sem dataTransfer (navegador sem arquivo no evento) não quebra', () => {
  const entrada = no('input');
  const zona = no('label', { classes: ['ag-envio'], filhos: { 'input[type="file"]': entrada } });
  assert.equal(componentes.aoSoltar(evento(zona)), false);
  assert.equal(entrada.disparado, undefined);
});

test('link com data-dialogo-abrir abre o diálogo nativo e impede a navegação', () => {
  const dialogo = no('dialog');
  const link = no('a', { dataset: { dialogoAbrir: 'convidar' } });
  const e = evento(link);
  assert.equal(componentes.aoClicar(documento({ convidar: dialogo }), e), true);
  assert.equal(dialogo.abertos, 1);
  assert.equal(e.prevenido, 1);
});

test('sem showModal (navegador sem <dialog>) o link segue para a página de formulário', () => {
  const link = no('a', { dataset: { dialogoAbrir: 'convidar' } });
  const e = evento(link);
  assert.equal(componentes.aoClicar(documento({ convidar: {} }), e), false);
  assert.equal(e.prevenido, 0);
});

test('link para diálogo que não existe na página não abre nada', () => {
  const link = no('a', { dataset: { dialogoAbrir: 'nao-existe' } });
  const e = evento(link);
  assert.equal(componentes.aoClicar(documento(), e), false);
  assert.equal(e.prevenido, 0);
});

test('Fechar e clique no fundo fecham o diálogo; clique comum dentro dele não', () => {
  const dialogo = no('dialog');
  const botao = no('button', { dataset: { dialogoFechar: '' }, pai: dialogo });
  componentes.aoClicar(documento(), evento(botao));
  assert.equal(dialogo.fechado, 1);
  componentes.aoClicar(documento(), evento(dialogo));
  assert.equal(dialogo.fechado, 2);
  const texto = evento(no('p', { pai: dialogo }));
  assert.equal(componentes.aoClicar(documento(), texto), false);
  assert.equal(dialogo.fechado, 2);
});

test('clique no corpo da linha, em qualquer célula, vai ao link da primeira célula', () => {
  const { link, primeira, segunda } = linhaComLink('/empresa/1/fazenda/2/');
  assert.equal(componentes.aoClicar(documento(), evento(segunda)), true);
  assert.equal(componentes.aoClicar(documento(), evento(primeira)), true);
  assert.equal(link.cliques, 2);
});

test('clique no próprio link fica com o navegador: a linha não o dispara de novo (negativo)', () => {
  const { link } = linhaComLink();
  const e = evento(link);
  assert.equal(componentes.aoClicar(documento(), e), false);
  assert.equal(link.cliques, 0);
  assert.equal(e.prevenido, 0);
});

test('botão, campo, rótulo, resumo e lista dentro da linha são do próprio controle (negativo)', () => {
  const { link, segunda } = linhaComLink();
  for (const tipo of ['button', 'input', 'label', 'summary', 'select', 'textarea']) {
    assert.equal(componentes.aoClicar(documento(), evento(no(tipo, { pai: segunda }))), false, tipo);
  }
  assert.equal(link.cliques, 0);
});

test('ctrl, meta ou shift abrem o destino em nova aba, sem trocar a página atual', () => {
  const { link, segunda } = linhaComLink('/empresa/1/fazenda/2/');
  const doc = documento();
  for (const modificador of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }]) {
    assert.equal(componentes.aoClicar(doc, evento(segunda, modificador)), true);
  }
  assert.deepEqual(doc.janelas, Array(3).fill(['/empresa/1/fazenda/2/', '_blank', 'noopener']));
  assert.equal(link.cliques, 0);
});

test('botão do mouse que não é o primário segue o navegador (negativo)', () => {
  const { link, segunda } = linhaComLink();
  const doc = documento();
  assert.equal(componentes.aoClicar(doc, evento(segunda, { button: 1 })), false);
  assert.equal(link.cliques, 0);
  assert.deepEqual(doc.janelas, []);
});

test('texto selecionado na linha não vira navegação (negativo)', () => {
  const { link, segunda } = linhaComLink();
  assert.equal(componentes.aoClicar(documento({}, [], 'Fazenda Inventada A1'), evento(segunda)), false);
  assert.equal(link.cliques, 0);
});

test('linha sem marca data-clicavel, ou sem link na primeira célula, não é tratada (negativo)', () => {
  const { link } = linhaComLink();
  const semMarca = no('tr', { filhos: { 'td:first-child a': link } });
  assert.equal(componentes.aoClicar(documento(), evento(no('td', { pai: semMarca }))), false);
  const semLink = no('tr', { dataset: { clicavel: '' }, filhos: {} });
  assert.equal(componentes.aoClicar(documento(), evento(no('td', { pai: semLink }))), false);
  assert.equal(link.cliques, 0);
});

// Espera as promessas pendentes do `copiarLink` (o clipboard fake resolve ou recusa na hora).
const esperar = () => new Promise((resolver) => setImmediate(resolver));

test('Compartilhar copia o endereço da página e mostra o aviso de sucesso', async () => {
  const sucesso = no('div', { hidden: true });
  const erro = no('div', { hidden: true });
  const clipboard = area();
  const doc = documento({ 'link-copiado': sucesso, 'link-nao-copiado': erro }, [], '', [], clipboard);
  await componentes.copiarLink(doc);
  assert.deepEqual(clipboard.copiados, ['https://portal.exemplo/empresa/1/fazenda/2/?aba=divisao']);
  assert.equal(sucesso.hidden, false);
  assert.equal(erro.hidden, true);
});

test('Compartilhar com a cópia recusada mostra o erro e esconde o sucesso (negativo)', async () => {
  const sucesso = no('div', { hidden: true });
  const erro = no('div', { hidden: true });
  const doc = documento({ 'link-copiado': sucesso, 'link-nao-copiado': erro }, [], '', [], area(true));
  await componentes.copiarLink(doc);
  assert.equal(sucesso.hidden, true);
  assert.equal(erro.hidden, false);
});

test('navegador sem a API de área de transferência mostra o erro, sem quebrar (negativo)', async () => {
  const erro = no('div', { hidden: true });
  const doc = documento({ 'link-nao-copiado': erro }, [], '', [], undefined);
  await componentes.copiarLink(doc);
  assert.equal(erro.hidden, false);
});

test('clique no botão Compartilhar copia; clique fora dele não copia (negativo)', async () => {
  const clipboard = area();
  const botao = no('button', { dataset: { copiarLink: '' } });
  const doc = documento({}, [], '', [botao], clipboard);
  assert.equal(componentes.aoClicar(doc, evento(botao)), true);
  await esperar();
  assert.equal(clipboard.copiados.length, 1);
  assert.equal(componentes.aoClicar(doc, evento(no('p'))), false);
  assert.equal(clipboard.copiados.length, 1);
});

test('ao carregar, o script libera o botão Compartilhar que nasce hidden (sem JS ele segue escondido)', () => {
  const botao = no('button', { dataset: { copiarLink: '' }, hidden: true });
  componentes.iniciar(documento({}, [], '', [botao]));
  assert.equal(botao.hidden, false);
});

// Nó da árvore como `componentes/arvore.html`: o link leva a seta, e o ramo (`ul.ag-arvore`) é o irmão seguinte.
function noDaArvore({ escolhido = false, comFilhos = true } = {}) {
  const seta = no('span', { classes: ['ag-arvore-seta'], dataset: comFilhos ? { aberto: '' } : {} });
  const ramo = comFilhos ? no('ul', { classes: ['ag-arvore'] }) : null;
  const atributos = escolhido ? { 'aria-current': 'true' } : {};
  const link = no('a', { classes: ['ag-arvore-no'], atributos, nextElementSibling: ramo, filhos: { '.ag-arvore-seta': seta } });
  seta.pai = link;
  return { link, seta, ramo, nome: no('span', { pai: link }) };
}

test('seta de nó com filhos recolhe o ramo sem seguir o link, e a segunda abre de novo', () => {
  const { link, seta, ramo } = noDaArvore();
  const e = evento(seta);
  assert.equal(componentes.aoClicar(documento(), e), true);
  assert.equal(e.prevenido, 1); // o link em volta da seta não navega
  assert.equal(ramo.hidden, true);
  assert.equal(link.atributos['aria-expanded'], 'false');
  assert.equal('aberto' in seta.dataset, false); // a rotação da seta depende de data-aberto
  componentes.aoClicar(documento(), evento(seta));
  assert.equal(ramo.hidden, false);
  assert.equal(link.atributos['aria-expanded'], 'true');
  assert.equal(seta.dataset.aberto, '');
});

test('seta de nó sem filhos segue o link: sem ramo, o script não impede a navegação (negativo)', () => {
  const { seta } = noDaArvore({ comFilhos: false });
  const e = evento(seta);
  assert.equal(componentes.aoClicar(documento(), e), false);
  assert.equal(e.prevenido, 0);
});

test('clique no nome do nó não recolhe o ramo: o nome escolhe pelo link (negativo)', () => {
  const { ramo, nome } = noDaArvore();
  const e = evento(nome);
  assert.equal(componentes.aoClicar(documento(), e), false);
  assert.equal(e.prevenido, 0);
  assert.equal(ramo.hidden, false);
});

test('alternarNo com estado fixo abre ou recolhe como pedido, sem inverter', () => {
  const { link, seta, ramo } = noDaArvore();
  assert.equal(componentes.alternarNo(link, false), true);
  assert.equal(componentes.alternarNo(link, false), true); // já recolhido: continua recolhido
  assert.equal(ramo.hidden, true);
  componentes.alternarNo(link, true);
  assert.equal(ramo.hidden, false);
  assert.equal(seta.dataset.aberto, '');
});

test('alternarNo em nó sem ramo não mexe em nada e avisa que não tratou (negativo)', () => {
  const { link, seta } = noDaArvore({ comFilhos: false });
  assert.equal(componentes.alternarNo(link), false);
  assert.equal(link.atributos['aria-expanded'], undefined);
  assert.equal('aberto' in seta.dataset, false);
});

test('seta para a direita abre e para a esquerda recolhe, com o teclado; a tecla é consumida', () => {
  const { link, ramo } = noDaArvore();
  const esquerda = evento(link, { key: 'ArrowLeft' });
  assert.equal(componentes.aoTeclarNo(esquerda), true);
  assert.equal(esquerda.prevenido, 1);
  assert.equal(ramo.hidden, true);
  assert.equal(componentes.aoTeclarNo(evento(link, { key: 'ArrowRight' })), true);
  assert.equal(ramo.hidden, false);
});

test('teclas que não são setas, nó sem filhos e foco fora da árvore não são tratados (negativo)', () => {
  const { link, ramo } = noDaArvore();
  assert.equal(componentes.aoTeclarNo(evento(link, { key: 'Enter' })), false);
  assert.equal(ramo.hidden, false);
  const folha = noDaArvore({ comFilhos: false }).link;
  const e = evento(folha, { key: 'ArrowLeft' });
  assert.equal(componentes.aoTeclarNo(e), false);
  assert.equal(e.prevenido, 0);
  assert.equal(componentes.aoTeclarNo(evento(no('button'), { key: 'ArrowLeft' })), false);
});

test('ao carregar, o nó escolhido nasce recolhido e os demais com filhos abertos; folha não ganha estado', () => {
  const escolhido = noDaArvore({ escolhido: true });
  const aberto = noDaArvore();
  const folha = noDaArvore({ comFilhos: false });
  const doc = { querySelectorAll: (seletor) => (seletor === '.ag-arvore-no' ? [escolhido.link, aberto.link, folha.link] : []) };
  componentes.iniciarArvore(doc);
  assert.equal(escolhido.ramo.hidden, true);
  assert.equal(escolhido.link.atributos['aria-expanded'], 'false');
  assert.equal('aberto' in escolhido.seta.dataset, false);
  assert.equal(aberto.ramo.hidden, false);
  assert.equal(aberto.link.atributos['aria-expanded'], 'true');
  assert.equal(folha.link.atributos['aria-expanded'], undefined);
});
