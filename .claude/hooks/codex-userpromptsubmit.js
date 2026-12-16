#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { processarPrompt, sessaoValida } = require('./executor-padrao-gate.js');

const RAIZ = fs.realpathSync(path.resolve(__dirname, '..', '..'));
const CAMPOS = new Set([
  'agent_id', 'agent_type', 'cwd', 'hook_event_name', 'model', 'permission_mode',
  'prompt', 'session_id', 'transcript_path', 'turn_id',
]);
const MODOS = new Set(['default', 'acceptEdits', 'plan', 'dontAsk', 'bypassPermissions']);

function dentroDaRaiz(cwd) {
  try {
    const real = fs.realpathSync(cwd);
    return real === RAIZ || real.startsWith(`${RAIZ}${path.sep}`);
  } catch {
    return false;
  }
}

function validar(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return 'payload inválido: objeto';
  if (Object.keys(payload).some((campo) => !CAMPOS.has(campo))) return 'payload inválido: campo não previsto';
  if (payload.hook_event_name !== 'UserPromptSubmit') return 'evento inválido';
  if (typeof payload.cwd !== 'string' || !path.isAbsolute(payload.cwd) || !dentroDaRaiz(payload.cwd)) return 'cwd fora do repositório';
  if (typeof payload.session_id !== 'string' || !sessaoValida(payload.session_id)) return 'session_id inválido';
  if (typeof payload.model !== 'string' || payload.model.length === 0) return 'model inválido';
  if (!MODOS.has(payload.permission_mode)) return 'permission_mode inválido';
  if (typeof payload.prompt !== 'string') return 'prompt inválido';
  if (!(typeof payload.transcript_path === 'string' || payload.transcript_path === null)) return 'transcript_path inválido';
  if (typeof payload.turn_id !== 'string' || payload.turn_id.length === 0) return 'turn_id inválido';
  if (Object.prototype.hasOwnProperty.call(payload, 'agent_id') || Object.prototype.hasOwnProperty.call(payload, 'agent_type')) {
    return 'subagente negado';
  }
  if (process.env.PHATI_EXECUTOR_ATIVO === '1') return 'executor aninhado negado';
  return null;
}

function adaptar(payload, home = process.env.HOME || os.homedir()) {
  const motivo = validar(payload);
  if (motivo) return false;
  processarPrompt(payload, home);
  return true;
}

function principal() {
  let bruto = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (parte) => { bruto += parte; });
  process.stdin.on('end', () => {
    let payload;
    try {
      payload = JSON.parse(bruto);
    } catch {
      return;
    }
    adaptar(payload);
  });
}

module.exports = { validar, adaptar, dentroDaRaiz };
if (require.main === module) principal();
