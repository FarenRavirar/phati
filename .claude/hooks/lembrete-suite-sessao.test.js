#!/usr/bin/env node
// Suíte do lembrete-suite-sessao. Cobre o lembrete no primeiro prompt de cada
// sessão, o silêncio nos prompts seguintes da mesma sessão, a nova sessão e a
// falha aberta para payload inválido.
//
// Rodar só este arquivo: `node --test .claude/hooks/lembrete-suite-sessao.test.js`.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOK = path.join(__dirname, 'lembrete-suite-sessao.js');
const ESTADO = fs.mkdtempSync(path.join(os.tmpdir(), 'lembrete-suite-sessao-'));

function rodar(payload, id = 'sessao-a') {
  const entrada = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const processo = spawnSync(process.execPath, [HOOK], {
    input: entrada,
    encoding: 'utf8',
    env: { ...process.env, PHATI_LEMBRETE_SUITE_DIR: path.join(ESTADO, id) },
  });
  assert.equal(processo.status, 0);
  const saida = processo.stdout.trim();
  return saida ? JSON.parse(saida) : null;
}

test('primeiro prompt da sessão recebe o lembrete da regra', () => {
  const saida = rodar({ session_id: 'sessao-a', prompt: 'oi' });
  const especifico = saida.hookSpecificOutput;
  assert.equal(especifico.hookEventName, 'UserPromptSubmit');
  assert.match(especifico.additionalContext, /suíte completa/);
  assert.match(especifico.additionalContext, /fim total/);
  assert.match(especifico.additionalContext, /arquivo alterado/);
  assert.match(especifico.additionalContext, /mantenedor/);
});

test('prompt seguinte da mesma sessão não repete o lembrete', () => {
  assert.equal(rodar({ session_id: 'sessao-a', prompt: 'de novo' }), null);
});

test('sessão nova recebe o lembrete de novo', () => {
  const saida = rodar({ session_id: 'sessao-b', prompt: 'oi' }, 'sessao-b');
  assert.match(saida.hookSpecificOutput.additionalContext, /suíte completa/);
});

test('sem session_id o lembrete não some', () => {
  const saida = rodar({ prompt: 'sem id' }, 'sem-id');
  assert.match(saida.hookSpecificOutput.additionalContext, /suíte completa/);
});

test('payload inválido não atrapalha e não nega', () => {
  const saida = rodar('{nao é json', 'invalido');
  assert.equal(saida, null);
});

fs.rmSync(ESTADO, { recursive: true, force: true });
