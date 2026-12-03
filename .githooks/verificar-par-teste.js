#!/usr/bin/env node
'use strict';
// Barreira de pré-commit do par arquivo–teste (AGENTS.md §Testes).
//
// Arquivo de código em stage precisa de teste irmão, já existente ou no mesmo commit:
// - Python em `servidor/`: `servidor/<app>/<modulo>.py` ↔ `servidor/<app>/testes/test_<modulo>.py`
//   (módulo aninhado usa o nome do arquivo: o par fica em `servidor/<app>/testes/`);
// - JS/TS: `<nome>.test.<ext>` ao lado.
// Isentos: `static/projeto/terceiros/maplibre/` e `terceiros/pmtiles/` (código embutido, coberto pelo teste de hash) e a lista fixa do AGENTS.md (`__init__.py`, `migrations/`, `manage.py`, `apps.py`,
// `wsgi.py`, `asgi.py`) e os próprios testes. `conftest.py` exige par (achado do Codex no PR #1).
// Arquivo na raiz de `servidor/` tem o par em `servidor/projeto/testes/`.
// O inverso também vale: apagar ou renomear um teste que ainda é o par de um módulo rastreado bloqueia
// (achado do Codex no PR #1: a exclusão isolada passava).
// O par existir não prova o teste: cobertura e mutação manual continuam valendo.
// Falha ao ler o git bloqueia o commit (falha fechada).
// Com um argumento (`<base>`), confere `<base>...HEAD` em vez do stage: é o uso do CI, que não tem stage.

const { execFileSync } = require('node:child_process');

const ISENTOS_PY = new Set(['__init__.py', 'manage.py', 'apps.py', 'wsgi.py', 'asgi.py']);
const EXTENSOES_JS = /\.(js|jsx|ts|tsx|mjs|cjs)$/;

// Devolve o caminho do par esperado, ou null quando o arquivo não exige par.
function parEsperado(caminho) {
  const c = caminho.replace(/\\/g, '/');
  const partes = c.split('/');
  const nome = partes[partes.length - 1];
  if (/^servidor\/[^/]+\/.+\.py$/.test(c)) {
    if (ISENTOS_PY.has(nome) || partes.includes('migrations') || partes.includes('testes')) return null;
    return `servidor/${partes[1]}/testes/test_${nome}`;
  }
  // Arquivo na raiz de `servidor/` (ex.: conftest.py) não tem app: o par fica no pacote do projeto.
  if (/^servidor\/[^/]+\.py$/.test(c)) {
    return ISENTOS_PY.has(nome) ? null : `servidor/projeto/testes/test_${nome}`;
  }
  // Specs do Playwright (`navegador/*.spec.js`) são o próprio teste (spec 002, T5.0). Auxiliares em `navegador/`
  // (`axe.js`, `apoio.js`) e `playwright.config.js` seguem exigindo o `.test.js` irmão (Codex e Sourcery, PR #22).
  if (/^navegador\/[^/]+\.spec\.js$/.test(c)) return null;
  // Código de terceiros embutido (MapLibre, spec 004 T1.3) não tem teste irmão: `test_maplibre_terceiros.py` fixa o hash de cada arquivo.
  // Só `terceiros/maplibre/`: biblioteca nova em outra pasta precisa do próprio par ou do próprio teste de hash.
  if (/^servidor\/projeto\/static\/projeto\/terceiros\/(maplibre|pmtiles)\//.test(c)) return null;
  if (EXTENSOES_JS.test(nome) && !/\.test\.[^.]+$/.test(nome) && !nome.endsWith('.d.ts')) {
    return c.replace(EXTENSOES_JS, (ext) => `.test${ext}`);
  }
  return null;
}

// Núcleo puro. `rastreados` é o índice do git depois do commit (nunca o disco: arquivo untracked e
// fora do stage não vai para o commit); `caminhos` são os adicionados/alterados e `removidos` os apagados
// (renomeação conta o nome antigo como removido).
function verificar({ caminhos, removidos = [], rastreados }) {
  const indice = new Set(rastreados.map((c) => c.replace(/\\/g, '/')));
  const achados = [];
  for (const caminho of caminhos) {
    const par = parEsperado(caminho);
    if (par && !indice.has(par)) achados.push({ arquivo: caminho, par });
  }
  const apagados = new Set(removidos.map((c) => c.replace(/\\/g, '/')));
  for (const modulo of indice) {
    const par = parEsperado(modulo);
    if (par && apagados.has(par) && !indice.has(par)) achados.push({ arquivo: modulo, par });
  }
  return achados;
}

function git(argumentos, opcoes = {}) {
  return execFileSync('git', argumentos, { maxBuffer: 256 * 1024 * 1024, ...opcoes });
}

function listar(raiz, argumentos) {
  return git(argumentos, { cwd: raiz, encoding: 'utf8' }).split('\0').filter(Boolean);
}

function principal() {
  const raiz = git(['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const alvo = process.argv[2] ? [`${process.argv[2]}...HEAD`] : ['--cached'];
  const caminhos = listar(raiz, ['diff', ...alvo, '--name-only', '--diff-filter=ACMR', '-z']);
  const removidos = listar(raiz, ['diff', ...alvo, '--name-only', '--diff-filter=D', '--no-renames', '-z']);
  // `git add -N` põe o arquivo no índice vazio, mas ele não entra no commit. `--ita-invisible-in-index` o mostra
  // como "A" no diff do disco contra o índice em qualquer versão do git (achado do CodeRabbit, PR #1).
  // Com `<base>`, o que vale é a árvore de HEAD: o stage do CI não conta (achado do CodeRabbit, PR #2).
  // `--no-renames`: sem ele, teste renomeado com `add -N` vira R (medido: R100) e sai deste conjunto, contando como rastreado.
  const soIntencao = new Set(listar(raiz, ['diff', '--ita-invisible-in-index', '--name-only', '--no-renames', '--diff-filter=A', '-z']));
  const rastreados = process.argv[2]
    ? listar(raiz, ['ls-tree', '-r', '-z', '--name-only', 'HEAD'])
    : listar(raiz, ['ls-files', '-z']).filter((c) => !soIntencao.has(c));
  const achados = verificar({ caminhos, removidos, rastreados });
  if (achados.length === 0) return 0;
  process.stderr.write('COMMIT BLOQUEADO: arquivo de código sem teste irmão (AGENTS.md §Testes).\n');
  for (const a of achados) process.stderr.write(`  ${a.arquivo} — falta ${a.par}\n`);
  return 1;
}

if (require.main === module) {
  try {
    process.exit(principal());
  } catch (erro) {
    process.stderr.write(`COMMIT BLOQUEADO: a verificação falhou (${erro.message}).\n`);
    process.exit(1);
  }
}

module.exports = { verificar, parEsperado };
