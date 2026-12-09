'use strict';
// Script real `mapa-sentinela.js` rodado num contexto isolado: mostra o aviso só quando o módulo `mapa.js` falha.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const CAMINHO = path.join(__dirname, 'mapa-sentinela.js');

class HTMLScriptElement {}

function montar({ comMapa = true } = {}) {
  const ouvintes = [];
  const aviso = { hidden: true };
  const mapa = { dataset: {} };
  const documento = {
    querySelector(seletor) {
      if (seletor === '[data-mapa]') return comMapa ? mapa : null;
      if (seletor === '[data-mapa-aviso]') return aviso;
      return null;
    },
  };
  const janela = {
    addEventListener(tipo, fn, captura) { ouvintes.push({ tipo, fn, captura }); },
  };
  const contexto = vm.createContext({ window: janela, document: documento, HTMLScriptElement });
  vm.runInContext(fs.readFileSync(CAMINHO, 'utf8'), contexto, { filename: CAMINHO });
  const disparar = (evento) => ouvintes.filter((o) => o.tipo === 'error').forEach((o) => o.fn(evento));
  return { aviso, mapa, janela, ouvintes, disparar };
}

function scriptComOrigem(src) {
  const el = Object.create(HTMLScriptElement.prototype);
  el.src = src;
  return el;
}

test('registra um ouvinte de erro com captura', () => {
  const { ouvintes } = montar();
  assert.equal(ouvintes.length, 1);
  assert.equal(ouvintes[0].tipo, 'error');
  assert.equal(ouvintes[0].captura, true);
});

test('falha de carregamento do mapa.js mostra o aviso e marca o erro no mapa', () => {
  const c = montar();
  c.disparar({ target: scriptComOrigem('https://app.local/static/projeto/mapa.js') });
  assert.equal(c.aviso.hidden, false);
  assert.equal(c.mapa.dataset.mapaErro, 'sim');
});

test('falha ao rodar o mapa.js (erro sem alvo de script, com filename) também mostra o aviso', () => {
  const c = montar();
  c.disparar({ target: c.janela, filename: 'https://app.local/static/projeto/mapa.js' });
  assert.equal(c.aviso.hidden, false);
});

test('erro de outro script não mostra o aviso (caminho infeliz: arquivo diferente)', () => {
  const c = montar();
  c.disparar({ target: scriptComOrigem('https://app.local/static/projeto/casca.js') });
  c.disparar({ target: c.janela, filename: 'https://app.local/static/projeto/casca.js' });
  assert.equal(c.aviso.hidden, true);
  assert.equal(c.mapa.dataset.mapaErro, undefined);
});

test('sem o elemento do mapa na página, a falha não quebra o script', () => {
  const c = montar({ comMapa: false });
  assert.doesNotThrow(() => c.disparar({ target: scriptComOrigem('https://app.local/static/projeto/mapa.js') }));
  assert.equal(c.aviso.hidden, false);
});
