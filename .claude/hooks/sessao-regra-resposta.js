#!/usr/bin/env node
// sessao-regra-resposta — injeta a regra de resposta curta no início do chat e de cada subagente.
//
// Uso: `node sessao-regra-resposta.js SessionStart` (registrado com matchers startup|resume|clear|compact)
//      `node sessao-regra-resposta.js SubagentStart` (sem matcher: todos os subagentes)
// O evento vem do argumento da linha de comando, não do payload: a saída não depende do stdin,
// então payload vazio ou JSON inválido ainda recebe a regra.
//
// Decisão: SessionStart e SubagentStart com hookSpecificOutput.additionalContext · fonte:
// https://code.claude.com/docs/en/hooks.md (SessionStart e SubagentStart: contexto antes do
// primeiro prompt; additionalContext em hookSpecificOutput; matcher omitido casa tudo; consultado
// em 2026-12-11) · escalável: um script para os dois eventos, mesmo molde · robusto: sem
// dependência do payload, evento desconhecido sai em silêncio · dinâmico: o texto fica numa
// constante; quem muda a regra é o mantenedor, não o matcher.

'use strict';

const EVENTOS = new Set(['SessionStart', 'SubagentStart']);

const REGRA = 'Regra de resposta do projeto (decisão do mantenedor, 2026-12-11; fecho do ponytail, 2026-12-21): '
  + 'no chat, o corpo da resposta tem no máximo 1 linha, com poucas palavras. Vocabulário preferido: "sim", "não", '
  + '"seguindo", "continuando" (também aceitos: "ok", "pronto", "aguardo", "parado"). '
  + 'Fecho do ponytail ultra: a última linha começa com "Pulei: ... Risco: ..." (ou "Pulei: nada. Risco: nenhum."); '
  + 'o total é de até 2 linhas, e o fecho sobrepõe a regra de brevidade. '
  + 'Exceções, em prosa normal: aviso de segurança, ação irreversível, pergunta ao mantenedor por AskUserQuestion, '
  + 'falha (com o erro) e saída de comando ou teste com o rc citado (o orquestrador precisa da evidência), '
  + 'e texto que sai do chat (código, commit, doc, PR).';

function montarSaida(evento) {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: evento, additionalContext: REGRA } });
}

module.exports = { montarSaida, REGRA, EVENTOS };

if (require.main === module) {
  const evento = process.argv[2];
  if (EVENTOS.has(evento)) console.log(montarSaida(evento));
}
