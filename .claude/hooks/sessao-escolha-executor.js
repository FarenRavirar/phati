#!/usr/bin/env node
// sessao-escolha-executor — SessionStart: manda o orquestrador perguntar o executor do chat.
//
// Sem padrão gravado para a sessão, o contexto pede AskUserQuestion com a pergunta e os rótulos
// de executor-padrao-gate.js (fonte única). Com padrão já gravado (retomada, /clear, compactação
// com o mesmo session_id), o contexto informa o padrão e não pede a pergunta de novo.
// Se o primeiro prompt do mantenedor já definir o executor, a pergunta não é feita (texto abaixo).
//
// Decisão: SessionStart com hookSpecificOutput.additionalContext · fonte:
// https://code.claude.com/docs/en/hooks.md (SessionStart: matchers startup|resume|clear|compact,
// contexto antes do primeiro prompt; additionalContext; consultado em 2026-12-11) · escalável: mesmo
// estado do executor-padrao-gate, sem arquivo novo · robusto: session_id inválido, payload vazio ou
// JSON quebrado caem em "sem padrão" (pergunta), nunca em erro · dinâmico: o padrão vem do estado da
// sessão, não de texto fixo no hook.
//
// Teste: sessao-escolha-executor.test.js (mesmo diretório).

'use strict';

const os = require('node:os');
const path = require('node:path');
const { lerPayload } = require(path.join(__dirname, 'ler-payload.js'));
const gate = require(path.join(__dirname, 'executor-padrao-gate.js'));
const harness = require(path.join(__dirname, 'harness-executor-gate.js'));

function contexto(padrao) {
  if (padrao) {
    return `Executor do chat já gravado: ${padrao}. Não perguntar de novo qual executor usar.`;
  }
  const opcoes = Object.keys(gate.OPCOES_EXECUTOR_CHAT).join('; ');
  return 'Regra do projeto (CLAUDE.md, decisão do mantenedor): antes de qualquer trabalho neste chat, '
    + `o orquestrador pergunta por AskUserQuestion: "${gate.PERGUNTA_EXECUTOR_CHAT}", com as opções nesta ordem: ${opcoes}. `
    + 'Junto da pergunta, a regra pede PushNotification com status "proactive". '
    + 'A chamada AskUserQuestion deve conter uma pergunta só. '
    + 'As únicas opções são Luna, DeepSeek e Haiku; o executor escolhido fica fixo para toda esta sessão e seus subagentes, inclusive o revisor. '
    + 'Se o primeiro prompt do mantenedor já definir o executor do chat ("X como padrão", "defina X como padrão"), não pergunte. '
    + '"use X" sozinho é pedido de tarefa única e não dispensa a pergunta. '
    + 'A resposta grava o padrão do chat pelo hook executor-padrao-gate.';
}

function padraoDaSessao(entrada, home) {
  const id = entrada && entrada.session_id;
  if (!gate.sessaoValida(id)) return null;
  // O estado do harness é a fonte do gate; o estado legado executor-padrao é lido por harness.read.
  const estado = harness.read(home, id);
  return estado.bad ? null : estado.executor;
}

function montarSaida(entrada, home) {
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: contexto(padraoDaSessao(entrada, home)) },
  });
}

module.exports = { montarSaida, contexto, padraoDaSessao };

if (require.main === module) {
  lerPayload((raw) => {
    let entrada = null;
    try { entrada = JSON.parse(raw); } catch { entrada = null; }
    const home = process.env.HOME || os.homedir();
    console.log(montarSaida(entrada, home));
  });
}
