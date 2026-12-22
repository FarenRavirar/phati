#!/usr/bin/env node
// Suíte do sessao-regra-resposta. Cobre a regra injetada em SessionStart e em SubagentStart,
// a independência do payload (vazio e JSON inválido) e o silêncio para evento desconhecido.
//
// Rodar só este arquivo: `node --test .claude/hooks/sessao-regra-resposta.test.js`.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOK = path.join(__dirname, 'sessao-regra-resposta.js');

function rodar(evento, entrada) {
  const args = evento === undefined ? [HOOK] : [HOOK, evento];
  const processo = spawnSync(process.execPath, args, { input: entrada, encoding: 'utf8', timeout: 5000 });
  assert.equal(processo.status, 0, processo.stderr);
  return processo.stdout.trim();
}

function contextoDe(saida) {
  return JSON.parse(saida).hookSpecificOutput.additionalContext;
}

test('SessionStart injeta a regra com o nome do evento', () => {
  const saida = JSON.parse(rodar('SessionStart', JSON.stringify({ session_id: 's1', source: 'startup' })));
  assert.equal(saida.hookSpecificOutput.hookEventName, 'SessionStart');
  const texto = saida.hookSpecificOutput.additionalContext;
  assert.match(texto, /no máximo 1 linha/);
  assert.match(texto, /"sim", "não", "seguindo", "continuando"/);
  assert.match(texto, /"ok", "pronto", "aguardo", "parado"/);
  assert.match(texto, /AskUserQuestion/);
  assert.match(texto, /aviso de segurança/);
});

test('SubagentStart injeta a mesma regra com o nome do evento de subagente', () => {
  const saida = JSON.parse(rodar('SubagentStart', JSON.stringify({ agent_type: 'executor' })));
  assert.equal(saida.hookSpecificOutput.hookEventName, 'SubagentStart');
  assert.equal(saida.hookSpecificOutput.additionalContext, contextoDe(rodar('SessionStart', '')));
});

test('payload vazio ou JSON inválido ainda recebe a regra', () => {
  assert.match(contextoDe(rodar('SessionStart', '')), /no máximo 1 linha/);
  assert.match(contextoDe(rodar('SubagentStart', '{nao é json')), /no máximo 1 linha/);
});

test('evento desconhecido ou ausente não injeta nada e sai com 0', () => {
  assert.equal(rodar('PreToolUse', '{}'), '');
  assert.equal(rodar(undefined, '{}'), '');
});

test('regra injetada traz o fecho do ponytail "Pulei: ... Risco: ..." na última linha, até 2 linhas', () => {
  const texto = contextoDe(rodar('SessionStart', ''));
  assert.match(texto, /fecho do ponytail, 2026-12-21/);
  assert.match(texto, /"Pulei: \.\.\. Risco: \.\.\."/);
  assert.match(texto, /até 2 linhas/);
  assert.match(texto, /sobrepõe a regra de brevidade/);
});

test('falha e saída de comando ou teste com rc citado são exceções em prosa normal', () => {
  const texto = contextoDe(rodar('SubagentStart', ''));
  assert.match(texto, /falha \(com o erro\)/);
  assert.match(texto, /saída de comando ou teste com o rc citado/);
});
