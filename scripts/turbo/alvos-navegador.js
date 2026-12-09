#!/usr/bin/env node
'use strict';
// Quais specs de navegador uma rodada admite (testes-navegador.sh). A fonte é playwright.config.js: testMatch, testIgnore
// de cada projeto e a flag PHATI_PROVA_* que a rodada define. Lê o ambiente na carga, então cada rodada roda com o seu.
// Uso: PHATI_PROVA_GOOGLE=1 node scripts/turbo/alvos-navegador.js navegador/fundo-google.spec.js
// Imprime, um por linha, os alvos admitidos pela config; nada impresso = a rodada não tem spec a rodar.
const path = require('node:path');

const RAIZ = path.resolve(__dirname, '..', '..');
const config = require(path.join(RAIZ, 'playwright.config.js'));

// Padrão do Playwright: string é glob relativo a testDir; regex vale contra o caminho absoluto.
function casa(padrao, caminhoAbsoluto, pastaDeTeste) {
  if (padrao instanceof RegExp) return padrao.test(caminhoAbsoluto);
  return path.matchesGlob(caminhoAbsoluto, path.join(pastaDeTeste, padrao));
}

function admite(alvo) {
  const pastaDeTeste = path.resolve(RAIZ, config.testDir);
  const caminho = path.resolve(RAIZ, alvo);
  if (!caminho.startsWith(pastaDeTeste + path.sep)) return false;
  if (!casa(config.testMatch ?? '*.spec.js', caminho, pastaDeTeste)) return false;
  if ((config.testIgnore ?? []).some((padrao) => casa(padrao, caminho, pastaDeTeste))) return false;
  // Projeto pode ignorar mais; o spec conta se ao menos um projeto o roda.
  const projetos = config.projects?.length ? config.projects : [{}];
  return projetos.some((projeto) => !(projeto.testIgnore ?? []).some((padrao) => casa(padrao, caminho, pastaDeTeste)));
}

module.exports = { admite };

if (require.main === module) {
  for (const alvo of process.argv.slice(2)) {
    if (admite(alvo)) process.stdout.write(`${alvo}\n`);
  }
}
