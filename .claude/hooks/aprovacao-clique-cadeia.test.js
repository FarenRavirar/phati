#!/usr/bin/env node
// Suíte de cadeia do aprovacao-clique: roda TODOS os hooks PreToolUse de Bash registrados em
// .claude/settings.json, na ordem do arquivo, como o Claude Code faz. Prova que o comentário de bot
// é decidido em um só hook (autorizacao-gate), que a autorização é consumida uma vez e que nenhum
// outro hook da cadeia barra o comando aprovado. Rodar: `node --test aprovacao-clique-cadeia.test.js`.

'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOKS = __dirname;
const RAIZ = path.resolve(HOOKS, '..', '..');
const SETTINGS = JSON.parse(fs.readFileSync(path.join(RAIZ, '.claude', 'settings.json'), 'utf8'));
const { registrarAprovacao } = require(path.join(HOOKS, 'aprovacao-clique.js'));
const { write: harnessWrite } = require(path.join(HOOKS, 'harness-executor-gate.js'));

const COMENTARIO = 'gh pr comment 238 --body "@coderabbitai full review"';

// Hooks PreToolUse que valem para Bash, na ordem do settings.json (matcher com Bash, ou sem matcher).
function hooksDeBash() {
  const lista = [];
  for (const grupo of SETTINGS.hooks.PreToolUse) {
    if (grupo.matcher && !grupo.matcher.split('|').includes('Bash')) continue;
    for (const h of grupo.hooks) {
      const m = /"([^"]+\.js)"/.exec(h.command);
      lista.push(m[1].replace('${CLAUDE_PROJECT_DIR}', RAIZ));
    }
  }
  return lista;
}

// Um turno de PreToolUse de Bash: devolve o primeiro deny/ask (hook e motivo), ou null se a cadeia passa.
function cadeia(command, home) {
  const env = { ...process.env, HOME: home, CLAUDE_PROJECT_DIR: RAIZ, CLAUDECODE: '1' };
  delete env.PHATI_EXECUTOR_ATIVO;
  delete env.PHATI_EXECUTOR_ADAPTADOR;
  const payload = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', session_id: 'sessao-cadeia', cwd: RAIZ, tool_input: { command } });
  for (const arquivo of hooksDeBash()) {
    const r = spawnSync(process.execPath, [arquivo], { input: payload, encoding: 'utf8', env, cwd: RAIZ });
    const linha = (r.stdout || '').trim().split('\n').filter(Boolean).pop();
    if (!linha) continue;
    const saida = JSON.parse(linha).hookSpecificOutput;
    if (saida && (saida.permissionDecision === 'deny' || saida.permissionDecision === 'ask')) {
      return { hook: path.basename(arquivo), decisao: saida.permissionDecision, motivo: saida.permissionDecisionReason };
    }
  }
  return null;
}

// HOME com o estado do harness (executor escolhido), para que o harness-executor-gate deixe a chamada passar.
const TEMPORARIOS = [];
function novoHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aprov-cadeia-'));
  TEMPORARIOS.push(home);
  harnessWrite(home, 'sessao-cadeia', { executor: 'haiku', stop: false });
  return home;
}
after(() => {
  for (const d of TEMPORARIOS) fs.rmSync(d, { recursive: true, force: true });
});

const payloadAprovacao = (comando) => ({
  hook_event_name: 'PostToolUse',
  tool_name: 'AskUserQuestion',
  session_id: 'sessao-cadeia',
  tool_input: { questions: [{ question: `Aprovar: ${comando}` }] },
  tool_response: { answers: { [`Aprovar: ${comando}`]: 'Aprovar' } },
});

test('feliz: comentário de bot sem aprovação é barrado pelo autorizacao-gate, com a pergunta exata', () => {
  const r = cadeia(COMENTARIO, novoHome());
  assert.equal(r.hook, 'autorizacao-gate.js');
  assert.equal(r.decisao, 'deny');
  assert.match(r.motivo, /\[autorizacao-gate\/comentario-pr-sem-autorizacao\]/);
  assert.ok(r.motivo.includes(`Aprovar: ${COMENTARIO}`));
});

test('feliz: com o clique, a cadeia inteira passa uma vez e a segunda chamada é barrada de novo', () => {
  const home = novoHome();
  registrarAprovacao(payloadAprovacao(COMENTARIO), home);
  assert.equal(cadeia(COMENTARIO, home), null, 'nenhum hook da cadeia barra o comando aprovado');
  const segunda = cadeia(COMENTARIO, home);
  assert.equal(segunda.hook, 'autorizacao-gate.js', 'a autorização já foi consumida');
});

test('infeliz: aprovação de outro comando não libera o comentário', () => {
  const home = novoHome();
  registrarAprovacao(payloadAprovacao('gh pr comment 239 --body "@codex review"'), home);
  assert.equal(cadeia(COMENTARIO, home).decisao, 'deny');
});

test('infeliz: push para dev segue negado mesmo com aprovação gravada para ele', () => {
  const home = novoHome();
  const push = 'git push origin dev';
  registrarAprovacao(payloadAprovacao(push), home);
  const r = cadeia(push, home);
  assert.equal(r.decisao, 'deny');
  assert.equal(r.motivo.includes('Aprovar:'), false, 'push proibido nunca chega ao pedido de aprovação');
  // A autorização gravada não é consumida por um comando que a regra proibida já barrou.
  assert.ok(fs.existsSync(path.join(home, '.claude', 'state', 'aprovacao-clique')));
  assert.equal(fs.readdirSync(path.join(home, '.claude', 'state', 'aprovacao-clique')).length, 1);
});
