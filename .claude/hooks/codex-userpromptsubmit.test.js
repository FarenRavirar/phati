#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const RAIZ = path.join(__dirname, '..', '..');
const ADAPTADOR = path.join(__dirname, 'codex-userpromptsubmit.js');
const PRETOOL = path.join(__dirname, 'codex-pretooluse.js');
const ID = 'codex-hook-sessao-1';

function homeTemp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'codex-userpromptsubmit-'));
}

function payload(extra = {}) {
  return {
    cwd: RAIZ,
    hook_event_name: 'UserPromptSubmit',
    model: 'gpt-5.6-luna',
    permission_mode: 'default',
    prompt: 'autorizo fallback luna',
    session_id: ID,
    transcript_path: null,
    turn_id: 'turn-1',
    ...extra,
  };
}

function rodar(programa, entrada, home, extraEnv = {}) {
  return spawnSync(process.execPath, [programa], {
    input: JSON.stringify(entrada),
    cwd: RAIZ,
    encoding: 'utf8',
    env: { ...process.env, HOME: home, PHATI_EXECUTOR_ATIVO: '', ...extraEnv },
    timeout: 5000,
  });
}

function preTool(home, sessionId = ID) {
  return rodar(PRETOOL, {
    hook_event_name: 'PreToolUse',
    session_id: sessionId,
    tool_name: 'Bash',
    tool_input: { command: `phati-executor-codex ${RAIZ} tarefa-sintetica` },
    cwd: RAIZ,
  }, home);
}

function motivoPreTool(resultado) {
  const json = JSON.parse(resultado.stdout);
  return json.hookSpecificOutput?.permissionDecisionReason || '';
}

test('regressão ponta a ponta: sem UserPromptSubmit nega; depois autoriza Codex', () => {
  const home = homeTemp();
  try {
    const antes = preTool(home);
    assert.equal(antes.status, 0);
    assert.equal(JSON.parse(antes.stdout).hookSpecificOutput.permissionDecision, 'deny');
    assert.match(motivoPreTool(antes), /autorização nominal de fallback/);

    const negativo = rodar(ADAPTADOR, payload({ prompt: 'não autorizo fallback luna' }), home);
    assert.equal(negativo.status, 0, negativo.stderr);
    const aindaNegado = preTool(home);
    assert.equal(JSON.parse(aindaNegado.stdout).hookSpecificOutput.permissionDecision, 'deny');

    const prompt = rodar(ADAPTADOR, payload(), home);
    assert.equal(prompt.status, 0, prompt.stderr);
    assert.equal(prompt.stdout, '');

    const depois = preTool(home);
    assert.equal(depois.status, 0);
    assert.equal(JSON.parse(depois.stdout).hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.equal(JSON.parse(depois.stdout).hookSpecificOutput.permissionDecision, undefined);
    const outraSessao = preTool(home, 'codex-hook-outra-sessao');
    assert.equal(JSON.parse(outraSessao.stdout).hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(fs.readdirSync(path.join(home, '.claude', 'state', 'executor-padrao')).length, 1);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('casos não aplicáveis ignoram sem saída e não escrevem estado', () => {
  const casos = [
    ['evento', { hook_event_name: 'PreToolUse' }],
    ['cwd', { cwd: '/tmp' }],
    ['sessão', { session_id: '../fora' }],
    ['agente', { agent_id: 'sub-1' }],
    ['tipo de agente', { agent_type: 'worker' }],
    ['ferramenta', { tool_name: 'Bash', tool_input: { command: 'ls' } }],
  ];
  for (const [nome, extra] of casos) {
    const home = homeTemp();
    try {
      const resultado = rodar(ADAPTADOR, payload(extra), home);
      assert.equal(resultado.status, 0, nome);
      assert.equal(resultado.stdout, '', nome);
      assert.equal(resultado.stderr, '', nome);
      assert.equal(fs.existsSync(path.join(home, '.claude', 'state')), false, nome);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
});

test('wrapper aninhado ignora sem tocar estado', () => {
  const home = homeTemp();
  try {
    const resultado = rodar(ADAPTADOR, payload(), home, { PHATI_EXECUTOR_ATIVO: '1' });
    assert.equal(resultado.status, 0);
    assert.equal(resultado.stdout, '');
    assert.equal(resultado.stderr, '');
    assert.equal(fs.existsSync(path.join(home, '.claude', 'state')), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('JSON inválido ignora sem saída nem estado', () => {
  const home = homeTemp();
  try {
    const resultado = spawnSync(process.execPath, [ADAPTADOR], {
      input: '{', cwd: RAIZ, encoding: 'utf8',
      env: { ...process.env, HOME: home, PHATI_EXECUTOR_ATIVO: '' },
    });
    assert.equal(resultado.status, 0);
    assert.equal(resultado.stdout, '');
    assert.equal(resultado.stderr, '');
    assert.equal(fs.existsSync(path.join(home, '.claude', 'state')), false);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('configurações locais e globais usam comandos fixos sem resolver checkout ativo', () => {
  const arquivos = [
    path.join(RAIZ, 'scripts', 'codex-hooks.json'),
    '/home/ubuntu/.codex/hooks.json',
    '/home/ubuntu/.local/bin/phati-codex-hooks.json',
  ];
  for (const arquivo of arquivos) {
    const fonte = JSON.parse(fs.readFileSync(arquivo, 'utf8'));
    const userPrompt = fonte.hooks.UserPromptSubmit[0].hooks[0].command;
    assert.equal(userPrompt, 'node /home/ubuntu/phati-dev/.claude/hooks/codex-userpromptsubmit.js', arquivo);
    assert.doesNotMatch(userPrompt, /git rev-parse|show-toplevel/, arquivo);
    assert.equal(fonte.hooks.PreToolUse[0].hooks[0].command,
      'node /home/ubuntu/phati-dev/.claude/hooks/codex-pretooluse.js', arquivo);
  }
});
