#!/usr/bin/env node
// lembrete-suite-sessao — UserPromptSubmit: injeta a regra de teste uma vez por chat.
//
// Regra do mantenedor (2026-12-02): durante o trabalho roda só o teste do arquivo
// alterado, do caso ou do afetado; a suíte completa roda uma vez, no fim total do
// trabalho; na dúvida, perguntar a ele. O lembrete entra no primeiro prompt de cada
// sessão e não volta a poluir os prompts seguintes (marcador por session_id).
//
// Decisão: UserPromptSubmit adicionalContext uma vez por session_id · fonte:
// https://code.claude.com/docs/en/hooks (UserPromptSubmit/additionalContext) ·
// escalável: um marcador por sessão em cache, sem lista de chats · robusto: se o
// cache falhar, o lembrete repete em vez de sumir · dinâmico: vem do session_id do
// payload, não de configuração fixa.

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { lerPayload } = require(path.join(__dirname, 'ler-payload.js'));

const LEMBRETE = 'Regra do projeto (AGENTS.md §Testes): durante o trabalho, só o teste do arquivo alterado (ou caso/afetado); '
  + 'a suíte completa roda uma vez, no fim total do trabalho. Em caso de dúvida sobre ser o fim total, pergunte ao mantenedor.';

function dirEstado() {
  return process.env.PHATI_LEMBRETE_SUITE_DIR
    || path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'phati', 'hooks');
}

function arquivoDaSessao(sessionId) {
  const seguro = String(sessionId).replace(/[^\w.-]/g, '_').slice(0, 200);
  return path.join(dirEstado(), `lembrete-suite-${seguro}`);
}

function primeiraVez(sessionId) {
  if (!sessionId) return true;
  const arquivo = arquivoDaSessao(sessionId);
  try {
    if (fs.existsSync(arquivo)) return false;
    fs.mkdirSync(path.dirname(arquivo), { recursive: true });
    fs.writeFileSync(arquivo, '');
    return true;
  } catch {
    return true;
  }
}

lerPayload((raw) => {
  let entrada;
  try { entrada = JSON.parse(raw); } catch { process.exit(0); }
  if (!entrada || entrada.tool_name !== undefined) process.exit(0);
  if (!primeiraVez(entrada.session_id)) process.exit(0);
  console.log(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: LEMBRETE,
    },
  }));
  process.exit(0);
});

module.exports = { primeiraVez, arquivoDaSessao, LEMBRETE };
