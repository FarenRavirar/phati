#!/usr/bin/env node
'use strict';
// Descoberta dos testes node de scripts/ (`testes:node` em scripts/package.json). Os padrões são os de antes, relativos a
// scripts/. Com a pausa do gate de complexidade (AGENTS.md §Testes; chave .claude/complexidade-pausada, lida por `pausaDe`
// em complexidade.js), o teste dele sai da lista: não entra no runner nem na saída. Sem a chave (CI), a lista é a de sempre.
// A trava (trava-suite.js) envolve este script sem alvo, então a suíte local continua negada.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pausaDe } = require('./complexidade.js');

const PADROES = ['*.test.js', 'turbo/*.test.js'];
const SOB_PAUSA = new Set(['turbo/complexidade.test.js']);

// Lista os testes de `<raiz>/scripts`, relativos a scripts/. Sem scripts/, lança erro: não roda suíte em pasta errada.
function listar(raiz) {
  const pasta = path.join(raiz, 'scripts');
  if (!fs.existsSync(pasta)) throw new Error(`scripts/ não existe em ${raiz}`);
  const pausado = pausaDe(raiz) !== null;
  const achados = [...new Set(PADROES.flatMap((padrao) => fs.globSync(padrao, { cwd: pasta })))];
  return achados.filter((arquivo) => !(pausado && SOB_PAUSA.has(arquivo))).sort();
}

// Flags repassadas pela trava (`-- --x`) vão antes dos arquivos, como o `node --test "*.test.js"` de antes: nada é descartado.
function argumentosNode(argv, arquivos) {
  return ['--test', ...argv.filter((a) => a.startsWith('-')), ...arquivos];
}

module.exports = { PADROES, SOB_PAUSA, listar, argumentosNode };

if (require.main === module) {
  const raiz = path.join(__dirname, '..', '..');
  let arquivos;
  try {
    arquivos = listar(raiz);
  } catch (erro) {
    console.error(`testes-node: ${erro.message}`);
    process.exitCode = 2;
    return;
  }
  if (arquivos.length === 0) {
    console.error('testes-node: nenhum *.test.js achado em scripts/; não roda suíte vazia');
    process.exitCode = 2;
    return;
  }
  const r = spawnSync(process.execPath, argumentosNode(process.argv.slice(2), arquivos), { cwd: path.join(raiz, 'scripts'), stdio: 'inherit' });
  process.exitCode = r.status ?? 2;
}
