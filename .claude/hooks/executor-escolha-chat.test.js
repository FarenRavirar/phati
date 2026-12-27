#!/usr/bin/env node
// Suíte da gravação do padrão pela resposta à pergunta de escolha do executor (PostToolUse
// AskUserQuestion em executor-padrao-gate.js). Cobre cada rótulo, resposta fora da lista, pergunta
// diferente, session_id hostil e payload quebrado.
//
// Rodar só este arquivo: `node --test .claude/hooks/executor-escolha-chat.test.js`.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOK = path.join(__dirname, 'executor-padrao-gate.js');
const ID = 'sessao-escolha-1';
const PERGUNTA = 'Qual executor usar neste chat?';

function homeTemp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'executor-escolha-chat-'));
}

function rodar(payload, home) {
  return spawnSync(process.execPath, [HOOK], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    env: { ...process.env, HOME: home, PHATI_AGORA_UTC: '2026-12-02T12:00:00Z' },
    encoding: 'utf8',
    timeout: 5000,
  });
}

function respostaEscolha(pergunta, resposta) {
  return {
    hook_event_name: 'PostToolUse',
    session_id: ID,
    tool_name: 'AskUserQuestion',
    tool_input: { questions: [{ question: pergunta, options: [{ label: resposta }] }] },
    tool_response: { answers: { [pergunta]: resposta } },
  };
}

function lerPadrao(home) {
  const p = path.join(home, '.claude', 'state', 'executor-padrao', `${ID}.json`);
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, 'utf8')).padrao;
}

test('cada rótulo da pergunta de escolha grava o padrão correspondente', () => {
  const casos = [
    ['Haiku (Recomendado)', 'haiku'],
    ['DeepSeek', 'deepseek'],
    ['Luna', 'luna'],
  ];
  for (const [rotulo, padrao] of casos) {
    const home = homeTemp();
    const r = rodar(respostaEscolha(PERGUNTA, rotulo), home);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, '', rotulo);
    assert.equal(lerPadrao(home), padrao, rotulo);
  }
});

test('Gemini sozinho não grava padrão; a segunda pergunta grava a conta escolhida', () => {
  for (const [conta, padrao] of [['PH', 'gemini-ph'], ['Tati', 'gemini-tati']]) {
    const home = homeTemp();
    const primeira = rodar(respostaEscolha(PERGUNTA, 'Gemini'), home);
    assert.equal(primeira.status, 0, primeira.stderr);
    assert.equal(lerPadrao(home), null, '"Gemini" sozinho não decide a conta');

    const segunda = rodar(respostaEscolha('Qual conta Gemini usar neste chat?', conta), home);
    assert.equal(segunda.status, 0, segunda.stderr);
    assert.equal(lerPadrao(home), padrao, conta);
  }
});

test('resposta fora dos rótulos não grava padrão', () => {
  const home = homeTemp();
  rodar(respostaEscolha(PERGUNTA, 'Codex'), home);
  rodar(respostaEscolha(PERGUNTA, 'haiku'), home);
  rodar(respostaEscolha(PERGUNTA, 'Gemini PH'), home);
  rodar(respostaEscolha('Qual conta Gemini usar neste chat?', 'Gemini'), home);
  assert.equal(lerPadrao(home), null);
});

test('pergunta diferente com rótulo de executor não grava padrão', () => {
  const home = homeTemp();
  rodar(respostaEscolha('Qual cor?', 'DeepSeek'), home);
  assert.equal(lerPadrao(home), null);
});

test('session_id hostil ou ausente não grava nada e não derruba o hook', () => {
  const home = homeTemp();
  const hostil = rodar({ ...respostaEscolha(PERGUNTA, 'DeepSeek'), session_id: '../fora' }, home);
  assert.equal(hostil.status, 0);
  const semId = { ...respostaEscolha(PERGUNTA, 'DeepSeek') };
  delete semId.session_id;
  assert.equal(rodar(semId, home).status, 0);
  assert.equal(fs.existsSync(path.join(home, '.claude', 'state', 'executor-padrao')), false);
});

test('payload quebrado sai com 0 e não grava', () => {
  const home = homeTemp();
  const r = rodar('{não é json', home);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(fs.existsSync(path.join(home, '.claude', 'state', 'executor-padrao')), false);
});

function preAgent(home, subagent_type) {
  // Com contrato de código (2026-12-27): a trava do pedido de código não é o que este teste mede.
  const prompt = 'Regras: só leitura.\nReaproveitar: nada, medido por rtk rg preAgent\nAssinaturas novas: nenhuma\nTestes: lê o estado.';
  return rodar({ hook_event_name: 'PreToolUse', session_id: ID, tool_name: 'Agent', tool_input: { subagent_type, prompt } }, home);
}

function preBash(home, command) {
  return rodar({ hook_event_name: 'PreToolUse', session_id: ID, tool_name: 'Bash', tool_input: { command } }, home);
}

function lerEstadoChat(home) {
  return JSON.parse(fs.readFileSync(path.join(home, '.claude', 'state', 'executor-padrao', `${ID}.json`), 'utf8'));
}

test('escolha Haiku no chat limpa o pedido avulso deepseek e libera o Agent executor', () => {
  const home = homeTemp();
  rodar({ hook_event_name: 'UserPromptSubmit', session_id: ID, prompt: 'use deepseek' }, home);
  assert.equal(lerEstadoChat(home).pedido_tarefa, 'deepseek', 'pré-condição: pedido avulso gravado');

  const r = rodar(respostaEscolha(PERGUNTA, 'Haiku (Recomendado)'), home);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(lerEstadoChat(home), { padrao: 'haiku', pedido_tarefa: null, espera: false });

  const agent = preAgent(home, 'executor');
  assert.equal(agent.status, 0, agent.stderr);
  assert.equal(agent.stdout, '', `Agent executor devia passar com padrão haiku e veio: ${agent.stdout}`);
});

test('escolha Haiku no chat não libera o wrapper direto do DeepSeek sem autorização', () => {
  const home = homeTemp();
  rodar({ hook_event_name: 'UserPromptSubmit', session_id: ID, prompt: 'use deepseek' }, home);
  rodar(respostaEscolha(PERGUNTA, 'Haiku (Recomendado)'), home);
  const r = preBash(home, 'phati-executor-deepseek /dir "tarefa"');
  const saida = JSON.parse(r.stdout);
  assert.equal(saida.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(saida.hookSpecificOutput.permissionDecisionReason, /fallback/);
});

test('resposta com "Autorizo o OpenCode agora" autoriza o wrapper DeepSeek para o resto do chat', () => {
  const home = homeTemp();
  const r = rodar(respostaEscolha('Posso usar o DeepSeek pelo OpenCode?', 'Autorizo o OpenCode agora'), home);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lerPadrao(home), 'deepseek');
  const bash = preBash(home, 'phati-executor-deepseek /dir "tarefa"');
  assert.equal(bash.status, 0, bash.stderr);
  assert.equal(bash.stdout, '', `wrapper devia passar e veio: ${bash.stdout}`);
});

test('resposta negando o OpenCode não autoriza o wrapper DeepSeek', () => {
  const home = homeTemp();
  const r = rodar(respostaEscolha('Posso usar o DeepSeek pelo OpenCode?', 'Não autorizo o OpenCode'), home);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(lerPadrao(home), null);
  const bash = preBash(home, 'phati-executor-deepseek /dir "tarefa"');
  assert.equal(JSON.parse(bash.stdout).hookSpecificOutput.permissionDecision, 'deny');
});

test('resposta à escolha do executor grava o padrão e não cancela a espera ativa', () => {
  const home = homeTemp();
  rodar({ hook_event_name: 'UserPromptSubmit', session_id: ID, prompt: 'esperar' }, home);
  const r = rodar(respostaEscolha(PERGUNTA, 'DeepSeek'), home);
  assert.equal(r.status, 0, r.stderr);
  const estado = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'state', 'executor-padrao', `${ID}.json`), 'utf8'));
  assert.deepEqual(estado, { padrao: 'deepseek', pedido_tarefa: null, espera: true });
});
