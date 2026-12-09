#!/usr/bin/env node
'use strict';
// suite-completa-gate — PreToolUse(Bash): nega a suíte completa local. Decisão do mantenedor (2026-12-09): a suíte
// inteira roda no CI da PR, dividida em partes; local só o arquivo alterado. Reusa o classificador do
// lembrete-suite-teste (decisão `completa`), que cobre rtk, bypass, bash -c e cd encadeado.
// Libera: (1) variável CI definida (runner do CI); (2) marcador `PHATI_SUITE_LOCAL=mantenedor` no próprio comando,
// só quando o mantenedor pede a suíte local. O marcador é disciplina do agente (AGENTS.md), não barreira técnica.
// Decisão `duvida` e `restrito` passam: o lembrete-suite-teste segue lembrando; este gate não afrouxa nada.
// Falha aberta em JSON inválido ou em erro do classificador (o gate só nega o que reconhece como suíte completa).

const { analisarComando } = require('./lembrete-suite-teste.js');

const MARCADOR = /(?:^|\s)PHATI_SUITE_LOCAL=mantenedor(?:\s|$)/;

const MENSAGEM =
  'Suíte completa local negada (AGENTS.md §Testes; decisão do mantenedor, 2026-12-09): a suíte inteira roda no CI da PR, ' +
  'em partes. Local, rode só o arquivo alterado: `npm run testes:python -- -- <caminho>` (pytest), ' +
  '`npm run testes:node -- --filter=<pacote>` (node) ou `npm run tipos`. Motivo medido: {motivo}.';

// Devolve a decisão de negar (objeto de hookSpecificOutput) ou null para liberar.
function decidir(entrada, ambiente) {
  if (!entrada || entrada.tool_name !== 'Bash') return null;
  const comando = entrada.tool_input?.command;
  if (typeof comando !== 'string' || !comando.trim()) return null;
  if (ambiente.CI) return null;
  if (MARCADOR.test(comando)) return null;
  let resultado = null;
  try {
    resultado = analisarComando(comando, entrada.cwd);
  } catch {
    return null;
  }
  if (!resultado || resultado.decisao !== 'completa') return null;
  return {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason: MENSAGEM.replace('{motivo}', resultado.motivo),
  };
}

function lerPayload(funcao) {
  let raw = '';
  process.stdin.on('data', (parte) => {
    raw += parte;
  });
  process.stdin.on('end', () => funcao(raw));
}

if (require.main === module) {
  lerPayload((raw) => {
    let entrada;
    try {
      entrada = JSON.parse(raw);
    } catch {
      process.exit(0);
    }
    const negar = decidir(entrada, process.env);
    if (negar) console.log(JSON.stringify({ hookSpecificOutput: negar }));
    process.exit(0);
  });
}

module.exports = { decidir };
