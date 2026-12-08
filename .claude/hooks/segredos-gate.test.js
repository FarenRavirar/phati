// Suíte do segredos-gate. Rodar: `node --test segredos-gate.test.js` dentro de .claude/hooks.
// Caminhos de segredo aqui são só texto: nenhum arquivo real é lido.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const gate = require('./segredos-gate.js');

const HOOK = path.join(__dirname, 'segredos-gate.js');
const ARQUIVO_FICTICIO = '/home/usuario-ficticio/.secrets/chave-ficticia';
const AUTH = '/home/usuario-ficticio/.local/share/opencode/auth.json';

function pre(tool_name, tool_input) {
  return gate.decidir({ tool_name, tool_input });
}

test('nega Read, Edit, Grep e Glob em segredo (.secrets, auth.json, .env)', () => {
  assert.match(pre('Read', { file_path: ARQUIVO_FICTICIO }), /segredos-gate/);
  assert.match(pre('Read', { file_path: AUTH }), /segredos-gate/);
  assert.match(pre('Read', { file_path: '/home/usuario-ficticio/projeto/.env' }), /segredos-gate/);
  assert.match(pre('Read', { file_path: '/home/usuario-ficticio/projeto/.env.local' }), /segredos-gate/);
  assert.match(pre('Edit', { file_path: '/home/usuario-ficticio/projeto/.env' }), /segredos-gate/);
  assert.match(pre('Grep', { path: '/home/usuario-ficticio/.secrets' }), /segredos-gate/);
  assert.match(pre('Glob', { path: '/home/usuario-ficticio/.secrets' }), /segredos-gate/);
});

test('permite caminho comum e .env.example', () => {
  assert.equal(pre('Read', { file_path: '/home/usuario-ficticio/projeto/AGENTS.md' }), null);
  assert.equal(pre('Read', { file_path: '/home/usuario-ficticio/projeto/.env.example' }), null);
  assert.equal(pre('Grep', { path: '/home/usuario-ficticio/projeto/servidor' }), null);
  assert.equal(pre('Read', {}), null);
});

test('Bash: nega leitura de segredo por cat, rtk read e cat .env; permite comandos comuns', () => {
  assert.match(pre('Bash', { command: `cat ${ARQUIVO_FICTICIO}` }), /segredos-gate/);
  assert.match(pre('Bash', { command: `rtk read ${AUTH}` }), /segredos-gate/);
  assert.match(pre('Bash', { command: 'cat .env' }), /segredos-gate/);
  assert.equal(pre('Bash', { command: 'rtk git status' }), null);
  assert.equal(pre('Bash', { command: 'ls /home/usuario-ficticio/projeto' }), null);
});

test('Bash: texto livre de git com ".env" solto (mensagem de commit) não é negado', () => {
  assert.equal(pre('Bash', { command: 'git commit -m "Não ler .env nem o .secrets"' }), null);
  assert.match(pre('Bash', { command: 'git show /home/usuario-ficticio/.secrets/chave-ficticia' }), /segredos-gate/);
});

test('entrada malformada ou sem comando não derruba nem nega', () => {
  assert.equal(gate.decidir(null), null);
  assert.equal(gate.decidir({ tool_name: 'Bash' }), null);
  assert.equal(gate.ehSegredo(undefined), false);
});

test('ponta a ponta pelo stdin: deny com JSON e saída vazia quando permitido; JSON quebrado sai 0', () => {
  const negado = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name: 'Read', tool_input: { file_path: ARQUIVO_FICTICIO } }), encoding: 'utf8',
  });
  assert.equal(negado.status, 0, negado.stderr);
  assert.equal(JSON.parse(negado.stdout).hookSpecificOutput.permissionDecision, 'deny');
  const livre = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name: 'Read', tool_input: { file_path: '/home/usuario-ficticio/projeto/AGENTS.md' } }), encoding: 'utf8',
  });
  assert.equal(livre.stdout, '');
  const quebrado = spawnSync(process.execPath, [HOOK], { input: '{ximbora', encoding: 'utf8' });
  assert.equal(quebrado.status, 0);
});
