#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const stop = require('./codex-stop.js');

const RAIZ = path.join(__dirname, '..', '..');
const STOP = path.join(__dirname, 'codex-stop.js');

function homeTemp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'codex-stop-'));
}

function rodar(entrada, home, extraEnv = {}) {
  return spawnSync(process.execPath, [STOP], {
    input: typeof entrada === 'string' ? entrada : JSON.stringify(entrada),
    cwd: RAIZ, encoding: 'utf8',
    env: { ...process.env, HOME: home, PHATI_EXECUTOR_ATIVO: '', ...extraEnv },
    timeout: 10000,
  });
}

test('codex-stop: Stop real bloqueia resposta longa e respeita stop_hook_active', () => {
  const home = homeTemp();
  try {
    const payload = {
      hook_event_name: 'Stop', session_id: 'codex-stop-sessao', cwd: RAIZ,
      stop_hook_active: false, transcript_path: null,
      last_assistant_message: 'linha um\nlinha dois',
    };
    const r = rodar(payload, home);
    assert.equal(r.status, 0, r.stderr);
    const saida = JSON.parse(r.stdout);
    assert.equal(saida.decision, 'block');
    assert.match(saida.reason, /resposta-final/);
    const inativo = rodar({ ...payload, stop_hook_active: true }, home);
    assert.equal(inativo.status, 0);
    assert.equal(inativo.stdout, '');
    const invalido = rodar('{', home);
    assert.equal(invalido.status, 0);
    assert.equal(JSON.parse(invalido.stdout).decision, 'block');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('codex-stop executar nega payload inválido e libera Stop curto', () => {
  assert.match(stop.executar({ cwd: RAIZ }).motivo, /payload inválido/);
  assert.match(stop.executar({ hook_event_name: 'Stop', session_id: 's1', cwd: RAIZ, last_assistant_message: 42 }).motivo, /last_assistant_message/);
  assert.match(stop.executar({ hook_event_name: 'Stop', session_id: 's1', cwd: RAIZ, transcript_path: 7 }).motivo, /transcript_path/);
  const r = stop.executar({ hook_event_name: 'Stop', session_id: 's1', cwd: RAIZ, last_assistant_message: 'ok', transcript_path: null, stop_hook_active: false });
  assert.equal(r.decisao, 'allow');
});

test('codex-stop ignora projeto alheio: hook global não bloqueia sessão de outro repositório', () => {
  const alheio = homeTemp();
  const home = homeTemp();
  try {
    const payload = {
      hook_event_name: 'Stop', session_id: 'sess-outro', cwd: alheio,
      stop_hook_active: false, transcript_path: null,
      last_assistant_message: 'linha um\nlinha dois',
    };
    const r = rodar(payload, home);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, '');
    assert.equal(stop.executar(payload).decisao, 'allow');
  } finally {
    fs.rmSync(alheio, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});
