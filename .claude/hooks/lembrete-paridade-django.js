#!/usr/bin/env node
// Lembra, no PreToolUse de AskUserQuestion, a regra de paridade com o Django na reescrita Rust.
'use strict';

const { lerPayload } = require('./ler-payload.js');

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

// Devolve o objeto de saída ou null. Só injeta contexto; nunca nega nem pede confirmação.
function decidir(entrada) {
  if (!entrada || typeof entrada !== 'object') return null;
  if (entrada.tool_name !== 'AskUserQuestion') return null;
  if (!textos(entrada.tool_input).some((t) => GATILHO.test(t))) return null;
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      additionalContext: MENSAGEM,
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

module.exports = { decidir, textos, GATILHO, MENSAGEM };
