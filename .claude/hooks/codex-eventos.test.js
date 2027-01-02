#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const RAIZ = path.join(__dirname, '..', '..');
const UPS = path.join(__dirname, 'codex-userpromptsubmit.js');

function homeTemp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'codex-eventos-'));
}

function rodar(programa, entrada, home, extraEnv = {}) {
  return spawnSync(process.execPath, [programa], {
    input: typeof entrada === 'string' ? entrada : JSON.stringify(entrada),
    cwd: RAIZ, encoding: 'utf8',
    env: { ...process.env, HOME: home, PHATI_EXECUTOR_ATIVO: '', ...extraEnv },
    timeout: 10000,
  });
}

test('codex-userpromptsubmit roda os hooks UserPromptSubmit de settings.json e grava a escolha', () => {
  const home = homeTemp();
  try {
    const id = 'codex-ups-sessao';
    const r = rodar(UPS, {
      hook_event_name: 'UserPromptSubmit', session_id: id, cwd: RAIZ,
      model: 'gpt-5.6-luna', permission_mode: 'default',
      prompt: 'Luna como padrão', transcript_path: null, turn_id: 't1',
    }, home);
    assert.equal(r.status, 0, r.stderr);
    const arquivo = path.join(home, '.claude', 'state', 'harness-executor', `${id}.json`);
    assert.equal(JSON.parse(fs.readFileSync(arquivo, 'utf8')).executor, 'luna');
    const saida = r.stdout.trim() ? JSON.parse(r.stdout) : null;
    assert.ok(saida && (saida.hookSpecificOutput?.additionalContext || saida.decision === 'block'));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
