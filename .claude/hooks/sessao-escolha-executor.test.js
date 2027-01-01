#!/usr/bin/env node
// Suíte do sessao-escolha-executor. Cobre a pergunta de executor sem padrão gravado, o aviso de
// padrão já gravado (sem pergunta de novo), e a volta à pergunta com payload inválido, session_id
// hostil ou estado quebrado.
//
// Rodar só este arquivo: `node --test .claude/hooks/sessao-escolha-executor.test.js`.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOK = path.join(__dirname, 'sessao-escolha-executor.js');
const harness = require('./harness-executor-gate.js');

function homeTemp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sessao-escolha-executor-'));
}

function gravarEstado(home, id, conteudo) {
  const dir = path.join(home, '.claude', 'state', 'executor-padrao');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), conteudo);
}

function rodar(entrada, home) {
  const processo = spawnSync(process.execPath, [HOOK], {
    input: entrada,
    encoding: 'utf8',
    env: { ...process.env, HOME: home },
    timeout: 5000,
  });
  assert.equal(processo.status, 0, processo.stderr);
  return JSON.parse(processo.stdout).hookSpecificOutput.additionalContext;
}

test('sem padrão gravado, pede a pergunta de executor com os rótulos na ordem certa', () => {
  const contexto = rodar(JSON.stringify({ session_id: 'sess-a', source: 'startup' }), homeTemp());
  assert.match(contexto, /Qual executor usar neste chat\?/);
  const ordem = ['Luna', 'DeepSeek', 'Haiku'].map((r) => contexto.indexOf(r));
  ordem.forEach((pos) => assert.ok(pos >= 0, 'rótulo ausente'));
  assert.deepEqual(ordem, [...ordem].sort((a, b) => a - b));
  assert.match(contexto, /AskUserQuestion/);
  assert.match(contexto, /PushNotification/);
  assert.match(contexto, /proactive/);
  assert.match(contexto, /se o primeiro prompt do mantenedor já definir o executor/i);
  assert.match(contexto, /fixo para toda esta sessão/i);
  assert.match(contexto, /uma pergunta só/i);
});

test('com padrão gravado na sessão, informa o padrão e não pede a pergunta', () => {
  const home = homeTemp();
  gravarEstado(home, 'sess-b', JSON.stringify({ padrao: 'deepseek', pedido_tarefa: null, espera: false }));
  const contexto = rodar(JSON.stringify({ session_id: 'sess-b', source: 'resume' }), home);
  assert.match(contexto, /já gravado: deepseek/);
  assert.doesNotMatch(contexto, /Haiku/);
  assert.doesNotMatch(contexto, /AskUserQuestion/);
});

test('payload vazio, JSON inválido e session_id hostil caem em pergunta', () => {
  const home = homeTemp();
  assert.match(rodar('', home), /Qual executor usar neste chat\?/);
  assert.match(rodar('{nao é json', home), /Qual executor usar neste chat\?/);
  assert.match(rodar(JSON.stringify({ session_id: '../fora' }), home), /Qual executor usar neste chat\?/);
  assert.match(rodar(JSON.stringify({ prompt: 'sem id' }), home), /Qual executor usar neste chat\?/);
});

test('estado quebrado conta como sem padrão e volta à pergunta', () => {
  const home = homeTemp();
  gravarEstado(home, 'sess-c', '{quebrado');
  assert.match(rodar(JSON.stringify({ session_id: 'sess-c' }), home), /Qual executor usar neste chat\?/);
});

test('sessão retomada com padrão legado válido não pergunta e o gate do harness aceita a escolha', () => {
  const home = homeTemp();
  gravarEstado(home, 'sess-legado', JSON.stringify({ padrao: 'luna' }));
  const contexto = rodar(JSON.stringify({ session_id: 'sess-legado', source: 'resume' }), home);
  assert.match(contexto, /já gravado: luna/);
  assert.doesNotMatch(contexto, /Qual executor usar neste chat\?/);
  assert.equal(harness.run({
    hook_event_name: 'PreToolUse', session_id: 'sess-legado', tool_name: 'Bash', tool_input: { command: 'ls' },
  }, home), null);
});

test('padrão só no estado do harness dispensa a pergunta; padrão legado fora do harness não', () => {
  const home = homeTemp();
  const dirHarness = path.join(home, '.claude', 'state', 'harness-executor');
  fs.mkdirSync(dirHarness, { recursive: true });
  fs.writeFileSync(path.join(dirHarness, 'sess-novo.json'), JSON.stringify({ executor: 'haiku', stop: false }));
  const novo = rodar(JSON.stringify({ session_id: 'sess-novo', source: 'resume' }), home);
  assert.match(novo, /já gravado: haiku/);
  assert.doesNotMatch(novo, /Qual executor usar neste chat\?/);
  gravarEstado(home, 'sess-gemini', JSON.stringify({ padrao: 'gemini-ph' }));
  assert.match(rodar(JSON.stringify({ session_id: 'sess-gemini', source: 'resume' }), home), /Qual executor usar neste chat\?/);
});

test('"use X" simples não dispensa a pergunta; só "X como padrão" dispensa', () => {
  const contexto = rodar(JSON.stringify({ session_id: 'sess-d' }), homeTemp());
  assert.match(contexto, /"X como padrão", "defina X como padrão"/);
  assert.match(contexto, /"use X" sozinho é pedido de tarefa única e não dispensa a pergunta/);
  assert.doesNotMatch(contexto, /frase "use X"/);
});
