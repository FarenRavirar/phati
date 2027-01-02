#!/usr/bin/env node
'use strict';
// Descoberta dos testes node de scripts/ e dos plugins/harness (`testes:node` em scripts/package.json).
// Os padrões são relativos a scripts (daí `../harness` e `../.opencode`).
// A trava (trava-suite.js) envolve este script sem alvo, então a suíte local continua negada.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { OPCOES_COM_VALOR } = require('./trava-suite.js');

const PADROES = [
  '*.test.js',
  'turbo/*.test.js',
  '../harness/**/*.test.js',
  '../.opencode/**/*.test.js',
];

// Lista os testes de `<raiz>/scripts`, relativos a scripts/. Sem scripts/, lança erro: não roda suíte em pasta errada.
function listar(raiz) {
  const pasta = path.join(raiz, 'scripts');
  if (!fs.existsSync(pasta)) throw new Error(`scripts/ não existe em ${raiz}`);
  const achados = [...new Set(PADROES.flatMap((padrao) => fs.globSync(padrao, { cwd: pasta })))];
  // Ordem por unidade de código (a mesma do sort padrão), para a lista não mudar entre máquinas.
  return achados.sort((a, b) => {
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
  });
}

// O que o usuário passou: opções (com o valor das que pedem valor separado) e alvos posicionais. O `--` que a trava põe
// antes dos alvos não vai ao node. Alvo informado vale por ele mesmo (fora de PADROES também), relativo a scripts/.
function separarArgumentos(argv) {
  const opcoes = [];
  const alvos = [];
  let depoisDoSeparador = false;
  for (let i = 0; i < argv.length; i += 1) {
    const argumento = argv[i];
    if (argumento === '--') {
      depoisDoSeparador = true;
      continue;
    }
    if (depoisDoSeparador || !argumento.startsWith('-')) {
      alvos.push(argumento);
      continue;
    }
    opcoes.push(argumento);
    if (OPCOES_COM_VALOR.has(argumento) && i + 1 < argv.length && argv[i + 1] !== '--') {
      i += 1;
      opcoes.push(argv[i]);
    }
  }
  return { opcoes, alvos };
}

// Sem alvo informado, roda a lista de PADROES (`arquivos`); com alvo, roda só os alvos. As opções vêm antes, como o node pede.
function argumentosNode(argv, arquivos) {
  const { opcoes, alvos } = separarArgumentos(argv);
  return ['--test', ...opcoes, ...(alvos.length > 0 ? alvos : arquivos)];
}

module.exports = { PADROES, listar, argumentosNode, separarArgumentos };

if (require.main === module) {
  const raiz = path.join(__dirname, '..', '..');
  let arquivos;
  try {
    arquivos = listar(raiz);
  } catch (error_) {
    console.error(`testes-node: ${error_.message}`);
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
