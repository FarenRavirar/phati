#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { adaptar } = require('./adaptador-executor.js');

const RAIZ = path.join(__dirname, '..', '..');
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-adaptador-aprovacao-'));
  try {
    // Só o gate de autorização: o commit aprovado passa aqui. No settings real o
    // `delegar-executor-gate` não se aplica porque o adaptador marca o processo
    // como caminho do executor (verificado no fim do teste).
    const settingsPath = path.join(dir, 'settings.json');
    const autorizacao = path.join(__dirname, 'autorizacao-gate.js');
    const settings = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(autorizacao)}` }] }] } };
    fs.writeFileSync(settingsPath, JSON.stringify(settings));
    const comando = 'git commit -m x';
    const negado = comEnv(ambiente(), () => adaptar(entrada('Bash', { command: comando }), { settingsPath }));
    assert.equal(negado.decisao, 'deny');
    assert.match(negado.motivo, /^APROVACAO_PENDENTE: git commit -m x/);
    const aceito = comEnv(ambiente(comando), () => adaptar(entrada('Bash', { command: comando }), { settingsPath }));
    assert.equal(aceito.decisao, 'allow');
    // O settings real tem o `branch-gate` (nega commit em `dev`/`main`) e o `revisao-pre-commit-gate`
    // (nega commit sem marcador de revisão). Aqui só interessa a autorização do adaptador: o settings
    // é o fixture, senão o teste depende do estado da branch e do stage (passa em PR e falha no dev).
    const executado = comEnv({ ...ambiente(comando), PHATI_GATE_BRANCH: '0' }, () => adaptar(entrada('Bash', { command: comando }), { settingsPath }));
    assert.equal(executado.decisao, 'allow');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Bash push de branch de trabalho passa sem aprovação (decorre do commit autorizado)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-adaptador-push-'));
  try {
    const settingsPath = path.join(dir, 'settings.json');
    const autorizacao = path.join(__dirname, 'autorizacao-gate.js');
    const settings = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(autorizacao)}` }] }] } };
    fs.writeFileSync(settingsPath, JSON.stringify(settings));
    const comando = 'git push -u origin feat/x';
    const veredito = comEnv(ambiente(), () => adaptar(entrada('Bash', { command: comando }), { settingsPath }));
    assert.equal(veredito.decisao, 'allow');
    assert.doesNotMatch(String(veredito.motivo || ''), /APROVACAO_PENDENTE/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('push proibido continua negado no executor, mesmo com --aprovado do comando exato', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-adaptador-push-neg-'));
  try {
    const settingsPath = path.join(dir, 'settings.json');
    const autorizacao = path.join(__dirname, 'autorizacao-gate.js');
    const settings = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(autorizacao)}` }] }] } };
    fs.writeFileSync(settingsPath, JSON.stringify(settings));
    const proibidos = [
      'git push --force origin feat/x',
      'git push -f origin feat/x',
      'git push --delete origin dev',
      'git push origin +feat/x',
      'git push origin main',
      'git push -u origin dev',
      'git push origin HEAD:main',
      'git push origin feat/x:refs/heads/dev',
    ];
    for (const comando of proibidos) {
      const semAprovacao = comEnv(ambiente(), () => adaptar(entrada('Bash', { command: comando }), { settingsPath }));
      assert.equal(semAprovacao.decisao, 'deny', comando);
      const comAprovacao = comEnv(ambiente(comando), () => adaptar(entrada('Bash', { command: comando }), { settingsPath }));
      assert.equal(comAprovacao.decisao, 'deny', `${comando} com --aprovado`);
      assert.doesNotMatch(String(comAprovacao.motivo || ''), /APROVACAO_PENDENTE/, comando);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('push force continua negado, ls passa', () => {
  assert.equal(adaptar(entrada('Bash', { command: 'git push --force' })).decisao, 'deny');
  assert.equal(adaptar(entrada('Bash', { command: 'ls' })).decisao, 'allow');
});

test('rtk-enforce bloqueia comando cru e não deixa passar', () => {
  const veredito = adaptar(entrada('Bash', { command: 'pnpm test' }));
  assert.equal(veredito.decisao, 'deny');
});

test('Edit no caminho do adaptador (executor) passa, com ou sem agent_id', () => {
  const arquivo = path.join(RAIZ, 'servidor', 'sintetico.py');
  assert.equal(adaptar(entrada('Edit', { file_path: arquivo })).decisao, 'allow');
  assert.equal(adaptar(entrada('Edit', { file_path: arquivo }, { agent_id: 'executor-sintetico' })).decisao, 'allow');
});

test('adaptador marca o processo do hook como caminho do executor', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-adaptador-marca-'));
  try {
    const saida = path.join(dir, 'marca.txt');
    const gancho = path.join(dir, 'gancho.js');
    fs.writeFileSync(gancho, `require('node:fs').writeFileSync(${JSON.stringify(saida)}, String(process.env.PHATI_EXECUTOR_ADAPTADOR));`);
    const settingsPath = path.join(dir, 'settings.json');
    const settings = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(gancho)}` }] }] } };
    fs.writeFileSync(settingsPath, JSON.stringify(settings));
    const veredito = adaptar(entrada('Bash', { command: 'ls' }), { settingsPath });
    assert.equal(veredito.decisao, 'allow');
    assert.equal(fs.readFileSync(saida, 'utf8'), '1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// Caso negativo (2026-12-13): o DeepSeek lê arquivo pelo gate de Read; leitura de .env é negada
// mesmo sem arquivo existir. Fixture só de caminho, nunca conteúdo. Barreira: este teste.
test('Read de arquivo .env é negado pelo segredos-gate no caminho do executor (fixture sem conteúdo)', () => {
  const caminho = path.join(os.tmpdir(), 'phati-fixture-sintetico', '.env');
  const veredito = adaptar(entrada('Read', { file_path: caminho }));
  assert.equal(veredito.decisao, 'deny');
  assert.match(String(veredito.motivo || ''), /segredo/);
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

test('adaptador aplica updatedInput do hook (contrato do plugin OpenCode)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-adaptador-'));
  try {
    const gancho = path.join(dir, 'gancho.js');
    const saida = JSON.stringify({ hookSpecificOutput: { permissionDecision: 'allow', updatedInput: { command: 'ls' } } });
    fs.writeFileSync(gancho, `process.stdout.write(${JSON.stringify(saida)});`);
    const settingsPath = path.join(dir, 'settings.json');
    const settings = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(gancho)}` }] }] } };
    fs.writeFileSync(settingsPath, JSON.stringify(settings));
    const veredito = adaptar(entrada('Bash', { command: 'git status' }, { cwd: dir }), { settingsPath });
    assert.equal(veredito.decisao, 'allow');
    assert.deepEqual(veredito.updatedInput, { command: 'ls' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('settings continua sendo a única fonte de hooks', () => {
  const settings = JSON.parse(fs.readFileSync(path.join(RAIZ, '.claude/settings.json'), 'utf8'));
  assert.ok(Array.isArray(settings.hooks.PreToolUse));
});

test('apagar branch comum no executor pede aprovação exata; com --aprovado do comando exato passa; apagar dev segue negado', () => {
  // Medido (2026-12-11, adaptar com settings do gate): sem aprovação, `ask` do gate chega ao executor como deny com
  // APROVACAO_PENDENTE; com `--aprovado` do comando exato, allow. Apagar dev é deny com e sem aprovação.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-adaptador-delete-'));
  try {
    const settingsPath = path.join(dir, 'settings.json');
    const autorizacao = path.join(__dirname, 'autorizacao-gate.js');
    const settings = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(autorizacao)}` }] }] } };
    fs.writeFileSync(settingsPath, JSON.stringify(settings));
    for (const comando of ['git push --delete origin feat/x', 'git push origin :feat/x']) {
      const semAprovacao = comEnv(ambiente(), () => adaptar(entrada('Bash', { command: comando }), { settingsPath }));
      assert.equal(semAprovacao.decisao, 'deny', comando);
      assert.match(String(semAprovacao.motivo || ''), /APROVACAO_PENDENTE/, comando);
      const comAprovacao = comEnv(ambiente(comando), () => adaptar(entrada('Bash', { command: comando }), { settingsPath }));
      assert.equal(comAprovacao.decisao, 'allow', `${comando} com --aprovado`);
    }
    for (const comando of ['git push --delete origin dev', 'git push origin :dev']) {
      const dev = comEnv(ambiente(comando), () => adaptar(entrada('Bash', { command: comando }), { settingsPath }));
      assert.equal(dev.decisao, 'deny', comando);
      assert.doesNotMatch(String(dev.motivo || ''), /APROVACAO_PENDENTE/, comando);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
