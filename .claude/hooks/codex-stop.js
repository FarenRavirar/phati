#!/usr/bin/env node
'use strict';

// Adaptador Codex Stop: event_name real do hooks.json do Codex CLI
// (docs oficiais learn.chatgpt.com/docs/hooks: Stop recebe last_assistant_message,
// stop_hook_active, transcript_path e aceita decision:block com reason).
// Roda os hooks Stop de .claude/settings.json, a mesma fonte do Claude Code.
// O arquivo é instalado em ~/.codex/hooks.json: fora dos worktrees do phati, não aplica os gates.

const path = require('node:path');
const { adaptarEvento } = require('./adaptador-executor.js');
const { lerPayload } = require('./ler-payload.js');
const { dentroDoProjeto } = require('./escopo-projeto.js');

const RAIZ = path.resolve(__dirname, '..', '..');

function validar(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return 'payload inválido';
  if (typeof payload.cwd !== 'string' || !payload.cwd) return 'payload inválido: cwd';
  if (typeof payload.session_id !== 'string' || !payload.session_id) return 'payload inválido: session_id';
  if (typeof payload.last_assistant_message !== 'string' && payload.last_assistant_message !== null && payload.last_assistant_message !== undefined) {
    return 'payload inválido: last_assistant_message';
  }
  if (typeof payload.transcript_path !== 'string' && payload.transcript_path !== null && payload.transcript_path !== undefined) {
    return 'payload inválido: transcript_path';
  }
  return null;
}

function emitir(resultado) {
  if (!resultado || typeof resultado !== 'object') return;
  if (resultado.decisao === 'deny' || resultado.decisao === 'block') {
    process.stdout.write(JSON.stringify({ decision: 'block', reason: resultado.motivo || 'hook bloqueou' }));
  }
}

function executar(payload, { settingsPath } = {}) {
  const erro = validar(payload);
  if (erro) return { decisao: 'deny', motivo: erro };
  if (!path.isAbsolute(payload.cwd)) return { decisao: 'deny', motivo: 'payload inválido: cwd' };
  if (!dentroDoProjeto(payload.cwd, RAIZ)) return { decisao: 'allow', motivo: null };
  const entrada = { ...payload, hook_event_name: 'Stop' };
  return adaptarEvento('Stop', entrada, { ...(settingsPath ? { settingsPath } : {}), env: process.env, cwd: entrada.cwd });
}

if (require.main === module) {
  lerPayload((raw) => {
    let payload;
    try { payload = JSON.parse(raw); } catch { emitir({ decisao: 'deny', motivo: 'payload inválido: JSON' }); return; }
    emitir(executar(payload));
  });
}

module.exports = { validar, emitir, executar };
