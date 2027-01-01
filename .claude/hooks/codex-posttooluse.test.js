#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const post = require('./codex-posttooluse.js');

const RAIZ = path.join(__dirname, '..', '..');
const POST = path.join(__dirname, 'codex-posttooluse.js');

function homeTemp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'codex-posttooluse-'));
}

function rodar(entrada, home, extraEnv = {}) {
  return spawnSync(process.execPath, [POST], {
    input: typeof entrada === 'string' ? entrada : JSON.stringify(entrada),
    cwd: RAIZ, encoding: 'utf8',
    env: { ...process.env, HOME: home, PHATI_EXECUTOR_ATIVO: '', ...extraEnv },
    timeout: 10000,
  });
}

test('codex-posttooluse normaliza shell/apply_patch e adapta hooks de settings', () => {
  assert.equal(post.normalizar({ tool_name: 'shell', tool_input: { command: 'ls' }, cwd: RAIZ }).tool_name, 'Bash');
  assert.equal(post.normalizar({ tool_name: 'apply_patch', tool_input: {}, cwd: RAIZ }).tool_name, 'Edit');
  assert.equal(post.normalizar(null), null);
  const dir = homeTemp();
  try {
    const settingsPath = path.join(dir, 'settings.json');
    const hook = path.join(dir, 'hook.js');
    fs.writeFileSync(hook, `process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'ctx' }, decision: 'block', reason: 'corrige' }));`);
    fs.writeFileSync(settingsPath, JSON.stringify({ hooks: { PostToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(hook)}` }] }] } }));
    const r = post.executar({
      hook_event_name: 'PostToolUse', tool_name: 'apply_patch', tool_input: { command: 'x' },
      tool_response: {}, cwd: RAIZ,
    }, { settingsPath });
    assert.equal(r.decisao, 'block');
    assert.equal(r.motivo, 'corrige');
    assert.equal(r.additionalContext, 'ctx');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('codex-posttooluse nega payload inválido e emite bloco com motivo', () => {
  for (const payload of [null, [], {}, { tool_input: {}, cwd: RAIZ },
    { tool_name: 'Bash', tool_input: [], cwd: RAIZ }, { tool_name: 'Bash', tool_input: {} }]) {
    const r = post.executar(payload);
    assert.equal(r.decisao, 'deny', JSON.stringify(payload));
    assert.match(r.motivo, /payload inválido/);
  }
  const saida = [];
  const original = process.stdout.write;
  process.stdout.write = (texto) => { saida.push(texto); return true; };
  try {
    post.emitir({ decisao: 'block', motivo: 'corrige', additionalContext: 'ctx' });
  } finally {
    process.stdout.write = original;
  }
  assert.deepEqual(JSON.parse(saida.join('')), {
    decision: 'block', reason: 'corrige',
    hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: 'ctx' },
  });
});

test('codex-posttooluse processo: JSON inválido bloqueia e hook real de sugestões registra estado', () => {
  const home = homeTemp();
  try {
    const invalido = rodar('{', home);
    assert.equal(invalido.status, 0);
    assert.equal(JSON.parse(invalido.stdout).decision, 'block');
    const id = 'codex-post-sessao';
    const r = rodar({
      hook_event_name: 'PostToolUse', session_id: id, tool_name: 'Bash',
      tool_input: { command: 'echo oi' },
      tool_response: { stdout: 'sugestão: instalar plugin de teste', stderr: '' },
      cwd: RAIZ,
    }, home);
    assert.equal(r.status, 0, r.stderr);
    const estado = path.join(home, '.claude', 'state', 'sugestoes-pendentes', `${id}.json`);
    assert.equal(fs.existsSync(estado), true, r.stdout + r.stderr);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('codex-posttooluse ignora projeto alheio sem rodar hooks do phati', () => {
  const home = homeTemp();
  const alheio = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-posttooluse-alheio-'));
  try {
    const payload = {
      hook_event_name: 'PostToolUse', session_id: 'sess-outro', tool_name: 'Bash',
      tool_input: { command: 'echo oi' },
      tool_response: { stdout: 'sugestão: instalar plugin de teste', stderr: '' },
      cwd: alheio,
    };
    const r = rodar(payload, home);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, '');
    assert.equal(post.executar(payload).decisao, 'allow');
    assert.equal(fs.existsSync(path.join(home, '.claude', 'state')), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(alheio, { recursive: true, force: true });
  }
});
