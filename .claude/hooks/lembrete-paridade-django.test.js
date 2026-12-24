#!/usr/bin/env node
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const hook = require('./lembrete-paridade-django.js');

const HOOK = path.join(__dirname, 'lembrete-paridade-django.js');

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

function rodar(entrada) {
  const saida = execFileSync(process.execPath, [HOOK], {
    input: typeof entrada === 'string' ? entrada : JSON.stringify(entrada),
    encoding: 'utf8',
  });
  return saida.trim() ? JSON.parse(saida) : null;
}

test('pergunta que cita Django injeta a regra de paridade', () => {
  const r = hook.decidir(pergunta('O Django tem esse botão; o Rust mantém?'));
  assert.equal(r.hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(r.hookSpecificOutput.additionalContext, hook.MENSAGEM);
  assert.ok(!('permissionDecision' in r.hookSpecificOutput), 'não pode negar nem pedir confirmação');
});

test('pergunta sobre tela, aba, página, botão ou spec 012 dispara', () => {
  for (const texto of [
    'Qual tela mostra isso?',
    'Essa aba fica na página?',
    'O botão Enviar camada fica?',
    'Conforme a spec 012, faltam abas?',
    'Paridade com o legado?',
  ]) {
    assert.ok(hook.decidir(pergunta(texto)), texto);
  }
});

test('gatilho em opção ou descrição também dispara', () => {
  const entrada = pergunta('Qual caminho seguir?', ['Manter', 'Como no Django']);
  assert.ok(hook.decidir(entrada));
  const comDescricao = pergunta('Qual caminho seguir?');
  comDescricao.tool_input.questions[0].options[0].description = 'igual à tela de login';
  assert.ok(hook.decidir(comDescricao));
});

test('pergunta sem termo de paridade não dispara', () => {
  assert.equal(hook.decidir(pergunta('Qual provedor de envio de e-mail usar?')), null);
  assert.equal(hook.decidir(pergunta('Tabela de custos ou planilha?')), null);
  assert.equal(hook.decidir(pergunta('Commite agora?', ['Sim', 'Não'])), null);
});

test('ferramenta que não é AskUserQuestion não dispara', () => {
  const entrada = pergunta('O Django tem tela?');
  entrada.tool_name = 'Bash';
  assert.equal(hook.decidir(entrada), null);
});

test('entrada inválida não dispara nem quebra', () => {
  assert.equal(hook.decidir(null), null);
  assert.equal(hook.decidir('texto'), null);
  assert.equal(hook.decidir({ tool_name: 'AskUserQuestion' }), null);
  assert.equal(hook.decidir({ tool_name: 'AskUserQuestion', tool_input: { questions: 'Django' } }), null);
  assert.equal(hook.decidir({ tool_name: 'AskUserQuestion', tool_input: { questions: [null, 3] } }), null);
  assert.equal(hook.decidir({ tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 1, options: [{ label: 2 }] }] } }), null);
});

test('processo recebe JSON inválido e sai com rc 0 sem saída', () => {
  assert.equal(rodar('não é json'), null);
});

test('processo emite additionalContext para pergunta de paridade e nada para as demais', () => {
  const r = rodar(pergunta('A página da fazenda fica igual ao Django?'));
  assert.equal(r.hookSpecificOutput.additionalContext, hook.MENSAGEM);
  assert.equal(rodar(pergunta('Qual provedor de envio usar?')), null);
});
