#!/usr/bin/env node
// Suíte do suite-completa-gate. Cobre a negação da suíte completa local, as liberações (arquivo, pacote, CI, marcador do
// mantenedor) e a falha aberta (entrada que não é Bash ou não é JSON). Rodar só este arquivo:
// `node --test .claude/hooks/suite-completa-gate.test.js`.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { decidir } = require('./suite-completa-gate.js');

const HOOK = path.join(__dirname, 'suite-completa-gate.js');
const RAIZ = path.join(__dirname, '..', '..');

function bash(command) {
  return { tool_name: 'Bash', tool_input: { command }, cwd: RAIZ };
}

const SEM_CI = {};

test('nega a suíte completa local em todas as formas sem alvo', () => {
  const comandos = [
    'npm run testes',
    'npm run testes:navegador',
    'npx turbo run testes:python',
    'turbo run testes:python testes:node testes:flock testes:navegador tipos',
    'rtk npm run testes',
    'bash -c "npm run testes"',
    'cd servidor && npm run testes',
  ];
  for (const comando of comandos) {
    const negar = decidir(bash(comando), SEM_CI);
    assert.ok(negar, `deveria negar: ${comando}`);
    assert.equal(negar.permissionDecision, 'deny');
    assert.match(negar.permissionDecisionReason, /npm run testes:python -- -- <caminho>/);
    assert.match(negar.permissionDecisionReason, /CI da PR/);
  }
});

test('libera o runner Rust quando há specs Rust explícitos e nega sem alvo', () => {
  assert.equal(decidir(bash('bash scripts/turbo/testes-navegador-rust.sh navegador/rust-mapa-ui.spec.js'), SEM_CI), null);
  const negar = decidir(bash('bash scripts/turbo/testes-navegador-rust.sh'), SEM_CI);
  assert.ok(negar);
  assert.equal(negar.permissionDecision, 'deny');
});

test('libera o arquivo alterado, o pacote e os tipos', () => {
  const comandos = [
    'npm run testes:python -- -- servidor/projeto/testes/test_particao.py',
    'npm run testes:node -- --filter=@phati/scripts',
    'npm run tipos',
  ];
  for (const comando of comandos) {
    assert.equal(decidir(bash(comando), SEM_CI), null, `não deveria negar: ${comando}`);
  }
});

test('libera node --test com arquivos explícitos e checagem de sintaxe (bash -n, node --check)', () => {
  const comandos = [
    'node --test scripts/turbo/limites.test.js',
    'node --test scripts/turbo/limites.test.js scripts/turbo/lista-testes-node.test.js',
    'node --test .claude/hooks/suite-completa-gate.test.js',
    'bash -n scripts/turbo/lib.sh',
    'bash -n scripts/turbo/testes-python.sh',
    'sh -n scripts/turbo/testes-afetados.sh',
    'node --check .claude/hooks/suite-completa-gate.js',
  ];
  for (const comando of comandos) {
    assert.equal(decidir(bash(comando), SEM_CI), null, `não deveria negar: ${comando}`);
  }
});

test('nega node --test sem alvo, por pasta e por glob', () => {
  const comandos = [
    'node --test',
    'node --test scripts/turbo/',
    "node --test 'scripts/turbo/*.test.js'",
    'bash scripts/turbo/testes-python.sh',
    'npm run testes:node',
  ];
  for (const comando of comandos) {
    const negar = decidir(bash(comando), SEM_CI);
    assert.ok(negar, `deveria negar: ${comando}`);
    assert.equal(negar.permissionDecision, 'deny');
  }
});

test('libera tudo no runner do CI (variável CI definida)', () => {
  assert.equal(decidir(bash('npm run testes'), { CI: 'true' }), null);
});

test('libera com o marcador do mantenedor no próprio comando', () => {
  assert.equal(decidir(bash('PHATI_SUITE_LOCAL=mantenedor npm run testes'), SEM_CI), null);
});

test('marcador parcial ou com outro valor não libera', () => {
  for (const comando of ['PHATI_SUITE_LOCAL=sim npm run testes', 'echo PHATI_SUITE_LOCAL=mantenedor2 && npm run testes']) {
    assert.ok(decidir(bash(comando), SEM_CI), `deveria negar: ${comando}`);
  }
});

test('ignora ferramenta que não é Bash e comando vazio', () => {
  assert.equal(decidir({ tool_name: 'Read', tool_input: { file_path: 'a' } }, SEM_CI), null);
  assert.equal(decidir(bash('   '), SEM_CI), null);
  assert.equal(decidir({ tool_name: 'Bash', tool_input: {} }, SEM_CI), null);
});

test('falha aberta: JSON inválido no stdin sai com 0 e sem saída', () => {
  const processo = spawnSync(process.execPath, [HOOK], { input: '{nao-json', encoding: 'utf8' });
  assert.equal(processo.status, 0);
  assert.equal(processo.stdout.trim(), '');
});

test('CLI: comando de suíte completa imprime deny em JSON com rc 0', () => {
  const entrada = JSON.stringify(bash('npm run testes'));
  const processo = spawnSync(process.execPath, [HOOK], { input: entrada, encoding: 'utf8', env: { ...process.env, CI: '' } });
  assert.equal(processo.status, 0);
  const saida = JSON.parse(processo.stdout);
  assert.equal(saida.hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(saida.hookSpecificOutput.hookEventName, 'PreToolUse');
});
