#!/usr/bin/env node
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const hook = require('./lembrete-paridade-django.js');

const HOOK = path.join(__dirname, 'lembrete-paridade-django.js');
// Texto literal exigido pelo mantenedor (2026-12-28): a regra falha se a frase sair do hook.
const FRASE_LITERAL = 'Como um dev sênior, após pesquisar as melhores práticas na Internet, e pensando em algo dinâmico, escalonável e robusto, decidiria?';

function pergunta(texto, opcoes = ['Sim', 'Não']) {
  return {
    tool_name: 'AskUserQuestion',
    tool_input: {
      questions: [{
        question: texto,
        header: 'Pergunta',
        multiSelect: false,
        options: opcoes.map((label) => ({ label, description: 'descrição' })),
      }],
    },
  };
}

function contexto(entrada) {
  const r = hook.decidir(entrada);
  return r ? r.hookSpecificOutput.additionalContext : null;
}

function rodar(entrada) {
  const saida = execFileSync(process.execPath, [HOOK], {
    input: typeof entrada === 'string' ? entrada : JSON.stringify(entrada),
    encoding: 'utf8',
  });
  return saida.trim() ? JSON.parse(saida) : null;
}

test('frase dev sênior é a literal do mantenedor (2026-12-28)', () => {
  assert.equal(hook.FRASE_DEV_SENIOR, FRASE_LITERAL);
});

test('toda AskUserQuestion recebe a frase dev sênior, mesmo sem termo de paridade', () => {
  const c = contexto(pergunta('Qual provedor de envio de e-mail usar?'));
  assert.ok(c.includes(FRASE_LITERAL));
  assert.ok(c.includes('pesquise na Internet'));
  assert.ok(!c.includes(hook.MENSAGEM), 'sem gatilho não injeta a regra de paridade');
});

test('pergunta que cita Django injeta a frase e a regra de paridade', () => {
  const r = hook.decidir(pergunta('O Django tem esse botão; o Rust mantém?'));
  assert.equal(r.hookSpecificOutput.hookEventName, 'PreToolUse');
  const c = r.hookSpecificOutput.additionalContext;
  assert.ok(c.includes(FRASE_LITERAL));
  assert.ok(c.includes(hook.MENSAGEM));
  assert.ok(!('permissionDecision' in r.hookSpecificOutput), 'não pode negar nem pedir confirmação');
});

test('pergunta sobre tela, aba, página, botão ou spec 012 dispara a paridade', () => {
  for (const texto of [
    'Qual tela mostra isso?',
    'Essa aba fica na página?',
    'O botão Enviar camada fica?',
    'Conforme a spec 012, faltam abas?',
    'Paridade com o legado?',
  ]) {
    assert.ok(contexto(pergunta(texto)).includes(hook.MENSAGEM), texto);
  }
});

test('gatilho em opção ou descrição também dispara a paridade', () => {
  const entrada = pergunta('Qual caminho seguir?', ['Manter', 'Como no Django']);
  assert.ok(contexto(entrada).includes(hook.MENSAGEM));
  const comDescricao = pergunta('Qual caminho seguir?');
  comDescricao.tool_input.questions[0].options[0].description = 'igual à tela de login';
  assert.ok(contexto(comDescricao).includes(hook.MENSAGEM));
});

test('ferramenta que não é AskUserQuestion não dispara nenhuma regra', () => {
  const entrada = pergunta('O Django tem tela?');
  entrada.tool_name = 'Bash';
  assert.equal(hook.decidir(entrada), null);
});

test('entrada inválida não quebra e não injeta paridade', () => {
  assert.equal(hook.decidir(null), null);
  assert.equal(hook.decidir('texto'), null);
  for (const entrada of [
    { tool_name: 'AskUserQuestion' },
    { tool_name: 'AskUserQuestion', tool_input: { questions: 'Django' } },
    { tool_name: 'AskUserQuestion', tool_input: { questions: [null, 3] } },
    { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 1, options: [{ label: 2 }] }] } },
  ]) {
    const c = contexto(entrada);
    assert.ok(c.includes(FRASE_LITERAL), JSON.stringify(entrada));
    assert.ok(!c.includes(hook.MENSAGEM), JSON.stringify(entrada));
  }
});

test('processo recebe JSON inválido e sai com rc 0 sem saída', () => {
  assert.equal(rodar('não é json'), null);
});

test('processo emite a frase para qualquer AskUserQuestion e a paridade só com gatilho', () => {
  const r = rodar(pergunta('A página da fazenda fica igual ao Django?'));
  assert.ok(r.hookSpecificOutput.additionalContext.includes(FRASE_LITERAL));
  assert.ok(r.hookSpecificOutput.additionalContext.includes(hook.MENSAGEM));
  const s = rodar(pergunta('Qual provedor de envio usar?'));
  assert.ok(s.hookSpecificOutput.additionalContext.includes(FRASE_LITERAL));
  assert.ok(!s.hookSpecificOutput.additionalContext.includes(hook.MENSAGEM));
});
