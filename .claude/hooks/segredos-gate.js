#!/usr/bin/env node
// segredos-gate — PreToolUse(Read|Grep|Glob|Edit|Write|Bash): nega ler ou alterar segredo
// (~/.secrets, auth.json do OpenCode, .env). Vale para a sessão principal e para o executor
// externo: o adaptador-executor roda os PreToolUse de settings.json também no processo do
// OpenCode. Limite: o gate só enxerga o que aparece no caminho ou no comando; leitura por
// interpretador (`python -c open(...)`) não é coberta e segue dependendo do isolamento do
// wrapper (PHATI_SKIP_SYSTEMD_RUN=0), medido por teste, não garantido pelo hook.

'use strict';

const path = require('node:path');
const { lerPayload } = require(path.join(__dirname, 'ler-payload.js'));

const LEITORES_DE_ARQUIVO = new Set(['cat', 'head', 'tail', 'less', 'more', 'grep', 'rg', 'sed', 'awk', 'xxd', 'od', 'strings', 'base64', 'cp', 'tee', 'source', 'python', 'python3', 'node', 'jq', 'bat', 'ls', 'find']);
// Git e gh recebem texto livre (mensagem de commit, corpo de PR): só caminho com barra ou til conta.
const TEXTO_LIVRE = new Set(['git', 'gh']);

function ehSegredo(alvo) {
  if (typeof alvo !== 'string' || alvo === '') return false;
  const partes = alvo.split(/[\\/]/);
  const base = partes[partes.length - 1];
  if (partes.includes('.secrets')) return true;
  if (base === 'auth.json') return true;
  if (base === '.env') return true;
  return base.startsWith('.env.') && !base.startsWith('.env.example');
}

function verbo(tokens) {
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_]\w*=/.test(tokens[i])) i += 1;
  if (tokens[i] === 'rtk') i += tokens[i + 1] === 'bypass' ? 2 : 1;
  return tokens[i];
}

function comandoSecreto(comando) {
  const tokens = comando.split(/[\s'"`;&|()<>=]+/).filter(Boolean);
  const nome = path.basename(verbo(tokens) || '');
  const textoLivre = TEXTO_LIVRE.has(nome);
  return tokens.some((t) => ehSegredo(t) && (!textoLivre || /[\\/~]/.test(t)));
}

function decidir(entrada) {
  if (!entrada || typeof entrada !== 'object') return null;
  const input = entrada.tool_input && typeof entrada.tool_input === 'object' ? entrada.tool_input : {};
  const ferramenta = entrada.tool_name;
  if (ferramenta === 'Bash') {
    if (typeof input.command === 'string' && comandoSecreto(input.command)) {
      return '[segredos-gate] comando toca segredo (~/.secrets, auth.json ou .env); negado. Peça ao mantenedor se for preciso.';
    }
    return null;
  }
  if (['Read', 'Grep', 'Glob', 'Edit', 'Write'].includes(ferramenta)) {
    const alvo = input.file_path ?? input.notebook_path ?? input.path;
    if (ehSegredo(alvo)) {
      return `[segredos-gate] ${ferramenta} em segredo (${String(alvo).split(path.sep).join('/')}); negado.`;
    }
  }
  return null;
}

module.exports = { decidir, ehSegredo, comandoSecreto };

if (require.main === module) {
  lerPayload((raw) => {
    let entrada;
    try {
      entrada = JSON.parse(raw);
    } catch {
      process.exit(0); // payload malformado não derruba o turno
    }
    const motivo = decidir(entrada);
    if (motivo) {
      console.log(JSON.stringify({
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: motivo },
      }));
    }
    process.exit(0);
  });
}
