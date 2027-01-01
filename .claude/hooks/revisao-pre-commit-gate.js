#!/usr/bin/env node
// revisao-pre-commit-gate — PreToolUse(Bash): NEGA `git commit` sem marcador de revisão vigente.
//
// Vigente = o hash do diff staged agora é igual ao hash registrado pelo revisor-pre-commit (com
// zero bloqueante e as quatro skills), e não há mudança fora do stage. Regra e estado em
// scripts/revisao-pre-commit.js (AGENTS.md §Git).
//
// Alvo de cada commit: o repositório que o próprio comando escolhe (mesmo `coletar` do
// branch-gate). Vários commits: nega se qualquer um negar.
//
// Fora do escopo deste gate: `git commit --amend` (negado pelo autorizacao-gate e pelo deny de
// .claude/settings.json) e comando que não é commit. Alvo indeterminado ou comando aninhado
// além do limite, com commit dentro, nega (fail closed).
//
// Repositório alvo sem skills-lock.json na raiz (ex.: phati-specs) não entra: o gate só vale onde há lock.
// Falha aberta: payload ilegível e fora de repositório. Não há como verificar um commit fora dele.

'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { lerPayload } = require(path.join(__dirname, 'ler-payload.js'));
const { coletar, raizDoAlvo } = require(path.join(__dirname, 'branch-gate.js'));
const { verificar } = require(path.join(__dirname, '..', '..', 'scripts', 'revisao-pre-commit.js'));
const executorPadrao = require('./executor-padrao-gate.js');

const DICA = 'Acione o agente revisor-pre-commit (.claude/agents/revisor-pre-commit.md): ele roda as skills do skills-lock.json sobre o diff staged e termina com a linha `bloqueantes: 0` quando não há achado bloqueante; o hook SubagentStop grava o marcador. Depois tente o commit de novo, sem mudar o stage.';

function negar(motivo) {
  return { motivo };
}

// Decisão do mantenedor: com PHATI_EXECUTOR_ATIVO=1 (rodando dentro do executor) a escolha
// do executor não se aplica; só essa checagem é dispensada, o marcador de revisão continua obrigatório.
function decidir(comando, cwd, sessionId, executorAtivo = process.env.PHATI_EXECUTOR_ATIVO === '1') {
  // --amend fica com os gates que já o negam (autorizacao-gate e deny de settings).
  if (/--amend/.test(comando)) return null;
  const { achados } = coletar(comando, cwd || process.cwd());
  for (const alvo of achados) {
    if (alvo.profundidade) return negar('Comando aninhado além do limite de análise, com commit dentro. Rode o commit em um comando simples.');
    if (alvo.indeterminado) return negar('Commit com diretório que o hook não consegue determinar. Use caminho literal em git -C.');
    const top = raizDoAlvo(alvo);
    if (!top) continue;
    // Repositório sem skills-lock.json (ex.: phati-specs) não tem revisão pré-commit: não se aplica.
    if (!fs.existsSync(path.join(top, 'skills-lock.json'))) continue;
    let escolha = null;
    if (!executorAtivo) {
      escolha = executorPadrao.sessaoValida(sessionId)
        ? executorPadrao.lerEstado(executorPadrao.caminhoEstado(process.env.HOME || require('node:os').homedir(), sessionId))
        : { invalido: true, padrao: null };
      if (escolha.invalido || !escolha.padrao) return negar('escolha do executor ausente ou inválida; escolha o executor');
    }
    const r = verificar(top, escolha);
    if (!r.ok) return negar(`${r.motivo}. ${DICA}`);
  }
  return null;
}

if (require.main === module) {
  lerPayload((raw) => {
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      process.exit(0); // payload ilegível nunca bloqueia trabalho
    }
    const comando = payload?.tool_input?.command ?? '';
    if (!comando) process.exit(0);

    const veredito = decidir(comando, payload.cwd, payload.session_id);
    if (veredito) {
      console.log(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: `[revisao-pre-commit-gate] ${veredito.motivo}`,
        },
      }));
    }
    process.exit(0);
  });
}

module.exports = { decidir };
