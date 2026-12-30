'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { processar, extrair, idSugestao } = require('./sugestoes-pendentes.js');
function caso(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-sugestoes-'));
  const run = (payload) => processar(payload, home);
  const ler = (id = 'sessao') => JSON.parse(fs.readFileSync(path.join(home, '.claude/state/sugestoes-pendentes', `${id}.json`), 'utf8'));
  try { fn(run, ler); } finally { fs.rmSync(home, { recursive: true, force: true }); }
}
const prompt = (texto) => ({ hook_event_name: 'UserPromptSubmit', session_id: 'sessao', prompt: texto });
const stop = (active = false) => ({ hook_event_name: 'Stop', session_id: 'sessao', stop_hook_active: active });
function ask(question, resposta = 'Sim') {
  return { hook_event_name: 'PostToolUse', session_id: 'sessao', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question, options: [] }] }, tool_response: { answers: { [question]: resposta } } };
}
test('feliz: Stop lista identificador e texto integral da linha-gatilho', () => caso((run, ler) => {
  const linha = 'Sugestão: adicionar uma checagem de limite. Com teste negativo.';
  run(prompt(linha));
  const saida = run(stop());
  assert.equal(saida.decision, 'block'); assert.match(saida.reason, new RegExp(idSugestao(linha))); assert.match(saida.reason, /Com teste negativo/);
  assert.deepEqual(ler().pendentes, [{ id: idSugestao(linha), texto: linha }]);
}));
test('feliz: pergunta respondida com ID remove pendência', () => caso((run, ler) => {
  const linha = 'Recomendo atualizar plugin alfa para resolver compatibilidade.';
  run(prompt(linha)); const id = idSugestao(linha);
  run(ask(`Aplicar a recomendação ${id}?`));
  assert.equal(ler().pendentes.length, 0); assert.equal(run(stop()), null);
}));
test('infeliz: sem ID explícito, citação integral não remove pendência', () => caso((run, ler) => {
  const linha = 'Recomendo atualizar plugin alfa para resolver compatibilidade.';
  run(prompt(linha)); run(ask(linha));
  assert.equal(ler().pendentes.length, 1);
}));
test('infeliz: ID em pergunta sem resposta não remove pendência', () => caso((run, ler) => {
  const linha = 'Sugestão: reduzir o timeout da fila.'; run(prompt(linha));
  run(ask(`Aceitar ${idSugestao(linha)}?`, ''));
  assert.equal(ler().pendentes.length, 1);
}));
test('feliz: marcador de lista Markdown não altera ID', () => {
  const linha = 'Sugestão: reduzir o timeout da fila.';
  assert.equal(idSugestao(linha), idSugestao(`- ${linha}`));
  assert.deepEqual(extrair(`- ${linha}\n* Sugiro registrar métricas.`), [linha, 'Sugiro registrar métricas.']);
});
test('feliz: cada linha que casa um gatilho permanece uma pendência inteira', () => {
  assert.deepEqual(extrair('Sugestão: reduzir timeout\ncontinuação sem gatilho\nSugiro registrar métricas.'), [
    'Sugestão: reduzir timeout', 'Sugiro registrar métricas.',
  ]);
});
test('infeliz: código e diff com palavras-gatilho não geram pendência', () => {
  assert.deepEqual(extrair('```js\n// Sugestão: refatorar\n```\ndiff --git x y\n+ Sugestão: mudar arquivo\nconst sugiro = true;'), []);
});
test('feliz: captura sugestão em retorno estruturado de ferramenta', () => caso((run, ler) => {
  run({ hook_event_name: 'PostToolUse', session_id: 'sessao', tool_name: 'Agent', tool_response: { content: [{ type: 'text', text: 'Sugiro limitar a repetição de chamadas.' }] } });
  assert.equal(ler().pendentes.length, 1); assert.match(run(stop()).reason, /SUG-[0-9a-f]{4}/);
}));
test('infeliz: pergunta genérica e Stop ativo não baixam pendência', () => caso((run, ler) => {
  run(prompt('Sugestão: reduzir o timeout da fila.'));
  run(ask('Qual sugestão prefere?')); assert.equal(ler().pendentes.length, 1);
  assert.equal(run(stop(true)), null); assert.equal(run(stop()).decision, 'block');
}));
test('infeliz: payload sem sessão ou payload inválido não altera estado', () => caso((run) => {
  assert.equal(run({ hook_event_name: 'UserPromptSubmit', prompt: 'Sugestão: x' }), null);
  assert.equal(run(null), null);
}));
