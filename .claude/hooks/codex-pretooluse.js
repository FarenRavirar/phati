#!/usr/bin/env node
'use strict';

const path = require('node:path');
const { adaptar } = require('./adaptador-executor.js');
const { dentroDoProjeto } = require('./escopo-projeto.js');

const RAIZ = path.resolve(__dirname, '..', '..');

function normalizar(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const nome = payload.tool_name === 'shell' ? 'Bash'
    : (payload.tool_name === 'apply_patch' ? 'Edit' : payload.tool_name);
  return { ...payload, tool_name: nome, tool_input: payload.tool_input, cwd: payload.cwd };
}

function executar(payload) {
  const normalizado = normalizar(payload);
  if (!normalizado) return { decisao: 'deny', motivo: 'payload inválido' };
  // Instalado em ~/.codex/hooks.json: fora dos worktrees do phati não bloqueia nem reescreve.
  if (typeof normalizado.cwd === 'string' && normalizado.cwd && path.isAbsolute(normalizado.cwd)
    && !dentroDoProjeto(normalizado.cwd, RAIZ)) {
    return { decisao: 'allow', motivo: null };
  }
  return adaptar(normalizado);
}

function emitir(veredito) {
  const hookSpecificOutput = { hookEventName: 'PreToolUse' };
  if (veredito.decisao === 'allow') {
    if (veredito.updatedInput !== undefined) {
      hookSpecificOutput.permissionDecision = 'allow';
      hookSpecificOutput.updatedInput = veredito.updatedInput;
    }
    if (typeof veredito.additionalContext === 'string' && veredito.additionalContext) {
      hookSpecificOutput.additionalContext = veredito.additionalContext;
    }
  } else {
    hookSpecificOutput.permissionDecision = 'deny';
    hookSpecificOutput.permissionDecisionReason = veredito.motivo || 'hook sem motivo';
  }
  const saida = { hookSpecificOutput };
  process.stdout.write(JSON.stringify(saida));
}

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (parte) => { raw += parte; });
process.stdin.on('end', () => {
  let payload;
  try { payload = JSON.parse(raw); } catch { emitir({ decisao: 'deny', motivo: 'payload inválido: JSON' }); return; }
  emitir(executar(payload));
});

module.exports = { normalizar, emitir, executar };
