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
  run({ hook_event_name: 'PostToolUse', session_id: 'sessao', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Atualizar plugin alfa para resolver compatibilidade?', options: [] }] }, tool_response: { answers: { 'Atualizar plugin alfa para resolver compatibilidade?': 'Não agora' } } });
  assert.equal(ler().pendentes.length, 0); assert.equal(run(stop()), null);
}));
test('feliz: captura sugestão dentro do retorno de agente em content estruturado', () => caso((run, ler) => {
  run({ hook_event_name: 'PostToolUse', session_id: 'sessao', tool_name: 'Agent', tool_response: { content: [{ type: 'text', text: 'Sugiro limitar a repetição de chamadas.' }] } });
  assert.equal(ler().pendentes.length, 1);
  assert.match(ler().pendentes[0], /limitar a repetição/);
}));
test('infeliz: código e diff com palavras-gatilho não geram pendência', () => {
  assert.deepEqual(extrair('```js\n// Sugestão: refatorar\n```\ndiff --git x y\n+ Sugestão: mudar arquivo\nconst sugiro = true;'), []);
});
test('feliz: itens Markdown com sugestões são coletados sem confundir com diff', () => {
  assert.deepEqual(extrair('- Sugestão: reduzir o timeout da fila.\n* Sugiro registrar métricas.'), [
    'Sugestão: reduzir o timeout da fila.',
    'Sugiro registrar métricas.',
  ]);
  assert.deepEqual(extrair('diff --git a/x b/x\n+ Sugestão: mudar arquivo\n- Sugiro outra coisa.'), []);
});
test('infeliz: pergunta com palavra genérica não remove outra sugestão', () => caso((run, ler) => {
  run(prompt('Sugestão: reduzir o timeout da fila.'));
  run({ hook_event_name: 'PostToolUse', session_id: 'sessao', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Qual sugestão de layout prefere?', options: [] }] }, tool_response: { answers: { x: 'A primeira' } } });
  assert.equal(ler().pendentes.length, 1);
  assert.equal(run(stop()).decision, 'block');
}));
test('feliz: sugestões Markdown consecutivas sem pontuação ficam separadas', () => {
  assert.deepEqual(extrair('- Sugestão: restringir concorrência\n- Sugestão: registrar métricas'), [
    'Sugestão: restringir concorrência',
    'Sugestão: registrar métricas',
  ]);
});
test('feliz: pergunta que repete ação e alvo completos baixa a sugestão', () => caso((run, ler) => {
  run(prompt('Recomendo atualizar o plugin MCP do GitHub.'));
  run({ hook_event_name: 'PostToolUse', session_id: 'sessao', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Atualizar o plugin MCP do GitHub?', options: [] }] }, tool_response: { answers: { 'Atualizar o plugin MCP do GitHub?': 'Sim' } } });
  assert.equal(ler().pendentes.length, 0);
}));
test('infeliz: pergunta que só repete parte da ação mantém a sugestão', () => caso((run, ler) => {
  run(prompt('Recomendo atualizar o plugin MCP do GitHub.'));
  run({ hook_event_name: 'PostToolUse', session_id: 'sessao', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Atualizar o plugin?', options: [] }] }, tool_response: { answers: { 'Atualizar o plugin MCP do GitHub?': 'Sim' } } });
  assert.equal(ler().pendentes.length, 1);
}));
test('feliz: continuação em prosa permanece parte da sugestão', () => {
  assert.deepEqual(extrair('Sugestão: reduzir o timeout da fila\nsomente para tarefas em segundo plano.'), [
    'Sugestão: reduzir o timeout da fila\nsomente para tarefas em segundo plano.',
  ]);
});
test('feliz: rótulo não bloqueante não vira requisito de citação', () => caso((run, ler) => {
  run(prompt('Achado não bloqueante: reduzir o timeout da fila.'));
  run({ hook_event_name: 'PostToolUse', session_id: 'sessao', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Reduzir o timeout da fila?', options: [] }] }, tool_response: { answers: { 'Reduzir o timeout da fila?': 'Sim' } } });
  assert.equal(ler().pendentes.length, 0);
}));
test('infeliz: citação do alvo errado mantém pendência', () => caso((run, ler) => {
  run(prompt('Sugestão: atualizar o plugin MCP.'));
  run({ hook_event_name: 'PostToolUse', session_id: 'sessao', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Devemos atualizar a documentação do plugin MCP?', options: [] }] }, tool_response: { answers: { 'Qual ajuste devemos aplicar à fila?': 'Reduzir o timeout da fila' } } });
  assert.equal(ler().pendentes.length, 1);
}));
test('infeliz: perguntas diferentes não combinam para baixar pendência', () => caso((run, ler) => {
  run(prompt('Sugestão: usar API X.'));
  run({ hook_event_name: 'PostToolUse', session_id: 'sessao', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Como usar isso?', options: [] }, { question: 'Qual API?', options: [] }] }, tool_response: { answers: { x: 'Sim' } } });
  assert.equal(ler().pendentes.length, 1);
}));
test('feliz: sugestões consecutivas em prosa ficam separadas', () => {
  assert.deepEqual(extrair('Sugestão: restringir concorrência\nSugestão: registrar métricas.'), [
    'Sugestão: restringir concorrência',
    'Sugestão: registrar métricas.',
  ]);
});
test('infeliz: palavra-alvo parcial dentro de outra palavra não baixa pendência', () => caso((run, ler) => {
  run(prompt('Sugestão: usar Redis.'));
  run({ hook_event_name: 'PostToolUse', session_id: 'sessao', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Devemos usar RedisCluster?', options: [] }] }, tool_response: { answers: { x: 'Sim' } } });
  assert.equal(ler().pendentes.length, 1);
}));
test('feliz: opção escolhida da pergunta pode citar a sugestão', () => caso((run, ler) => {
  run(prompt('Sugestão: reduzir o timeout da fila.'));
  run({ hook_event_name: 'PostToolUse', session_id: 'sessao', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Qual ajuste devemos aplicar à fila?', options: [{ label: 'Reduzir o timeout da fila', description: 'Recomendado' }] }] }, tool_response: { answers: { 'Qual ajuste devemos aplicar à fila?': 'Reduzir o timeout da fila' } } });
  assert.equal(ler().pendentes.length, 0);
}));
test('infeliz: resposta de outra pergunta não baixa sugestão citada por opção', () => caso((run, ler) => {
  run(prompt('Sugestão: reduzir o timeout da fila.'));
  run({ hook_event_name: 'PostToolUse', session_id: 'sessao', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Qual ajuste da fila?', options: [{ label: 'Reduzir o timeout da fila', description: 'Recomendado' }] }, { question: 'Quando publicar?', options: [] }] }, tool_response: { answers: { 'Quando publicar?': 'Amanhã' } } });
  assert.equal(ler().pendentes.length, 1);
}));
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
