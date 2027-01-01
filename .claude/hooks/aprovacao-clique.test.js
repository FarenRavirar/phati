#!/usr/bin/env node
// Suíte do aprovacao-clique. Rodar: `node --test aprovacao-clique.test.js` em .claude/hooks.
//
// Metade feliz e metade infeliz: a autorização só vale para o comando exato, uma vez, na sessão que a
// recebeu, dentro de 10 minutos, e só com a resposta "Aprovar". Tudo o mais segue barrado.
// Cada teste usa um HOME temporário; nada toca ~/.claude de verdade.

'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOKS = __dirname;
const { pedirAprovacao, registrarAprovacao, arquivoDe, VALIDADE_MS } = require(path.join(HOOKS, 'aprovacao-clique.js'));
const { run: harnessRun, write: harnessWrite } = require(path.join(HOOKS, 'harness-executor-gate.js'));
const RAIZ = path.resolve(HOOKS, '..', '..');

const CMD = 'git commit -m "feat: x"';
const PERG = (cmd) => `Aprovar: ${cmd}`;

const TEMPORARIOS = [];
function novoHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aprov-clique-'));
  TEMPORARIOS.push(home);
  return home;
}
after(() => {
  for (const d of TEMPORARIOS) fs.rmSync(d, { recursive: true, force: true });
});

// Payload PostToolUse de AskUserQuestion, com a pergunta e a resposta que o clique grava.
function posAsk({ sessao = 's1', pergunta = PERG(CMD), respostas, perguntas } = {}) {
  return {
    hook_event_name: 'PostToolUse',
    tool_name: 'AskUserQuestion',
    session_id: sessao,
    tool_input: { questions: perguntas ?? [{ question: pergunta, options: [{ label: 'Aprovar' }, { label: 'Negar' }] }] },
    tool_response: { answers: respostas ?? { [pergunta]: 'Aprovar' } },
  };
}

// Chamada PreToolUse de Bash, como o Claude Code entrega ao hook.
const pre = (cmd, sessao = 's1') => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', session_id: sessao, tool_input: { command: cmd }, cwd: RAIZ });

// --- feliz: sem aprovação, o motivo manda perguntar com a pergunta exata ---

test('feliz: sem aprovação devolve deny com a instrução da pergunta exata', () => {
  const home = novoHome();
  const r = pedirAprovacao(pre(CMD), CMD, home);
  assert.equal(r.permissionDecision, 'deny');
  assert.match(r.motivo, /AskUserQuestion/);
  assert.ok(r.motivo.includes(PERG(CMD)), 'motivo traz `Aprovar: <comando>` exato');
  assert.match(r.motivo, /"Aprovar" e "Negar"/);
});

test('feliz: clique em Aprovar passa uma vez e a segunda chamada é barrada', () => {
  const home = novoHome();
  registrarAprovacao(posAsk(), home);
  assert.equal(pedirAprovacao(pre(CMD), CMD, home), null);
  assert.equal(pedirAprovacao(pre(CMD), CMD, home).permissionDecision, 'deny');
});

test('feliz: a autorização vale por 10 minutos e some depois', () => {
  const home = novoHome();
  registrarAprovacao(posAsk(), home);
  const arq = arquivoDe(home, 's1', CMD);
  fs.writeFileSync(arq, JSON.stringify({ criadoEm: Date.now() - VALIDADE_MS - 1000 }));
  assert.equal(pedirAprovacao(pre(CMD), CMD, home).permissionDecision, 'deny');
  assert.equal(fs.existsSync(arq), false, 'a vencida é removida');
});

// --- infeliz: nada além de "Aprovar" na pergunta exata libera ---

test('infeliz: resposta Negar não grava autorização', () => {
  const home = novoHome();
  registrarAprovacao(posAsk({ respostas: { [PERG(CMD)]: 'Negar' } }), home);
  assert.equal(pedirAprovacao(pre(CMD), CMD, home).permissionDecision, 'deny');
});

test('infeliz: resposta em texto livre não grava autorização', () => {
  const home = novoHome();
  registrarAprovacao(posAsk({ respostas: { [PERG(CMD)]: 'pode seguir' } }), home);
  assert.equal(pedirAprovacao(pre(CMD), CMD, home).permissionDecision, 'deny');
});

test('infeliz: resposta "aprovar" em minúscula não conta (valor exato)', () => {
  const home = novoHome();
  registrarAprovacao(posAsk({ respostas: { [PERG(CMD)]: 'aprovar' } }), home);
  assert.equal(pedirAprovacao(pre(CMD), CMD, home).permissionDecision, 'deny');
});

test('infeliz: pergunta que não começa com "Aprovar: " não grava', () => {
  const home = novoHome();
  registrarAprovacao(posAsk({ pergunta: `Pode rodar ${CMD}?` }), home);
  assert.equal(pedirAprovacao(pre(CMD), CMD, home).permissionDecision, 'deny');
});

test('infeliz: pergunta com mais de uma questão não grava', () => {
  const home = novoHome();
  const perguntas = [{ question: PERG(CMD) }, { question: 'outra' }];
  registrarAprovacao(posAsk({ perguntas, respostas: { [PERG(CMD)]: 'Aprovar', outra: 'Aprovar' } }), home);
  assert.equal(pedirAprovacao(pre(CMD), CMD, home).permissionDecision, 'deny');
});

test('infeliz: comando alterado em um caractere segue barrado', () => {
  const home = novoHome();
  registrarAprovacao(posAsk(), home);
  const alterado = 'git commit -m "feat: y"';
  assert.equal(pedirAprovacao(pre(alterado), alterado, home).permissionDecision, 'deny');
  // A autorização do comando original continua lá e passa, uma vez, pelo exato.
  assert.equal(pedirAprovacao(pre(CMD), CMD, home), null);
});

test('infeliz: payload de outra sessão não usa a autorização', () => {
  const home = novoHome();
  registrarAprovacao(posAsk({ sessao: 's1' }), home);
  assert.equal(pedirAprovacao(pre(CMD, 's2'), CMD, home).permissionDecision, 'deny');
  assert.equal(pedirAprovacao(pre(CMD, 's1'), CMD, home), null);
});

test('infeliz: session_id com caractere de caminho é barrado, sem gravar fora do estado', () => {
  const home = novoHome();
  registrarAprovacao(posAsk({ sessao: '../fora' }), home);
  assert.equal(pedirAprovacao(pre(CMD, '../fora'), CMD, home).permissionDecision, 'deny');
  assert.equal(fs.existsSync(path.join(home, '.claude', 'state', 'fora.json')), false);
});

test('infeliz: PostToolUse de outra ferramenta ou sem respostas não grava', () => {
  const home = novoHome();
  registrarAprovacao({ ...posAsk(), tool_name: 'Bash' }, home);
  registrarAprovacao({ ...posAsk(), tool_response: undefined }, home);
  registrarAprovacao({ ...posAsk(), hook_event_name: 'PreToolUse' }, home);
  assert.equal(pedirAprovacao(pre(CMD), CMD, home).permissionDecision, 'deny');
});

test('infeliz: falha de leitura do estado barra (falha fechado)', () => {
  const home = novoHome();
  const semEstado = path.join(home, 'arquivo-comum');
  fs.writeFileSync(semEstado, 'x');
  // HOME que não é diretório: a leitura do estado falha e a chamada tem de ficar barrada.
  assert.equal(pedirAprovacao(pre(CMD), CMD, semEstado).permissionDecision, 'deny');
  assert.doesNotThrow(() => registrarAprovacao(posAsk(), semEstado));
});

test('infeliz: comando vazio ou ausente é barrado', () => {
  const home = novoHome();
  assert.equal(pedirAprovacao(pre(''), '', home).permissionDecision, 'deny');
  assert.equal(pedirAprovacao(pre(CMD), undefined, home).permissionDecision, 'deny');
});

// --- estado: Edit, Write e Bash não gravam em .claude/state (o harness-executor-gate barra) ---

test('estado: Edit, Write e Bash não conseguem gravar a autorização', () => {
  const home = novoHome();
  harnessWrite(home, 's1', { executor: 'haiku', stop: false });
  const alvo = path.join(home, '.claude', 'state', 'aprovacao-clique', 's1-falso.json');
  const negado = (r) => r?.hookSpecificOutput?.permissionDecision === 'deny';
  assert.ok(negado(harnessRun({ hook_event_name: 'PreToolUse', tool_name: 'Edit', session_id: 's1', tool_input: { file_path: alvo } }, home)));
  assert.ok(negado(harnessRun({ hook_event_name: 'PreToolUse', tool_name: 'Write', session_id: 's1', tool_input: { file_path: alvo, content: '{}' } }, home)));
  assert.ok(negado(harnessRun({ hook_event_name: 'PreToolUse', tool_name: 'Bash', session_id: 's1', tool_input: { command: `echo '{}' > ${alvo}` } }, home)));
  assert.ok(negado(harnessRun({ hook_event_name: 'PreToolUse', tool_name: 'Bash', session_id: 's1', tool_input: { command: `rm -f ${alvo}` } }, home)));
  assert.equal(fs.existsSync(alvo), false);
});

// --- CLI: o mesmo arquivo vira o hook PostToolUse registrado em settings.json ---

test('CLI: PostToolUse de AskUserQuestion com Aprovar grava a autorização via stdin', () => {
  const home = novoHome();
  const r = spawnSync(process.execPath, [path.join(HOOKS, 'aprovacao-clique.js')], {
    input: JSON.stringify(posAsk()),
    encoding: 'utf8',
    env: { ...process.env, HOME: home },
  });
  assert.equal(r.status, 0);
  assert.equal(pedirAprovacao(pre(CMD), CMD, home), null);
});
