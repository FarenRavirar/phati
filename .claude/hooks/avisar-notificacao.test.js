#!/usr/bin/env node
// Suíte do avisar-notificacao. Rodar: `node --test avisar-notificacao.test.js` dentro de .claude/hooks.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { decidir, sequencia, AVISOS } = require('./avisar-notificacao.js');

const HOOK = path.join(__dirname, 'avisar-notificacao.js');
// Allowlist da documentação: OSC 777 terminado em BEL, ou BEL solto.
const SO_ALLOWLIST = /^(\x1b\]777;notify;[^\x07\x1b]*\x07|\x07)+$/;

function rodar(entrada) {
  return spawnSync('node', [HOOK], { input: entrada, encoding: 'utf8' });
}

test('permission_prompt e idle_prompt geram sequência com o aviso do tipo e o sino', () => {
  for (const tipo of ['permission_prompt', 'idle_prompt']) {
    const seq = decidir({ notification_type: tipo, message: 'texto qualquer da conversa' });
    assert.ok(seq, `sem sequência para ${tipo}`);
    assert.ok(seq.includes(AVISOS[tipo]));
    assert.ok(seq.endsWith('\x07'));
    assert.match(seq, SO_ALLOWLIST);
  }
  assert.notEqual(AVISOS.permission_prompt, AVISOS.idle_prompt);
});

test('a mensagem da conversa não entra na sequência', () => {
  const seq = decidir({ notification_type: 'idle_prompt', message: 'segredo-ficticio-123' });
  assert.ok(!seq.includes('segredo-ficticio-123'));
});

test('tipo desconhecido ou ausente fica em silêncio', () => {
  assert.equal(decidir({ notification_type: 'auth_success' }), null);
  assert.equal(decidir({ notification_type: 'elicitation_dialog' }), null);
  assert.equal(decidir({ message: 'sem tipo' }), null);
  assert.equal(sequencia(7), null);
  assert.equal(decidir(null), null);
  assert.equal(decidir('texto'), null);
});

test('hook: payload vazio, inválido ou tipo desconhecido sai com rc 0 e sem saída', () => {
  for (const entrada of ['', 'nao-e-json{', JSON.stringify({ notification_type: 'auth_success' })]) {
    const r = rodar(entrada);
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  }
});

test('hook: permission_prompt emite terminalSequence com rc 0', () => {
  const r = rodar(JSON.stringify({ notification_type: 'permission_prompt', message: 'x' }));
  assert.equal(r.status, 0);
  const saida = JSON.parse(r.stdout);
  assert.match(saida.terminalSequence, SO_ALLOWLIST);
  assert.ok(saida.terminalSequence.includes(AVISOS.permission_prompt));
});

test('hook: idle_prompt emite terminalSequence com rc 0', () => {
  const r = rodar(JSON.stringify({ notification_type: 'idle_prompt' }));
  assert.equal(r.status, 0);
  assert.ok(JSON.parse(r.stdout).terminalSequence.includes(AVISOS.idle_prompt));
});
