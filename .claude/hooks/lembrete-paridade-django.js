#!/usr/bin/env node
// PreToolUse de AskUserQuestion: injeta duas regras de contexto, sem nunca negar nem pedir confirmação.
// 1) Sempre: a pergunta-guia do Portão (decisão do mantenedor, 2026-12-28), antes de toda pergunta.
// 2) Quando a pergunta cita Django, 012, paridade, tela, página, aba ou botão: a regra de paridade (2026-12-23).
'use strict';

const { lerPayload } = require('./ler-payload.js');

// Mantenedor, 2026-12-28: pesquisar e responder esta frase antes de toda pergunta e decisão.
const FRASE_DEV_SENIOR = 'Como um dev sênior, após pesquisar as melhores práticas na Internet, e pensando em algo dinâmico, escalonável e robusto, decidiria?';

const MENSAGEM_DEV_SENIOR = [
  '[lembrete-decisao-dev-senior] Regra do mantenedor (2026-12-28), permanente e obrigatória: antes desta pergunta, pesquise na Internet e responda:',
  `"${FRASE_DEV_SENIOR}"`,
  'A recomendação da pergunta é a resposta a essa frase, com fonte (link e data). Sem fonte: "não pesquisei", e não vira decisão.',
].join('\n');

// Mantenedor, 2026-12-23: o Django é o piso; pergunta de paridade não se faz.
const MENSAGEM = [
  '[lembrete-paridade-django] Regra do mantenedor (2026-12-23): na reescrita Rust, o que o Django tem de tela e comportamento é o piso. O Rust faz igual ou mais, nunca menos.',
  'Não pergunte se mantém, corta ou simplifica paridade: meça o Django (servidor/) e a spec 012 e implemente.',
  'Pergunte só o que o Django não tem ou algo a mais.',
  'O que já tem spec dona (021 Pessoas/senha/Termos, 021/022 Mais ações e menu, 023 Enviar camada e grupos, 024 Estudos) segue nela e conta como feito só quando a spec dona entregar.',
].join('\n');

// Termos que indicam pergunta de tela, aba, botão ou paridade com o Django.
const GATILHO = /\bdjango\b|\b012\b|paridade|\bp[áa]gina?s?\b|\btelas?\b|\babas?\b|\bbot[ãa]o(?:es)?\b/i;

// Junta os textos que o mantenedor lê: pergunta, cabeçalho, rótulo e descrição das opções.
function textos(input) {
  const perguntas = input?.questions;
  if (!Array.isArray(perguntas)) return [];
  const saida = [];
  for (const p of perguntas) {
    if (!p || typeof p !== 'object') continue;
    saida.push(p.question, p.header);
    if (!Array.isArray(p.options)) continue;
    for (const o of p.options) {
      if (o && typeof o === 'object') saida.push(o.label, o.description);
    }
  }
  return saida.filter((t) => typeof t === 'string');
}

// Devolve o objeto de saída ou null. Toda AskUserQuestion recebe a regra dev sênior; paridade só quando o gatilho casa.
function decidir(entrada) {
  if (!entrada || typeof entrada !== 'object') return null;
  if (entrada.tool_name !== 'AskUserQuestion') return null;
  const partes = [MENSAGEM_DEV_SENIOR];
  if (textos(entrada.tool_input).some((t) => GATILHO.test(t))) partes.push(MENSAGEM);
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      additionalContext: partes.join('\n\n'),
    },
  };
}

if (require.main === module) lerPayload((raw) => {
  try {
    const saida = decidir(JSON.parse(raw));
    if (saida) console.log(JSON.stringify(saida));
  } catch {
    // Falha aberta: lembrete não pode bloquear a pergunta.
  }
  process.exit(0);
});

module.exports = { decidir, textos, GATILHO, MENSAGEM, MENSAGEM_DEV_SENIOR, FRASE_DEV_SENIOR };
