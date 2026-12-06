'use strict';
// Script real (`anexos.js`) contra botão e formulário mínimos: envio e ajuste de cota ocupam o botão e não repetem.
const test = require('node:test');
const assert = require('node:assert/strict');
const { marcarEnviando, liberar, iniciar, MENSAGEM_ENVIANDO } = require('./anexos.js');

function botao(texto = 'Enviar') {
  return {
    textContent: texto, disabled: false, dataset: {}, atributos: {},
    setAttribute(nome, valor) { this.atributos[nome] = String(valor); },
    removeAttribute(nome) { delete this.atributos[nome]; },
  };
}

// Formulário com `data-ocupar-botao`: guarda os ouvintes para o teste disparar `submit`.
function formulario(dataset, botaoDoForm) {
  return {
    dataset,
    ouvintes: {},
    querySelector(seletor) { return seletor === '[type="submit"]' ? botaoDoForm : null; },
    addEventListener(tipo, fn) { this.ouvintes[tipo] = fn; },
  };
}

// Documento falso: só responde ao seletor `form[data-ocupar-botao]`; qualquer outro devolve vazio (falha se a seleção mudar).
function documento(formularios) {
  const ouvintes = {};
  return {
    formularios,
    querySelectorAll(seletor) { return seletor === 'form[data-ocupar-botao]' ? formularios : []; },
    defaultView: { addEventListener(tipo, fn) { ouvintes[tipo] = fn; }, ouvintes },
  };
}

test('envio troca o texto para "Enviando…" e desabilita o botão', () => {
  const b = botao('Enviar');
  assert.equal(marcarEnviando(b), true);
  assert.equal(b.textContent, MENSAGEM_ENVIANDO);
  assert.equal(b.disabled, true);
  assert.equal(b.atributos['aria-busy'], 'true');
});

test('clique repetido com o envio em curso não reenvia', () => {
  const b = botao();
  marcarEnviando(b);
  assert.equal(marcarEnviando(b), false);
  assert.equal(b.textContent, MENSAGEM_ENVIANDO);
});

test('voltar pelo histórico libera o botão com o texto original', () => {
  const b = botao('Enviar');
  marcarEnviando(b);
  liberar(b);
  assert.equal(b.disabled, false);
  assert.equal(b.textContent, 'Enviar');
  assert.equal(b.atributos['aria-busy'], undefined);
});

test('liberar sem envio anterior não troca o texto', () => {
  const b = botao('Enviar');
  liberar(b);
  assert.equal(b.textContent, 'Enviar');
  assert.equal(b.disabled, false);
});

test('ajuste de cota usa "Salvando…" do data-mensagem-botao, e o padrão é "Enviando…"', () => {
  const salvar = botao('Salvar cota');
  const enviar = botao('Enviar');
  const doc = documento([
    formulario({ mensagemBotao: 'Salvando…' }, salvar),
    formulario({}, enviar),
  ]);
  iniciar(doc);
  doc.formularios[0].ouvintes.submit();
  doc.formularios[1].ouvintes.submit();
  assert.equal(salvar.textContent, 'Salvando…');
  assert.equal(salvar.disabled, true);
  assert.equal(enviar.textContent, MENSAGEM_ENVIANDO);
});

test('submit repetido no mesmo formulário não troca o botão de novo', () => {
  const salvar = botao('Salvar cota');
  const doc = documento([formulario({ mensagemBotao: 'Salvando…' }, salvar)]);
  iniciar(doc);
  doc.formularios[0].ouvintes.submit();
  doc.formularios[0].ouvintes.submit();
  assert.equal(salvar.textContent, 'Salvando…');
  assert.equal(salvar.disabled, true);
});

test('pageshow persistido libera o botão do formulário', () => {
  const salvar = botao('Salvar cota');
  const doc = documento([formulario({ mensagemBotao: 'Salvando…' }, salvar)]);
  iniciar(doc);
  doc.formularios[0].ouvintes.submit();
  doc.defaultView.ouvintes.pageshow({ persisted: true });
  assert.equal(salvar.disabled, false);
  assert.equal(salvar.textContent, 'Salvar cota');
});

test('página sem formulário marcado: iniciar não falha e não liga nada', () => {
  const doc = documento([]);
  iniciar(doc);
  assert.equal(doc.defaultView.ouvintes.pageshow, undefined);
});

test('formulário marcado sem botão de envio é ignorado sem erro', () => {
  const doc = documento([formulario({ mensagemBotao: 'Salvando…' }, null)]);
  iniciar(doc);
  assert.equal(doc.formularios[0].ouvintes.submit, undefined);
  assert.equal(doc.defaultView.ouvintes.pageshow, undefined);
});
