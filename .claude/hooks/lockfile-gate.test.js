#!/usr/bin/env node
// Suíte do lockfile-gate. Rodar: `node --test lockfile-gate.test.js` dentro de .claude/hooks.
// Os caminhos são só texto: nenhum arquivo é lido ou escrito.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { decidir } = require('./lockfile-gate.js');

const HOOK = path.join(__dirname, 'lockfile-gate.js');
const RAIZ = '/home/usuario-ficticio/projeto';

function pre(tool_name, tool_input) {
  return decidir({ tool_name, tool_input });
}

test('nega Edit, Write e NotebookEdit em Cargo.lock e package-lock.json, em qualquer pasta', () => {
  assert.match(pre('Edit', { file_path: `${RAIZ}/Cargo.lock` }), /lockfile-gate.*Cargo\.lock.*cargo/);
  assert.match(pre('Write', { file_path: `${RAIZ}/crates/banco/Cargo.lock` }), /Cargo\.lock/);
  assert.match(pre('Edit', { file_path: `${RAIZ}/web/package-lock.json` }), /package-lock\.json.*npm/);
  assert.match(pre('NotebookEdit', { notebook_path: `${RAIZ}/package-lock.json` }), /package-lock\.json/);
  assert.match(pre('Write', { file_path: 'C:\\projeto\\Cargo.lock' }), /Cargo\.lock/);
});

test('permite Cargo.toml, skills-lock.json, package.json e Bash com cargo ou npm', () => {
  assert.equal(pre('Edit', { file_path: `${RAIZ}/Cargo.toml` }), null);
  assert.equal(pre('Write', { file_path: `${RAIZ}/skills-lock.json` }), null);
  assert.equal(pre('Edit', { file_path: `${RAIZ}/package.json` }), null);
  assert.equal(pre('Edit', { file_path: `${RAIZ}/Cargo.lock.bak` }), null);
  assert.equal(pre('Bash', { command: 'cargo update -p serde' }), null);
  assert.equal(pre('Bash', { command: 'npm install' }), null);
});

test('ferramenta fora do matcher, payload sem alvo e entrada inválida não são negados', () => {
  assert.equal(pre('Read', { file_path: `${RAIZ}/Cargo.lock` }), null);
  assert.equal(pre('Edit', {}), null);
  assert.equal(pre('Edit', { file_path: '' }), null);
  assert.equal(pre('Edit', { file_path: 42 }), null);
  assert.equal(decidir(null), null);
  assert.equal(decidir('texto'), null);
});

test('hook: payload vazio ou inválido sai com rc 0 e sem saída', () => {
  for (const entrada of ['', 'nao-e-json{']) {
    const r = spawnSync('node', [HOOK], { input: entrada, encoding: 'utf8' });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  }
});

test('hook: lockfile negado sai com permissionDecision deny e rc 0', () => {
  const r = spawnSync('node', [HOOK], {
    input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: `${RAIZ}/Cargo.lock` } }), encoding: 'utf8',
  });
  assert.equal(r.status, 0);
  const saida = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(saida.hookEventName, 'PreToolUse');
  assert.equal(saida.permissionDecision, 'deny');
  assert.match(saida.permissionDecisionReason, /cargo/);
});

test('hook: Cargo.toml passa sem saída', () => {
  const r = spawnSync('node', [HOOK], {
    input: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: `${RAIZ}/Cargo.toml` } }), encoding: 'utf8',
  });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});
