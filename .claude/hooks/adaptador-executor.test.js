#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { adaptar } = require('./adaptador-executor.js');

const RAIZ = '/home/ubuntu/phati-dev';
const entrada = (tool_name, tool_input, extras = {}) => ({ tool_name, tool_input, cwd: RAIZ, ...extras });
const ambiente = (aprovados) => ({ ...process.env, ...(aprovados === undefined ? { PHATI_APROVADOS: '' } : { PHATI_APROVADOS: aprovados }) });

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

test('Bash commit pede aprovação exata e depois passa', () => {
  const comando = 'git commit -m x';
  const negado = comEnv(ambiente(), () => adaptar(entrada('Bash', { command: comando })));
  assert.equal(negado.decisao, 'deny');
  assert.match(negado.motivo, /^APROVACAO_PENDENTE: git commit -m x/);
  const aceito = comEnv({ ...ambiente(comando), PHATI_GATE_BRANCH: '0' }, () => adaptar(entrada('Bash', { command: comando })));
  assert.equal(aceito.decisao, 'allow');
});

test('push force continua negado, ls passa', () => {
  assert.equal(adaptar(entrada('Bash', { command: 'git push --force' })).decisao, 'deny');
  assert.equal(adaptar(entrada('Bash', { command: 'ls' })).decisao, 'allow');
});

test('rtk-enforce bloqueia comando cru e não deixa passar', () => {
  const veredito = adaptar(entrada('Bash', { command: 'pnpm test' }));
  assert.equal(veredito.decisao, 'deny');
});

test('Edit de código sem agent_id é negado e com agent_id passa', () => {
  const arquivo = path.join(RAIZ, 'servidor', 'sintetico.py');
  const negado = adaptar(entrada('Edit', { file_path: arquivo }));
  assert.equal(negado.decisao, 'deny');
  const aceito = adaptar(entrada('Edit', { file_path: arquivo }, { agent_id: 'executor-sintetico' }));
  assert.equal(aceito.decisao, 'allow');
});

test('payload inválido falha fechado', () => {
  assert.equal(adaptar(null).decisao, 'deny');
  const processo = execFileSync('node', [path.join(__dirname, 'codex-pretooluse.js')], { input: '{', encoding: 'utf8' });
  const saida = JSON.parse(processo);
  assert.equal(saida.hookSpecificOutput.permissionDecision, 'deny');
});

test('codex-pretooluse devolve bloqueio sintético', () => {
  const processo = execFileSync('node', [path.join(__dirname, 'codex-pretooluse.js')], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git push --force' }, cwd: RAIZ }),
    encoding: 'utf8',
  });
  const saida = JSON.parse(processo);
  assert.equal(saida.hookSpecificOutput.permissionDecision, 'deny');
});

test('plugin OpenCode lança em deny e aplica args reescritos', async () => {
  const { PhatiGates } = require('/home/ubuntu/.config/phati-opencode-deepseek/plugin-gates.js');
  const hooks = await PhatiGates({ directory: RAIZ });
  const antes = hooks['tool.execute.before'];
  await assert.rejects(() => antes({ tool: 'bash', cwd: RAIZ }, { args: { command: 'git push --force' } }), /push --force/);
  const output = { args: { command: 'ls' } };
  await antes({ tool: 'bash', cwd: RAIZ }, output);
  assert.equal(output.args.command, 'ls');
});

test('settings continua sendo a única fonte de hooks', () => {
  const settings = JSON.parse(fs.readFileSync(path.join(RAIZ, '.claude/settings.json'), 'utf8'));
  assert.ok(Array.isArray(settings.hooks.PreToolUse));
});
