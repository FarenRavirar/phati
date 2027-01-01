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
const HARNESS = require('./harness-executor-gate.js');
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

function escreverTranscript(home) {
  const arquivo = path.join(home, 'transcript.jsonl');
  const leitura = (skill) => JSON.stringify({
    type: 'assistant',
    message: {
      content: [{
        type: 'tool_use',
        name: 'Read',
        input: { file_path: `/projeto/.agents/skills/${skill}/SKILL.md` },
      }],
    },
  });
  fs.writeFileSync(arquivo, `${leitura('interrogate')}\n${leitura('blast-radius')}\n`);
  return arquivo;
}

function preTool(home, sessionId = ID, transcriptPath = escreverTranscript(home)) {
  return rodar(PRETOOL, {
    hook_event_name: 'PreToolUse',
    session_id: sessionId,
    transcript_path: transcriptPath,
    tool_name: 'Bash',
    tool_input: { command: `phati-executor-codex ${RAIZ} tarefa-sintetica` },
    cwd: RAIZ,
  }, home);
}

function motivoPreTool(resultado) {
  const json = JSON.parse(resultado.stdout);
  return json.hookSpecificOutput?.permissionDecisionReason || '';
}

test('regressão ponta a ponta: wrapper Codex continua negado após escolher Luna', () => {
  const home = homeTemp();
  try {
    const antes = preTool(home);
    assert.equal(antes.status, 0);
    assert.equal(JSON.parse(antes.stdout).hookSpecificOutput.permissionDecision, 'deny');
    assert.match(motivoPreTool(antes), /executor desta sessão ainda não foi escolhido/);

    HARNESS.run({
      hook_event_name: 'PostToolUse',
      session_id: ID,
      tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: HARNESS.Q }] },
      tool_response: { answers: { [HARNESS.Q]: 'Luna' } },
    }, home);

    const depois = preTool(home);
    assert.equal(depois.status, 0);
    assert.equal(JSON.parse(depois.stdout).hookSpecificOutput.permissionDecision, 'deny');
    // Orquestrador externo não recebe a marca de executor: o wrapper direto é barrado
    // pelo delegar-executor-gate (só o executor com PHATI_EXECUTOR_ATIVO=1 é marcado).
    assert.match(motivoPreTool(depois), /delegar-executor-gate/);
    const outraSessao = preTool(home, 'codex-hook-outra-sessao');
    assert.equal(JSON.parse(outraSessao.stdout).hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(fs.readdirSync(path.join(home, '.claude', 'state', 'harness-executor')).length, 1);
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

function problemasDeConfiguracao(fonte) {
  const problemas = [];
  const grupos = fonte && fonte.hooks;
  const userPrompt = grupos && Array.isArray(grupos.UserPromptSubmit)
    ? grupos.UserPromptSubmit[0]?.hooks?.[0]?.command : undefined;
  const preTool = grupos && Array.isArray(grupos.PreToolUse)
    ? grupos.PreToolUse[0]?.hooks?.[0]?.command : undefined;
  if (typeof userPrompt !== 'string' || !/^node (?:\/\S+|__PHATI_RAIZ__)\/\.claude\/hooks\/codex-userpromptsubmit\.js$/.test(userPrompt)) {
    problemas.push('UserPromptSubmit sem comando fixo do codex-userpromptsubmit.js');
  } else if (/git rev-parse|show-toplevel/.test(userPrompt)) {
    problemas.push('UserPromptSubmit resolve checkout ativo');
  }
  if (typeof preTool !== 'string' || !/^node (?:\/\S+|__PHATI_RAIZ__)\/\.claude\/hooks\/codex-pretooluse\.js$/.test(preTool)) {
    problemas.push('PreToolUse sem comando fixo do codex-pretooluse.js');
  } else if (/git rev-parse|show-toplevel/.test(preTool)) {
    problemas.push('PreToolUse resolve checkout ativo');
  }
  return problemas;
}

test('configurações usam comandos fixos sem resolver checkout ativo e mantêm os dois eventos', () => {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-userpromptsubmit-config-'));
  try {
    const temporaria = {
      hooks: {
        UserPromptSubmit: [{
          hooks: [{ type: 'command', command: `node ${path.join(RAIZ, '.claude', 'hooks', 'codex-userpromptsubmit.js')}` }],
        }],
        PreToolUse: [{
          matcher: 'Bash|apply_patch|Edit|Write',
          hooks: [{ type: 'command', command: `node ${path.join(RAIZ, '.claude', 'hooks', 'codex-pretooluse.js')}` }],
        }],
      },
    };
    const arquivos = [
      path.join(RAIZ, 'scripts', 'codex-hooks.json'),
      path.join(pasta, 'hooks.json'),
      path.join(pasta, 'phati-codex-hooks.json'),
    ];
    for (const arquivo of arquivos.slice(1)) {
      fs.writeFileSync(arquivo, JSON.stringify(temporaria, null, 2));
    }
    for (const arquivo of arquivos) {
      const fonte = JSON.parse(fs.readFileSync(arquivo, 'utf8'));
      assert.deepEqual(problemasDeConfiguracao(fonte), [], arquivo);
    }
    const semPreTool = JSON.parse(JSON.stringify(temporaria));
    delete semPreTool.hooks.PreToolUse;
    assert.ok(problemasDeConfiguracao(semPreTool).includes('PreToolUse sem comando fixo do codex-pretooluse.js'));
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('worktree do phati é aceito pelo adaptador; diretório de outro repositório é recusado', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-userpromptsubmit-wt-'));
  try {
    const { gitCommonDir, dentroDoProjeto } = require('./escopo-projeto.js');
    const comum = gitCommonDir(RAIZ);
    const worktree = path.join(base, 'worktree');
    const gitdir = path.join(base, 'gitdir');
    fs.mkdirSync(worktree);
    fs.mkdirSync(gitdir, { recursive: true });
    fs.writeFileSync(path.join(gitdir, 'commondir'), `${comum}\n`);
    fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${gitdir}\n`);
    assert.equal(dentroDoProjeto(worktree, RAIZ), true);
    const { validar } = require('./codex-userpromptsubmit.js');
    assert.equal(validar(payload({ cwd: worktree })), null);
    const outro = path.join(base, 'outro');
    fs.mkdirSync(path.join(outro, '.git'), { recursive: true });
    assert.equal(dentroDoProjeto(outro, RAIZ), false);
    assert.equal(validar(payload({ cwd: outro })), 'cwd fora do repositório');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
