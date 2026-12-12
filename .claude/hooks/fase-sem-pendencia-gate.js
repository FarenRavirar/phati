#!/usr/bin/env node
// fase-sem-pendencia-gate — PreToolUse(Bash): nega commit e PR quando uma fase de spec fechada tem pendência.
//
// Regra (AGENTS.md §Decisão, pausa e dúvida; errors.md, entrada de fase fechada com pendência): fase fechada não tem
// tarefa aberta nem pendência sem ORDEM-DO-MANTENEDOR. Quem decide é `scripts/fase-sem-pendencia.js` (rc 0 passa,
// rc 1 reprova com a lista `arquivo:linha:motivo`). Este hook só chama o script e nega.
//
// Gatilhos (texto canônico do shell-analise, como o autorizacao-gate): `git commit`, `gh pr create`, `gh pr merge`.
// Nega quando o script sai com rc 1; também nega quando o script quebra (rc diferente de 0 e 1, erro de execução,
// timeout): fail-closed, porque o gate é o que impede fechar fase com pendência. Passa silencioso com rc 0, inclusive
// quando as specs não existem (CI público: o script devolve rc 0 com aviso).
//
// Decisão: hook PreToolUse com permissionDecision "deny" · fonte: https://code.claude.com/docs/en/hooks (PreToolUse,
// permissionDecision, conferido em 2026-12-11) · escalável: um script de regra, o hook só chama e nega · robusto: fail-closed
// no erro do script, testado em `fase-sem-pendencia-gate.test.js` · dinâmico: a lista de pendências vem do tasks.md, não
// de constante aqui.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { lerPayload } = require(path.join(__dirname, 'ler-payload.js'));
const { percorrer, desmontarGit } = require(path.join(__dirname, 'shell-analise.js'));

const SCRIPT_PADRAO = path.resolve(__dirname, '..', '..', 'scripts', 'fase-sem-pendencia.js');
const TIMEOUT_MS = 30000;
const AMPLO = /git|gh/;

// Acha commit e PR no texto do comando. `profundo` = texto além do limite de análise que cita git/gh: nega também.
function acharGatilho(command) {
  let achou = false;
  let profundo = false;
  percorrer(command, [null], (cmd) => {
    if (cmd.profundidade) {
      if (AMPLO.test(cmd.texto)) profundo = true;
      return;
    }
    if (cmd.dado) return;
    if (cmd.nome === 'git' && desmontarGit(cmd.palavras).sub === 'commit') achou = true;
    if (cmd.nome === 'gh') {
      const [a, b] = cmd.palavras.map((p) => p.v);
      if (a === 'pr' && (b === 'create' || b === 'merge')) achou = true;
    }
  });
  return achou || profundo;
}

// Devolve null (passa) ou { motivo } (nega). Não encerra o processo: o teste chama direto.
function decidir(command, { script = SCRIPT_PADRAO, rodar = spawnSync } = {}) {
  if (typeof command !== 'string' || command === '') return null;
  if (!acharGatilho(command)) return null;
  if (!fs.existsSync(script)) {
    return { motivo: `script do gate de fase ausente (${script}). Negado por segurança.` };
  }
  const r = rodar(process.execPath, [script], { encoding: 'utf8', timeout: TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error) {
    return { motivo: `gate de fase não rodou (${r.error.code || r.error.message}). Negado por segurança; rode \`node scripts/fase-sem-pendencia.js\` e corrija antes de commit, PR ou merge.` };
  }
  if (r.status === 0) return null;
  const saida = `${r.stdout || ''}${r.stderr || ''}`.trim();
  if (r.status === 1) {
    return { motivo: `fase de spec fechada com pendência (AGENTS.md §Decisão, pausa e dúvida). Falta:\n${saida}\nAbra a tarefa com ORDEM-DO-MANTENEDOR: AAAA-MM-DD (ordem registrada do mantenedor) ou MOVIDA: T<fase>.<n>, ou feche a pendência.` };
  }
  return { motivo: `gate de fase saiu com rc ${r.status} (erro, não é reprovação de conteúdo). Negado por segurança:\n${saida}` };
}

module.exports = { decidir, acharGatilho, SCRIPT_PADRAO };

if (require.main === module) {
  lerPayload((raw) => {
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      process.exit(0); // payload ilegível não bloqueia trabalho (mesmo critério do autorizacao-gate)
    }
    const command = payload?.tool_input?.command ?? '';
    let resultado;
    try {
      resultado = decidir(command);
    } catch (erro) {
      resultado = { motivo: `erro inesperado no gate de fase (${erro && erro.message}). Negado por segurança.` };
    }
    if (resultado) {
      console.log(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: `[fase-sem-pendencia-gate] ${resultado.motivo}`,
        },
      }));
    }
    process.exit(0);
  });
}
