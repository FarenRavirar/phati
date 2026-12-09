// Suíte do executor Gemini nos hooks: executor-padrao-gate (padrão, pedido e negativas) e
// delegar-executor-gate (sessão principal e wrapper). Rodar: `node --test executor-gemini.test.js`
// dentro de .claude/hooks. Estado em HOME temporário; sem pico (AGORA fora do pico DeepSeek).

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const gate = require('./executor-padrao-gate.js');
const delegar = require('./delegar-executor-gate.js');

const HOOK = path.join(__dirname, 'executor-padrao-gate.js');
const ID = 'sessao-gemini-1';
const AGORA_FORA_PICO = '2026-12-02T12:00:00Z';
const REPO = '/home/ubuntu/phati-dev';

function homeTemp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'executor-gemini-'));
}

function rodarHook(payload, home) {
  return spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify(payload),
    env: { ...process.env, HOME: home, PHATI_AGORA_UTC: AGORA_FORA_PICO },
    encoding: 'utf8',
    timeout: 5000,
  });
}

function prompt(home, texto) {
  return rodarHook({ hook_event_name: 'UserPromptSubmit', session_id: ID, prompt: texto }, home);
}

function ler(home) {
  const p = path.join(home, '.claude', 'state', 'executor-padrao', `${ID}.json`);
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null;
}

function bash(home, comando) {
  return rodarHook({ hook_event_name: 'PreToolUse', session_id: ID, tool_name: 'Bash', tool_input: { command: comando } }, home);
}

function motivo(r) {
  assert.equal(r.status, 0, r.stderr);
  const saida = JSON.parse(r.stdout);
  assert.equal(saida.hookSpecificOutput.permissionDecision, 'deny');
  return saida.hookSpecificOutput.permissionDecisionReason;
}

function permitido(r) {
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '', `esperava permitir e veio: ${r.stdout}`);
}

// --- Gravação do padrão e do pedido ----------------------------------------

test('grava gemini-ph por "use PH", "use Gemini PH" e "como padrão"', () => {
  for (const frase of ['use PH', 'use Gemini PH']) {
    const home = homeTemp();
    prompt(home, frase);
    assert.deepEqual(ler(home), { padrao: null, pedido_tarefa: 'gemini-ph', espera: false }, frase);
  }
  for (const frase of ['PH como padrão', 'use Gemini PH como padrão']) {
    const home = homeTemp();
    prompt(home, frase);
    assert.deepEqual(ler(home), { padrao: 'gemini-ph', pedido_tarefa: null, espera: false }, frase);
  }
});

test('grava gemini-tati por "use Tati", "use Gemini Tati" e "a partir do próximo use Tati"', () => {
  for (const frase of ['use Tati', 'use Gemini Tati']) {
    const home = homeTemp();
    prompt(home, frase);
    assert.deepEqual(ler(home), { padrao: null, pedido_tarefa: 'gemini-tati', espera: false }, frase);
  }
  const home = homeTemp();
  prompt(home, 'a partir do próximo use Tati');
  assert.deepEqual(ler(home), { padrao: 'gemini-tati', pedido_tarefa: null, espera: false });
});

test('negativo: PH ou Tati solto, pH de solo e "Gemini" sozinho não gravam executor', () => {
  for (const frase of ['PH disse que a fazenda está ok', 'a Tati aprovou a PR', 'use pH 6 no solo', 'use Gemini para resumir']) {
    const home = homeTemp();
    prompt(home, frase);
    const estado = ler(home);
    assert.ok(estado === null || (estado.padrao === null && estado.pedido_tarefa === null), frase);
  }
});

// --- Negação na sessão com padrão gemini ------------------------------------

test('padrão gemini-ph: wrapper ph passa; chave tati, deepseek e Agent executor são negados', () => {
  const home = homeTemp();
  prompt(home, 'PH como padrão');
  permitido(bash(home, `phati-executor-gemini ph ${REPO} 'tarefa'`));
  permitido(bash(home, `phati-executor-gemini --aprovado 'git status' ph ${REPO} 'tarefa'`));
  const outraChave = motivo(bash(home, `phati-executor-gemini tati ${REPO} 'tarefa'`));
  assert.match(outraChave, /phati-executor-gemini ph/);
  assert.match(motivo(bash(home, `phati-executor-deepseek ${REPO} 'tarefa'`)), /phati-executor-gemini ph/);
  const agente = rodarHook({ hook_event_name: 'PreToolUse', session_id: ID, tool_name: 'Agent', tool_input: { subagent_type: 'executor' } }, home);
  assert.match(motivo(agente), /gemini-ph/);
});

test('padrão gemini-tati: wrapper tati passa; chave ph é negada', () => {
  const home = homeTemp();
  prompt(home, 'Tati como padrão');
  permitido(bash(home, `phati-executor-gemini tati ${REPO} 'tarefa'`));
  assert.match(motivo(bash(home, `phati-executor-gemini ph ${REPO} 'tarefa'`)), /phati-executor-gemini tati/);
});

test('padrão haiku nega o wrapper gemini; sem padrão, o wrapper gemini não é negado pelo hook', () => {
  const home = homeTemp();
  prompt(home, 'use haiku como padrão');
  assert.match(motivo(bash(home, `phati-executor-gemini ph ${REPO} 'tarefa'`)), /haiku/);
  const sem = homeTemp();
  permitido(bash(sem, `phati-executor-gemini ph ${REPO} 'tarefa'`));
});

// --- Funções puras ----------------------------------------------------------

test('normalizarExecutor: PH exato vira gemini-ph; pH e ph recusados; Tati em qualquer caixa vira gemini-tati', () => {
  assert.equal(gate.interpretarPrompt('use PH').pedido_tarefa, 'gemini-ph');
  assert.equal(gate.interpretarPrompt('use pH').pedido_tarefa, null);
  assert.equal(gate.interpretarPrompt('use TATI').pedido_tarefa, 'gemini-tati');
  assert.equal(gate.chamadaDoExecutor('gemini-ph'), 'phati-executor-gemini ph');
  assert.equal(gate.chamadaDoExecutor('gemini-tati'), 'phati-executor-gemini tati');
  assert.equal(gate.chamadaDoExecutor('codex'), 'phati-executor-codex');
});

// --- delegar-executor-gate: sessão principal com padrão gemini --------------

test('delegar: wrapper gemini é permitido no Bash; Edit do repositório é negado com o wrapper da chave', () => {
  assert.equal(delegar.bashPermitido(`phati-executor-gemini tati ${REPO} 'x'`), true);
  const home = homeTemp();
  prompt(home, 'use PH');
  const entrada = { session_id: ID, cwd: REPO, tool_name: 'Edit', tool_input: { file_path: `${REPO}/x.md` } };
  const motivoEdit = delegar.decidir(entrada, REPO, home);
  assert.match(motivoEdit, /phati-executor-gemini ph/);
  assert.equal(delegar.decidir({ ...entrada, tool_input: { file_path: '/tmp/claude-1001/s/x.md' } }, REPO, home), null);
});

test('delegar: sem executor externo no estado, a negativa cita os dois wrappers', () => {
  const home = homeTemp();
  const motivoEdit = delegar.decidir({ session_id: ID, tool_name: 'Edit', tool_input: { file_path: `${REPO}/x.md` } }, REPO, home);
  assert.match(motivoEdit, /phati-executor-gemini ph\|tati/);
});
