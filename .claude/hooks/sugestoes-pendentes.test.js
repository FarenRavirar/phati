'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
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
    'Sugestão: reduzir timeout continuação sem gatilho', 'Sugiro registrar métricas.',
  ]);
});
test('infeliz: código e diff com palavras-gatilho não geram pendência', () => {
  assert.deepEqual(extrair('```js\n// Sugestão: refatorar\n```\ndiff --git x y\n+ Sugestão: mudar arquivo\nconst sugiro = true;'), []);
});
test('feliz: captura sugestão em retorno estruturado de ferramenta', () => caso((run, ler) => {
  run({ hook_event_name: 'PostToolUse', session_id: 'sessao', tool_name: 'Agent', tool_response: { content: [{ type: 'text', text: 'Sugiro limitar a repetição de chamadas.' }] } });
  assert.equal(ler().pendentes.length, 1); assert.match(run(stop()).reason, /SUG-[0-9a-f]{64}/);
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

test('feliz: sugestões diferentes têm IDs distintos e repetição idêntica é deduplicada', () => caso((run, ler) => {
  const a = 'Sugestão: uma opção.'; const b = 'Sugestão: outra opção.';
  assert.notEqual(idSugestao(a), idSugestao(b));
  run(prompt(`${a}\n${b}\n${a}`));
  assert.deepEqual(ler().pendentes.map((p) => p.texto), [a, b]);
}));
test('feliz: item seguinte separa-se e continuação permanece na sugestão', () => {
  assert.deepEqual(extrair('- Sugestão: restringir concorrência\n  somente no importador\n- Sugestão: registrar métricas'), [
    'Sugestão: restringir concorrência somente no importador', 'Sugestão: registrar métricas',
  ]);
  assert.deepEqual(extrair('- Sugestão: reduzir timeout\n- Status: em análise'), ['Sugestão: reduzir timeout']);
});
test('infeliz: pergunta genérica, alvo diferente e palavra parcial não baixam pendência', () => caso((run, ler) => {
  const linha = 'Sugestão: atualizar o plugin MCP.'; run(prompt(linha));
  run(ask('Qual sugestão de layout prefere?'));
  run(ask('Devemos atualizar a documentação do plugin MCP?'));
  run(ask('Devemos atualizar o plugin MCPCluster?'));
  assert.equal(ler().pendentes.length, 1);
  run(ask(`Atualizar o plugin MCP? ${idSugestao(linha)}`));
  assert.equal(ler().pendentes.length, 0);
}));
test('infeliz: opção não basta quando sua pergunta não tem resposta', () => caso((run, ler) => {
  run(prompt('Sugestão: reduzir o timeout da fila.'));
  run({ hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion', session_id: 'sessao',
    tool_input: { questions: [{ question: 'Qual ajuste da fila?', options: [{ label: 'Reduzir o timeout da fila' }] }] },
    tool_response: { answers: { 'Quando publicar?': 'Amanhã' } } });
  assert.equal(ler().pendentes.length, 1);
}));
test('infeliz: estado corrompido não é substituído por estado vazio', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-corrompido-'));
  const arquivoEstado = path.join(home, '.claude/state/sugestoes-pendentes/sessao.json');
  fs.mkdirSync(path.dirname(arquivoEstado), { recursive: true }); fs.writeFileSync(arquivoEstado, '{corrompido');
  try {
    assert.throws(() => processar(prompt('Sugestão: não apagar estado.'), home), /ilegível/);
    assert.equal(fs.readFileSync(arquivoEstado, 'utf8'), '{corrompido');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
test('regressão: Stop ativo ignora falha de leitura do estado', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-stop-estado-'));
  const arquivoEstado = path.join(home, '.claude/state/sugestoes-pendentes/sessao.json');
  fs.mkdirSync(path.dirname(arquivoEstado), { recursive: true });
  fs.writeFileSync(arquivoEstado, '{corrompido');
  try {
    assert.equal(processar(stop(true), home), null);
    assert.equal(fs.readFileSync(arquivoEstado, 'utf8'), '{corrompido');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
test('infeliz: perguntas independentes não combinam para baixar a mesma pendência', () => caso((run, ler) => {
  const linha = 'Sugestão: usar API X'; run(prompt(linha));
  const q1 = 'Como usar isso?'; const q2 = 'Qual API?';
  run({ hook_event_name: 'PostToolUse', tool_name: 'AskUserQuestion', session_id: 'sessao',
    tool_input: { questions: [{ question: q1 }, { question: q2 }] },
    tool_response: { answers: { [q1]: 'Sim', [q2]: 'X' } } });
  assert.equal(ler().pendentes.length, 1);
}));

test('feliz: gravações concorrentes preservam todas as sugestões da sessão', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-concorrente-'));
  const arquivo = path.join(__dirname, 'sugestoes-pendentes.js');
  const codigo = `const {processar}=require(${JSON.stringify(arquivo)}); processar({hook_event_name:'UserPromptSubmit',session_id:'sessao',prompt:process.argv[1]},process.argv[2]);`;
  try {
    await Promise.all(Array.from({ length: 12 }, (_, n) => new Promise((resolve, reject) => {
      const filho = spawn(process.execPath, ['-e', codigo, `Sugestão: item ${n}.`, home], { stdio: 'ignore' });
      filho.once('error', reject); filho.once('exit', (rc) => rc === 0 ? resolve() : reject(new Error(`filho saiu ${rc}`)));
    })));
    const estado = JSON.parse(fs.readFileSync(path.join(home, '.claude/state/sugestoes-pendentes/sessao.json'), 'utf8'));
    assert.equal(estado.pendentes.length, 12);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
test('infeliz: falha de gravação é explícita, não sucesso silencioso', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-sem-escrita-'));
  const destino = path.join(home, 'nao-diretorio'); fs.writeFileSync(destino, 'arquivo');
  const anterior = process.env.PHATI_SUGESTOES_DIR; process.env.PHATI_SUGESTOES_DIR = destino;
  try { assert.throws(() => processar(prompt('Sugestão: não perder.'), home)); }
  finally { if (anterior === undefined) delete process.env.PHATI_SUGESTOES_DIR; else process.env.PHATI_SUGESTOES_DIR = anterior; fs.rmSync(home, { recursive: true, force: true }); }
});

test('regressão: itens que colidiam no ID curto antigo continuam distintos', () => caso((run, ler) => {
  const vistos = new Map(); let par;
  for (let n = 0; n < 1000 && !par; n++) {
    const texto = `Sugestão: colisão candidata ${n}.`;
    const curto = crypto.createHash('sha256').update(texto).digest('hex').slice(0, 4);
    if (vistos.has(curto)) par = [vistos.get(curto), texto]; else vistos.set(curto, texto);
  }
  assert.ok(par, 'a busca determinística encontra uma colisão no prefixo antigo');
  assert.equal(crypto.createHash('sha256').update(par[0]).digest('hex').slice(0, 4), crypto.createHash('sha256').update(par[1]).digest('hex').slice(0, 4));
  assert.notEqual(idSugestao(par[0]), idSugestao(par[1]));
  run(prompt(par.join('\n')));
  assert.equal(ler().pendentes.length, 2);
}));
test('feliz: mais de quarenta sugestões não descartam as antigas', () => caso((run, ler) => {
  run(prompt(Array.from({ length: 45 }, (_, n) => `Sugestão: item numerado ${n}.`).join('\n')));
  assert.equal(ler().pendentes.length, 45);
  assert.match(run(stop()).reason, /item numerado 0/);
}));
