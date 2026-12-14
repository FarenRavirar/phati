#!/usr/bin/env node
// Suíte do módulo compartilhado nome-do-segmento.js: o nome do executável de um segmento
// depois dos envoltórios que o shell aplica. O delegar-executor-gate e o
// executor-padrao-gate leem o mesmo mapa, então um bypass reconhecido aqui vale nos dois.
//
// Rodar só este arquivo: `node --test .claude/hooks/nome-do-segmento.test.js`.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { palavrasDe, indiceDoComando, nomeDoSegmento } = require('./nome-do-segmento.js');

test('palavrasDe respeita aspas e barra de escape', () => {
  assert.deepEqual(palavrasDe("env VAR=1 nohup phati-executor-codex '/x y' \"t\""), [
    'env', 'VAR=1', 'nohup', 'phati-executor-codex', '/x y', 't',
  ]);
  assert.deepEqual(palavrasDe('a\\ b c'), ['a b', 'c']);
});

test('envoltórios não escondem o comando executado', () => {
  const casos = [
    ['timeout 9 phati-executor-deepseek /x t', 'phati-executor-deepseek'],
    ['timeout --signal=TERM --kill-after=5 9 phati-executor-deepseek /x t', 'phati-executor-deepseek'],
    ['nohup phati-executor-codex /x t', 'phati-executor-codex'],
    ['nice -n 5 phati-executor-deepseek /x t', 'phati-executor-deepseek'],
    ['nice -10 phati-executor-deepseek /x t', 'phati-executor-deepseek'],
    ['command phati-executor-codex /x t', 'phati-executor-codex'],
    ['exec phati-executor-deepseek /x t', 'phati-executor-deepseek'],
    ['rtk bypass phati-executor-hermes /x t', 'phati-executor-hermes'],
    ['env VAR=1 rtk bypass phati-executor-codex /x t', 'phati-executor-codex'],
    ['builtin cd /x', 'cd'],
    ['sudo -u root phati-executor-deepseek /x t', 'phati-executor-deepseek'],
    ['usa-phati', 'usa-phati'],
    // Envoltório chamado por caminho absoluto é o mesmo binário: comparar a palavra inteira
    // deixava `/usr/bin/env`, `/usr/bin/timeout` e `/usr/bin/nohup` passarem sem o wrapper.
    ['/usr/bin/env phati-executor-codex /x t', 'phati-executor-codex'],
    ['/usr/bin/timeout 9 phati-executor-deepseek /x t', 'phati-executor-deepseek'],
    ['/usr/bin/nohup phati-executor-codex /x t', 'phati-executor-codex'],
    ['/usr/bin/sudo -u root phati-executor-deepseek /x t', 'phati-executor-deepseek'],
    ['/usr/bin/nice -n 5 phati-executor-deepseek /x t', 'phati-executor-deepseek'],
    ['/usr/bin/setsid phati-executor-codex /x t', 'phati-executor-codex'],
    ['/usr/bin/stdbuf -oL phati-executor-deepseek /x t', 'phati-executor-deepseek'],
    ['/usr/bin/stdbuf -o L phati-executor-deepseek /x t', 'phati-executor-deepseek'],
    ['/usr/bin/setsid /usr/bin/nohup phati-executor-codex /x t', 'phati-executor-codex'],
    // Comando comum por caminho absoluto continua sendo ele mesmo, não envoltório.
    ['/usr/bin/ls -la /x', 'ls'],
  ];
  for (const [segmento, esperado] of casos) {
    assert.equal(nomeDoSegmento(segmento), esperado, segmento);
  }
});

test('segmento vazio ou só com envoltório não tem comando', () => {
  assert.equal(nomeDoSegmento(''), null);
  assert.equal(nomeDoSegmento('timeout 9'), null);
  assert.equal(nomeDoSegmento('env VAR=1'), null);
  assert.equal(indiceDoComando([]), -1);
  assert.equal(indiceDoComando(['env', 'VAR=1']), -1);
});

test('nome vindo de variável ou substituição é DINAMICO', () => {
  assert.equal(nomeDoSegmento('$CMD /x t'), 'DINAMICO');
  assert.equal(nomeDoSegmento('`whoami` /x'), 'DINAMICO');
  assert.equal(nomeDoSegmento(`${path.join('/usr', 'bin', 'phati-executor-codex')} /x`), 'phati-executor-codex');
});
