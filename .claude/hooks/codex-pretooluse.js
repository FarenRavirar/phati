#!/usr/bin/env node
'use strict';

const { adaptar } = require('./adaptador-executor.js');

function normalizar(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const nome = payload.tool_name === 'shell' ? 'Bash'
    : (payload.tool_name === 'apply_patch' ? 'Edit' : payload.tool_name);
  return { ...payload, tool_name: nome, tool_input: payload.tool_input, cwd: payload.cwd };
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
  emitir(adaptar(normalizar(payload)));
});

module.exports = { normalizar, emitir };
