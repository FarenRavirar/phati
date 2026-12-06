'use strict';
// Script real (`anexos.js`) contra botão e formulário mínimos: envio e ajuste de cota ocupam o botão e não repetem.
const test = require('node:test');
const assert = require('node:assert/strict');
const { marcarEnviando, liberar, iniciar, sincronizarValidade, iniciarValidade, MENSAGEM_ENVIANDO } = require('./anexos.js');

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

// --- Validade do envio (achado 5): o JS só reflete o que o servidor calculou em `data-*` das opções. ----------------------
// Os testes disparam os mesmos ouvintes que `iniciarValidade` registra (`input` no campo, `change` nas duas categorias).

// Select falso: cada opção leva o `dataset` que o servidor põe no `<option>`; `selectedIndex` é a escolha da pessoa.
// `ouvintes` guarda o último `change` registrado: o teste dispara `select.ouvintes.change()` como o navegador.
function selectComOpcoes(opcoes, indice = 0) {
  return {
    options: opcoes.map((dataset) => ({ dataset })),
    selectedIndex: indice,
    ouvintes: {},
    addEventListener(tipo, fn) { this.ouvintes[tipo] = fn; },
  };
}

// Campo falso: `ouvintes` guarda o `input` registrado; a pessoa digita com `campo.value = ...; campo.ouvintes.input()`.
function campoDeValidade(valor = '') {
  return { value: valor, readOnly: false, dataset: {}, ouvintes: {}, addEventListener(tipo, fn) { this.ouvintes[tipo] = fn; } };
}

// Formulário falso com os três campos do envio pelo id; qualquer outro seletor devolve nulo.
function formularioDeEnvio(categoriaDocumento, categoriaDado, validade) {
  const campos = { '#categoria_documento_id': categoriaDocumento, '#categoria_dado_id': categoriaDado, '#validade_em': validade };
  return { querySelector(seletor) { return campos[seletor] || null; } };
}

test('trocar a categoria de documento põe a validade usual dela, quando quem envia define', () => {
  const documento = selectComOpcoes([{ validadeSugerida: '2027-01-04' }, { validadeSugerida: '2027-02-10' }]);
  const dado = selectComOpcoes([{ podeDefinirValidade: '1' }]);
  const validade = campoDeValidade('2027-01-04');
  const formulario = formularioDeEnvio(documento, dado, validade);
  iniciarValidade(formulario);
  documento.selectedIndex = 1;
  documento.ouvintes.change();
  assert.equal(validade.value, '2027-02-10');
  assert.equal(validade.readOnly, false);
});

test('data que a pessoa digitou não é trocada ao mudar a categoria de documento', () => {
  const documento = selectComOpcoes([{ validadeSugerida: '2027-01-04' }, { validadeSugerida: '2027-02-10' }]);
  const dado = selectComOpcoes([{ podeDefinirValidade: '1' }]);
  const validade = campoDeValidade('2027-01-04');
  iniciarValidade(formularioDeEnvio(documento, dado, validade));
  validade.value = '2027-03-03';
  validade.ouvintes.input(); // a pessoa digita: o `input` marca a data como editada
  documento.selectedIndex = 1;
  documento.ouvintes.change();
  assert.equal(validade.value, '2027-03-03');
});

test('quem não define a validade: campo travado no valor que o servidor impõe, mesmo com data digitada antes', () => {
  const documento = selectComOpcoes([{ validadeSugerida: '2027-01-04' }]);
  const dado = selectComOpcoes([{ podeDefinirValidade: '' }]);
  const validade = campoDeValidade('2027-09-09'); // reapresentação de erro: veio do servidor com a data digitada
  iniciarValidade(formularioDeEnvio(documento, dado, validade));
  assert.equal(validade.readOnly, true);
  assert.equal(validade.value, '2027-01-04');
});

test('trocar a categoria de dado para quem define destrava o campo; para quem não define, trava', () => {
  const documento = selectComOpcoes([{ validadeSugerida: '2027-01-04' }]);
  const dado = selectComOpcoes([{ podeDefinirValidade: '' }, { podeDefinirValidade: '1' }]);
  const validade = campoDeValidade('2027-01-04');
  iniciarValidade(formularioDeEnvio(documento, dado, validade));
  assert.equal(validade.readOnly, true);
  dado.selectedIndex = 1;
  dado.ouvintes.change();
  assert.equal(validade.readOnly, false);
  dado.selectedIndex = 0;
  dado.ouvintes.change();
  assert.equal(validade.readOnly, true);
});

test('categoria de documento sem validade usual põe o campo vazio (não informado), nunca uma data', () => {
  const documento = selectComOpcoes([{ validadeSugerida: '2027-01-04' }, { validadeSugerida: '' }]);
  const dado = selectComOpcoes([{ podeDefinirValidade: '1' }]);
  const validade = campoDeValidade('2027-01-04');
  iniciarValidade(formularioDeEnvio(documento, dado, validade));
  documento.selectedIndex = 1;
  documento.ouvintes.change();
  assert.equal(validade.value, '');
});

test('reapresentação de erro com data digitada diferente da sugestão mantém a data ao iniciar', () => {
  const documento = selectComOpcoes([{ validadeSugerida: '2027-01-04' }]);
  const dado = selectComOpcoes([{ podeDefinirValidade: '1' }]);
  const validade = campoDeValidade('2027-03-03');
  iniciarValidade(formularioDeEnvio(documento, dado, validade));
  assert.equal(validade.value, '2027-03-03');
  assert.equal(validade.dataset.editadaPelaPessoa, '1');
});

test('valor igual à sugestão não conta como digitado: trocar a categoria atualiza o campo', () => {
  const documento = selectComOpcoes([{ validadeSugerida: '2027-01-04' }, { validadeSugerida: '2027-02-10' }]);
  const dado = selectComOpcoes([{ podeDefinirValidade: '1' }]);
  const validade = campoDeValidade('2027-01-04');
  iniciarValidade(formularioDeEnvio(documento, dado, validade));
  assert.equal(validade.dataset.editadaPelaPessoa, '');
  documento.selectedIndex = 1;
  documento.ouvintes.change();
  assert.equal(validade.value, '2027-02-10');
});

test('sugestão automática gravada limpa a marca de digitada: a próxima troca de categoria volta a valer', () => {
  const documento = selectComOpcoes([{ validadeSugerida: '2027-01-04' }, { validadeSugerida: '2027-02-10' }]);
  const dado = selectComOpcoes([{ podeDefinirValidade: '1' }, { podeDefinirValidade: '' }]);
  const validade = campoDeValidade('2027-01-04');
  iniciarValidade(formularioDeEnvio(documento, dado, validade));
  validade.value = '2027-03-03';
  validade.ouvintes.input(); // digitada
  dado.selectedIndex = 1; // quem não define: o servidor impõe a sugestão, que sobrescreve a digitada
  dado.ouvintes.change();
  assert.equal(validade.value, '2027-01-04');
  assert.equal(validade.dataset.editadaPelaPessoa, '');
  dado.selectedIndex = 0; // de volta a quem define: a data digitada antes não volta
  dado.ouvintes.change();
  documento.selectedIndex = 1;
  documento.ouvintes.change();
  assert.equal(validade.value, '2027-02-10');
});

test('categoria de documento sem `options` não quebra: a sugestão vira vazia', () => {
  const documento = { options: undefined, selectedIndex: 0, ouvintes: {}, addEventListener() {} };
  const dado = selectComOpcoes([{ podeDefinirValidade: '1' }]);
  const validade = campoDeValidade('2027-01-04');
  sincronizarValidade(formularioDeEnvio(documento, dado, validade));
  assert.equal(validade.value, '');
});

test('iniciar liga o formulário de envio marcado e sincroniza a validade logo no carregamento', () => {
  const documento = selectComOpcoes([{ validadeSugerida: '2027-02-10' }]);
  const dado = selectComOpcoes([{ podeDefinirValidade: '' }]);
  const validade = campoDeValidade('');
  const formulario = formularioDeEnvio(documento, dado, validade);
  const doc = {
    querySelectorAll(seletor) { return seletor === 'form[data-validade-envio]' ? [formulario] : []; },
    defaultView: { addEventListener() {} },
  };
  iniciar(doc);
  assert.equal(validade.value, '2027-02-10');
  assert.equal(validade.readOnly, true);
});
