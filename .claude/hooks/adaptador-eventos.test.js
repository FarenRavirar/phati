#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { adaptarEvento } = require('./adaptador-executor.js');
const harness = require('./harness-executor-gate.js');

const RAIZ = path.join(__dirname, '..', '..');

function comEnv(env, fn) {
  const antigos = new Map(Object.keys(env).map((chave) => [chave, process.env[chave]]));
  for (const [chave, valor] of Object.entries(env)) {
    if (valor === undefined) delete process.env[chave];
    else process.env[chave] = valor;
  }
  try { return fn(); } finally {
    for (const [chave, valor] of antigos) {
      if (valor === undefined) delete process.env[chave];
      else process.env[chave] = valor;
    }
  }
}

function fixture(dir, evento, matcher, corpo) {
  const script = path.join(dir, `${evento}-${Math.random().toString(16).slice(2)}.js`);
  fs.writeFileSync(script, corpo);
  const settingsPath = path.join(dir, 'settings.json');
  fs.writeFileSync(settingsPath, JSON.stringify({ hooks: { [evento]: [{ matcher, hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}` }] }] } }));
  return settingsPath;
}

test('UserPromptSubmit coleta additionalContext e respeita matcher', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-evento-ups-'));
  try {
    const settingsPath = fixture(dir, 'UserPromptSubmit', undefined, `
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'contexto-1' } }));
    `);
    const r = adaptarEvento('UserPromptSubmit', { hook_event_name: 'UserPromptSubmit', prompt: 'oi', cwd: RAIZ }, { settingsPath });
    assert.equal(r.decisao, 'allow');
    assert.equal(r.additionalContext, 'contexto-1');
    const settingsMatcher = fixture(dir, 'PostToolUse', 'Edit', `
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'so-edit' } }));
    `);
    assert.equal(adaptarEvento('PostToolUse', { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: {}, cwd: RAIZ }, { settingsPath: settingsMatcher }).additionalContext, '');
    assert.equal(adaptarEvento('PostToolUse', { hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: {}, cwd: RAIZ }, { settingsPath: settingsMatcher }).additionalContext, 'so-edit');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PostToolUse e Stop aceitam decision block e falham fechado em erro sem decisão', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-evento-block-'));
  try {
    const settingsPath = fixture(dir, 'PostToolUse', 'Edit', `
      process.stdout.write(JSON.stringify({ decision: 'block', reason: 'corrija' }));
    `);
    let r = adaptarEvento('PostToolUse', { hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: {}, cwd: RAIZ }, { settingsPath });
    assert.equal(r.decisao, 'block');
    assert.match(r.motivo, /corrija/);
    const stopExit2 = fixture(dir, 'Stop', undefined, `process.stderr.write('pare e corrija'); process.exit(2);`);
    r = adaptarEvento('Stop', { hook_event_name: 'Stop', session_id: 's1', cwd: RAIZ }, { settingsPath: stopExit2 });
    assert.equal(r.decisao, 'block');
    assert.match(r.motivo, /pare e corrija/);
    const falha = fixture(dir, 'Stop', undefined, `process.stderr.write('quebrou'); process.exit(1);`);
    r = adaptarEvento('Stop', { hook_event_name: 'Stop', session_id: 's1', cwd: RAIZ }, { settingsPath: falha });
    assert.equal(r.decisao, 'block');
    assert.match(r.motivo, /quebrou/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('evento desconhecido e payload inválido são negados; saída inválida no Stop bloqueia', () => {
  assert.equal(adaptarEvento('Qualquer', {}, {}).decisao, 'deny');
  assert.equal(adaptarEvento('Stop', null, {}).decisao, 'deny');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-evento-invalido-'));
  try {
    const settingsPath = fixture(dir, 'Stop', undefined, `process.stdout.write('texto puro');`);
    const r = adaptarEvento('Stop', { hook_event_name: 'Stop', session_id: 's1', cwd: RAIZ }, { settingsPath });
    assert.equal(r.decisao, 'block');
    assert.match(r.motivo, /saída inválida/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('integração: UserPromptSubmit com settings real grava executor escolhido no HOME informado', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-evento-real-'));
  try {
    const id = 'sess-evento-real';
    const r = adaptarEvento('UserPromptSubmit', {
      hook_event_name: 'UserPromptSubmit',
      session_id: id,
      prompt: 'Luna como padrão',
      cwd: RAIZ,
      transcript_path: null,
    }, { env: { ...process.env, HOME: home }, cwd: RAIZ });
    assert.equal(r.decisao, 'allow');
    const arquivo = path.join(home, '.claude', 'state', 'harness-executor', `${id}.json`);
    assert.equal(JSON.parse(fs.readFileSync(arquivo, 'utf8')).executor, 'luna');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('harness-executor-gate libera o executor adaptado (PHATI_EXECUTOR_ADAPTADOR=1) sem estado da sessão, mantendo as travas', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-evento-harness-'));
  try {
    const payload = { hook_event_name: 'PreToolUse', session_id: 'sx', tool_name: 'Bash', tool_input: { command: 'ls' } };
    assert.notEqual(harness.run(payload, home), null);
    comEnv({ PHATI_EXECUTOR_ADAPTADOR: '1' }, () => {
      assert.equal(harness.run(payload, home), null);
      const estado = harness.run({ ...payload, tool_name: 'Edit', tool_input: { file_path: path.join(home, '.claude/state/harness-executor/sx.json') } }, home);
      assert.equal(estado.hookSpecificOutput.permissionDecision, 'deny');
      assert.equal(harness.run({ ...payload, tool_input: { command: 'opencode run x' } }, home).hookSpecificOutput.permissionDecision, 'deny');
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
