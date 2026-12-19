#!/usr/bin/env node
'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const hook = require('./lembrete-revisao-antes-teste.js');
const delta = require('../../scripts/revisao-delta.js');
const revisao = require('../../scripts/revisao-pre-commit.js');

const TMP = [];
const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'teste',
  GIT_AUTHOR_EMAIL: 'teste@exemplo.invalid',
  GIT_COMMITTER_NAME: 'teste',
  GIT_COMMITTER_EMAIL: 'teste@exemplo.invalid',
};

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, env: ENV, encoding: 'utf8' }).trim();
}

function repoComMudanca() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lembrete-revisao-teste-'));
  TMP.push(dir);
  git(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, 'arquivo.js'), 'um\n');
  fs.writeFileSync(path.join(dir, 'arquivo.test.js'), '');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'base');
  fs.writeFileSync(path.join(dir, 'arquivo.js'), 'dois\n');
  git(dir, 'add', 'arquivo.js');
  return dir;
}

function entrada(cwd, command = 'node --test arquivo.test.js') {
  return { tool_name: 'Bash', cwd, tool_input: { command } };
}

function saida(cwd, command) {
  const processo = execFileSync(process.execPath, [path.join(__dirname, 'lembrete-revisao-antes-teste.js')], {
    cwd,
    env: ENV,
    input: JSON.stringify(entrada(cwd, command)),
    encoding: 'utf8',
  });
  return processo.trim() ? JSON.parse(processo) : null;
}

after(() => {
  for (const dir of TMP) fs.rmSync(dir, { recursive: true, force: true });
});

test('com diff não revisado e comando de teste emite lembrete', () => {
  const dir = repoComMudanca();
  const resultado = saida(dir);
  assert.equal(resultado.hookSpecificOutput.additionalContext, hook.MENSAGEM);
});

test('com revisão do estado atual não emite lembrete', () => {
  const dir = repoComMudanca();
  const plano = delta.planejarRevisao(dir);
  const tree = revisao.git(dir, ['write-tree']).out.toString('utf8').trim();
  assert.equal(delta.gravarRegistro(dir, {
    head: revisao.git(dir, ['rev-parse', 'HEAD']).out.toString('utf8').trim(),
    tree,
    lockHash: revisao.hashLock(dir),
    achadosAbertos: [],
    revisaoCompleta: false,
  }), true);
  assert.equal(plano.modo, 'completa');
  assert.equal(saida(dir), null);
});

test('comando que não é teste não emite lembrete', () => {
  const dir = repoComMudanca();
  assert.equal(saida(dir, 'node --check arquivo.js'), null);
});

test('erro do planejar não emite lembrete', () => {
  const dir = repoComMudanca();
  const original = delta.planejarRevisao;
  delta.planejarRevisao = () => { throw new Error('falha de teste'); };
  try {
    assert.equal(hook.precisaLembrete(entrada(dir)), false);
  } finally {
    delta.planejarRevisao = original;
  }
});

// Mutação: remover a checagem de revisão deve fazer este caso emitir.
test('regressão: a revisão feita é a barreira do lembrete', () => {
  const dir = repoComMudanca();
  const tree = revisao.git(dir, ['write-tree']).out.toString('utf8').trim();
  delta.gravarRegistro(dir, {
    head: revisao.git(dir, ['rev-parse', 'HEAD']).out.toString('utf8').trim(),
    tree,
    lockHash: revisao.hashLock(dir),
    achadosAbertos: [],
    revisaoCompleta: false,
  });
  assert.equal(hook.precisaLembrete(entrada(dir)), false);
});
