#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const RAIZ = path.join(__dirname, '..', '..');
const ALVO = path.join(__dirname, 'codex-pretooluse.js');
const { normalizar, emitir } = require('./codex-pretooluse.js');

process.stdin.removeAllListeners('data');
process.stdin.removeAllListeners('end');
process.stdin.pause();

function executar(payload, envExtra = {}) {
  const entrada = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const processo = spawnSync('node', [ALVO], {
    input: entrada,
    encoding: 'utf8',
    env: { ...process.env, PHATI_APROVADOS: '', ...envExtra },
  });
  return { status: processo.status, json: JSON.parse(processo.stdout) };
}

function capturarEmitir(veredito) {
  const original = process.stdout.write;
  let capturado = '';
  process.stdout.write = (trecho) => { capturado += trecho; return true; };
  try { emitir(veredito); } finally { process.stdout.write = original; }
  return JSON.parse(capturado);
}

test('normalizar mapeia shell para Bash e apply_patch para Edit', () => {
  assert.equal(normalizar({ tool_name: 'shell', tool_input: { command: 'ls' }, cwd: '/x' }).tool_name, 'Bash');
  assert.equal(normalizar({ tool_name: 'apply_patch', tool_input: {}, cwd: '/x' }).tool_name, 'Edit');
  assert.equal(normalizar({ tool_name: 'Bash', tool_input: {}, cwd: '/x' }).tool_name, 'Bash');
});

test('normalizar preserva tool_input e cwd sem mutar o original', () => {
  const original = { tool_name: 'shell', tool_input: { command: 'ls' }, cwd: '/tmp', extra: 'mantido' };
  const saida = normalizar(original);
  assert.deepEqual(saida.tool_input, { command: 'ls' });
  assert.equal(saida.cwd, '/tmp');
  assert.equal(saida.extra, 'mantido');
  assert.equal(original.tool_name, 'shell');
});

test('normalizar devolve null para entrada não-objeto', () => {
  for (const hostil of [null, undefined, 'texto', 42, true]) {
    assert.equal(normalizar(hostil), null);
  }
});

test('emitir deny inclui motivo', () => {
  const saida = capturarEmitir({ decisao: 'deny', motivo: 'bloqueado' });
  assert.deepEqual(saida, {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: 'bloqueado',
    },
  });
});

test('emitir allow sem reescrita passa neutro', () => {
  const saida = capturarEmitir({ decisao: 'allow' });
  assert.deepEqual(saida, { hookSpecificOutput: { hookEventName: 'PreToolUse' } });
});

test('emitir allow com reescrita leva allow e updatedInput', () => {
  const saida = capturarEmitir({ decisao: 'allow', updatedInput: { command: 'rtk git status --short' } });
  assert.equal(saida.hookSpecificOutput.permissionDecision, 'allow');
  assert.deepEqual(saida.hookSpecificOutput.updatedInput, { command: 'rtk git status --short' });
  assert.equal('permissionDecisionReason' in saida.hookSpecificOutput, false);
});

test('emitir ask vira deny com motivo', () => {
  const saida = capturarEmitir({ decisao: 'ask', motivo: 'confirmar', updatedInput: { command: 'ls' } });
  assert.equal(saida.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(saida.hookSpecificOutput.permissionDecisionReason, 'confirmar');
  assert.equal('updatedInput' in saida.hookSpecificOutput, false);
});

test('emitir deny sem motivo usa motivo obrigatório', () => {
  const saida = capturarEmitir({ decisao: 'deny', motivo: '' });
  assert.equal(saida.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(saida.hookSpecificOutput.permissionDecisionReason, 'hook sem motivo');
});

test('processo: comando permitido passa sem decisão Codex', () => {
  const { status, json } = executar({ tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: RAIZ });
  assert.equal(status, 0);
  assert.equal(json.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal('permissionDecision' in json.hookSpecificOutput, false);
  assert.equal('permissionDecisionReason' in json.hookSpecificOutput, false);
});

test('processo: shell é tratado como Bash e herda o deny', () => {
  const { json } = executar({ tool_name: 'shell', tool_input: { command: 'git push --force' }, cwd: RAIZ });
  assert.equal(json.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(json.hookSpecificOutput.permissionDecisionReason, /push --force/);
});

test('processo: decisão deny do hook é repassada', () => {
  const { json } = executar({ tool_name: 'Bash', tool_input: { command: 'git push --force' }, cwd: RAIZ });
  assert.equal(json.hookSpecificOutput.permissionDecision, 'deny');
});

test('processo: pedido ask vira deny APROVACAO_PENDENTE', () => {
  // `git merge` e não `git commit`: com o stage vazio, o revisao-pre-commit-gate nega o commit antes
  // de o ask do autorizacao-gate chegar ao adaptador, e o veredito deixa de ser o APROVACAO_PENDENTE.
  const { json } = executar({ tool_name: 'Bash', tool_input: { command: 'git merge feature-x' }, cwd: RAIZ }, { PHATI_EXECUTOR_ATIVO: '1' });
  assert.equal(json.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(json.hookSpecificOutput.permissionDecisionReason, /^APROVACAO_PENDENTE: git merge feature-x/);
});

test('processo: JSON quebrado falha fechado', () => {
  for (const bruto of ['{', '']) {
    const { status, json } = executar(bruto);
    assert.equal(status, 0);
    assert.equal(json.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(json.hookSpecificOutput.permissionDecisionReason, /JSON/);
  }
});

test('processo: campo ausente falha fechado', () => {
  const casos = [
    { tool_input: { command: 'ls' }, cwd: RAIZ },
    { tool_name: 'Bash', cwd: RAIZ },
    { tool_name: 'Bash', tool_input: { command: 'ls' } },
  ];
  for (const payload of casos) {
    const { json } = executar(payload);
    assert.equal(json.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(json.hookSpecificOutput.permissionDecisionReason, /payload inválido/);
  }
});

test('processo: valor hostil falha fechado', () => {
  const casos = [
    { tool_name: 'Bash', tool_input: 'hostil', cwd: RAIZ },
    { tool_name: 'Bash', tool_input: ['ls'], cwd: RAIZ },
    { tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: 42 },
    [],
    null,
  ];
  for (const payload of casos) {
    const { json } = executar(payload);
    assert.equal(json.hookSpecificOutput.permissionDecision, 'deny');
  }
});

test('processo: projeto alheio passa neutro, sem deny nem reescrita', () => {
  const alheio = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-pretooluse-alheio-'));
  try {
    const { status, json } = executar({
      tool_name: 'Bash', tool_input: { command: 'git push --force' }, cwd: alheio,
    });
    assert.equal(status, 0);
    assert.equal(json.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.equal('permissionDecision' in json.hookSpecificOutput, false);
    assert.equal('permissionDecisionReason' in json.hookSpecificOutput, false);
    assert.equal(require('./codex-pretooluse.js').executar({
      tool_name: 'Bash', tool_input: { command: 'git push --force' }, cwd: alheio,
    }).decisao, 'allow');
  } finally {
    fs.rmSync(alheio, { recursive: true, force: true });
  }
});
