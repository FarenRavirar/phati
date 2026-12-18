#!/usr/bin/env node
// Lembra a ordem do mantenedor sem negar o ciclo teste-primeiro.
'use strict';

const path = require('node:path');
const { lerPayload } = require('./ler-payload.js');
const { analisarComando } = require('./lembrete-suite-teste.js');
const { git, raizRepo } = require('../../scripts/revisao-pre-commit.js');
const revisaoDelta = require('../../scripts/revisao-delta.js');

const MENSAGEM = 'rode o revisor-pre-commit antes dos testes (ordem do mantenedor, 2026-12-18)';

function temDiff(raiz) {
  const staged = git(raiz, ['diff', '--cached', '--quiet']);
  if (staged.status !== 0) return true;
  const arvore = git(raiz, ['diff', '--quiet']);
  if (arvore.status !== 0) return true;
  const novos = git(raiz, ['ls-files', '--others', '--exclude-standard', '-z']);
  return novos.status === 0 && novos.out.length > 0;
}

function precisaLembrete(entrada) {
  if (!entrada || entrada.tool_name !== 'Bash') return false;
  const comando = entrada.tool_input?.command;
  if (typeof comando !== 'string' || !comando.trim()) return false;
  if (!analisarComando(comando, entrada.cwd)) return false;
  const raiz = raizRepo(entrada.cwd || process.cwd());
  if (!raiz || !temDiff(raiz)) return false;
  try {
    const plano = revisaoDelta.planejarRevisao(raiz);
    const foraDoStage = git(raiz, ['diff', '--quiet']).status !== 0
      || git(raiz, ['ls-files', '--others', '--exclude-standard', '-z']).out.length > 0;
    return plano.modo !== 'delta' || plano.arquivos.length > 0 || foraDoStage;
  } catch {
    return false;
  }
}

function emitir(entrada) {
  if (!precisaLembrete(entrada)) return;
  console.log(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      additionalContext: MENSAGEM,
    },
  }));
}

if (require.main === module) lerPayload((raw) => {
  try {
    const entrada = JSON.parse(raw);
    emitir(entrada);
  } catch {
    // Falha aberta: lembrete não pode quebrar o ciclo de teste.
  }
  process.exit(0);
});

module.exports = { precisaLembrete, temDiff, MENSAGEM };
