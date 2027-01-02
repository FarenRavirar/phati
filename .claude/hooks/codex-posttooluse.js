#!/usr/bin/env node
'use strict';

// Adaptador Codex PostToolUse: event_name real do hooks.json do Codex CLI
// (docs oficiais learn.chatgpt.com/docs/hooks: PostToolUse recebe tool_name,
// tool_input e tool_response e aceita decision:block + hookSpecificOutput).
// Roda os hooks PostToolUse de .claude/settings.json, a mesma fonte do Claude Code.
// O arquivo é instalado em ~/.codex/hooks.json: fora dos worktrees do phati, não aplica os gates.

const path = require('node:path');
const { adaptarEvento } = require('./adaptador-executor.js');
const { lerPayload } = require('./ler-payload.js');
const { dentroDoProjeto } = require('./escopo-projeto.js');

const RAIZ = path.resolve(__dirname, '..', '..');

function normalizar(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const nome = payload.tool_name === 'shell' ? 'Bash'
    : (payload.tool_name === 'apply_patch' ? 'Edit' : payload.tool_name);
  return { ...payload, hook_event_name: 'PostToolUse', tool_name: nome, tool_input: payload.tool_input, cwd: payload.cwd };
}

function emitir(resultado) {
  if (!resultado || typeof resultado !== 'object') return;
  if (resultado.decisao === 'deny' || resultado.decisao === 'block') {
    const saida = { decision: 'block', reason: resultado.motivo || 'hook bloqueou' };
    if (resultado.additionalContext) {
      saida.hookSpecificOutput = { hookEventName: 'PostToolUse', additionalContext: resultado.additionalContext };
    }
    process.stdout.write(JSON.stringify(saida));
    return;
  }
  if (resultado.additionalContext) {
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: resultado.additionalContext },
    }));
  }
}

function executar(payload, { settingsPath } = {}) {
  const normalizado = normalizar(payload);
  if (!normalizado) return { decisao: 'deny', motivo: 'payload inválido' };
  if (typeof normalizado.tool_name !== 'string' || !normalizado.tool_name) return { decisao: 'deny', motivo: 'payload inválido: tool_name' };
  if (!normalizado.tool_input || typeof normalizado.tool_input !== 'object' || Array.isArray(normalizado.tool_input)) {
    return { decisao: 'deny', motivo: 'payload inválido: tool_input' };
  }
  if (typeof normalizado.cwd !== 'string' || !normalizado.cwd) return { decisao: 'deny', motivo: 'payload inválido: cwd' };
  if (!path.isAbsolute(normalizado.cwd)) return { decisao: 'deny', motivo: 'payload inválido: cwd' };
  if (!dentroDoProjeto(normalizado.cwd, RAIZ)) return { decisao: 'allow', motivo: null };
  return adaptarEvento('PostToolUse', normalizado, { ...(settingsPath ? { settingsPath } : {}), env: process.env, cwd: normalizado.cwd });
}

if (require.main === module) {
  lerPayload((raw) => {
    let payload;
    try { payload = JSON.parse(raw); } catch { emitir({ decisao: 'deny', motivo: 'payload inválido: JSON' }); return; }
    emitir(executar(payload));
  });
}

module.exports = { normalizar, emitir, executar };
