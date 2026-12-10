#!/usr/bin/env node
'use strict';
// suite-completa-gate — PreToolUse(Bash): nega a suíte completa local. Decisão do mantenedor (2026-12-09): a suíte
// inteira roda no CI da PR, dividida em partes; local só o arquivo alterado. Reusa o classificador do
// lembrete-suite-teste (decisão `completa`), que cobre rtk, bypass, bash -c e cd encadeado.
// A regra de liberação é a de scripts/turbo/trava-suite.js (um só lugar): CI, alvo ou PHATI_SUITE_LOCAL=mantenedor.
// O marcador no texto do comando vale como essa variável. A trava técnica está nos runners e nos scripts `testes*`
// (raiz e workspaces); este gate cobre o comando digitado direto, como `node --test` solto, que não passa por eles.
// Decisão `restrito` passa, e `duvida` também, salvo a marcada `negar` (node --test por pasta/glob e complexidade.test.js
// pausado; decisão do mantenedor, 2026-12-10). Arquivo explícito e `bash -n`/`node --check` (checagem de sintaxe) passam.
// Falha aberta em JSON inválido ou em erro do classificador (o gate só nega o que reconhece como suíte completa).

const { analisarComando } = require('./lembrete-suite-teste.js');
// Mesma regra dos runners e dos scripts `testes*` (um só predicado, scripts/turbo/trava-suite.js).
const { decidir: decidirTrava } = require('../../scripts/turbo/trava-suite.js');

const MARCADOR = /(?:^|\s)PHATI_SUITE_LOCAL=mantenedor(?:\s|$)/;

// Devolve a decisão de negar (objeto de hookSpecificOutput) ou null para liberar.
function decidir(entrada, ambiente) {
  if (!entrada || entrada.tool_name !== 'Bash') return null;
  const comando = entrada.tool_input?.command;
  if (typeof comando !== 'string' || !comando.trim()) return null;
  let resultado = null;
  try {
    resultado = analisarComando(comando, entrada.cwd);
  } catch {
    return null;
  }
  // `completa`, e a dúvida marcada `negar` (node --test por pasta, glob ou complexidade.test.js), são negadas.
  if (!resultado || (resultado.decisao !== 'completa' && !resultado.negar)) return null;
  // O marcador no texto do comando vale como a variável de liberação do mantenedor.
  const ambienteComando = MARCADOR.test(comando) ? { ...ambiente, PHATI_SUITE_LOCAL: 'mantenedor' } : ambiente;
  const trava = decidirTrava([], ambienteComando);
  if (trava.liberada) return null;
  return {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason: `${trava.mensagem} Motivo medido: ${resultado.motivo}.`,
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
