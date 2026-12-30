'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { processar, extrair } = require('./sugestoes-pendentes.js');
function caso(fn) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-sugestoes-'));
  const run = (payload) => processar(payload, home);
  const ler = (id = 'sessao') => JSON.parse(fs.readFileSync(path.join(home, '.claude/state/sugestoes-pendentes', `${id}.json`), 'utf8'));
  try { fn(run, ler); } finally { fs.rmSync(home, { recursive: true, force: true }); }
}
const prompt = (texto) => ({ hook_event_name: 'UserPromptSubmit', session_id: 'sessao', prompt: texto });
const stop = (active = false) => ({ hook_event_name: 'Stop', session_id: 'sessao', stop_hook_active: active });
test('feliz: coleta sugestão em prosa e Stop bloqueia listando-a como dado', () => caso((run, ler) => {
  run(prompt('Sugestão: adicionar uma checagem de limite.'));
  const saida = run(stop());
  assert.equal(saida.decision, 'block'); assert.match(saida.reason, /adicionar uma checagem de limite/); assert.equal(ler().pendentes.length, 1);
}));
test('feliz: pergunta que cita sugestão e recebe resposta remove pendência', () => caso((run, ler) => {
  run(prompt('Recomendo atualizar plugin alfa para resolver compatibilidade.'));
  run({ hook_event_name: 'PostToolUse', session_id: 'sessao', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Atualizar plugin alfa para resolver compatibilidade?', options: [] }] }, tool_response: { answers: { x: 'Não agora' } } });
  assert.equal(ler().pendentes.length, 0); assert.equal(run(stop()), null);
}));
test('feliz: captura sugestão dentro do retorno de agente em content estruturado', () => caso((run, ler) => {
  run({ hook_event_name: 'PostToolUse', session_id: 'sessao', tool_name: 'Agent', tool_response: { content: [{ type: 'text', text: 'Sugiro limitar a repetição de chamadas.' }] } });
  assert.equal(ler().pendentes.length, 1);
  assert.match(ler().pendentes[0], /limitar a repetição/);
}));
test('infeliz: código e diff com palavras-gatilho não geram pendência', () => {
  assert.deepEqual(extrair('```js\n// Sugestão: refatorar\n```\n+ Sugestão: mudar arquivo\ndiff --git x y\nconst sugiro = true;'), []);
});
test('infeliz: Stop ativo não entra em laço; teto libera e pendência volta no turno seguinte', () => caso((run, ler) => {
  run(prompt('Achado não bloqueante: revisar timeout da fila.'));
  assert.equal(run(stop(true)), null);
  assert.equal(run(stop()).decision, 'block'); assert.equal(run(stop()).decision, 'block'); assert.equal(run(stop()).decision, 'block'); assert.equal(run(stop()), null);
  assert.equal(ler().pendentes.length, 1);
  assert.equal(run(stop()).decision, 'block');
}));
test('infeliz: payload sem sessão ou payload inválido não altera estado', () => caso((run) => {
  assert.equal(run({ hook_event_name: 'UserPromptSubmit', prompt: 'Sugestão: x' }), null);
  assert.equal(run(null), null);
}));
