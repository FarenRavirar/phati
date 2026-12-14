#!/usr/bin/env node
// Peças compartilhadas da análise de comando shell: divide um segmento em palavras e acha o
// nome do executável depois dos envoltórios que o shell aplica ao comando (`rtk`, `env`,
// `sudo`, `nice`, `timeout`, `nohup`, `setsid`, `stdbuf`, `command`, `exec`...). O mapa é
// único para o delegar-executor-gate e o executor-padrao-gate: um bypass reconhecido num
// vale no outro, sem lista paralela. `DINAMICO` quando o próprio nome vem de variável ou
// substituição.
//
// Teste: nome-do-segmento.test.js (mesmo diretório).

'use strict';

const path = require('node:path');

const ENVOLTORIOS = new Set([
  'rtk', 'bypass', 'command', 'builtin', 'exec', 'nohup', 'time', '!', '{', '}',
  'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until',
]);
const SUDO_COM_VALOR = new Set([
  '-u', '-g', '-C', '-h', '-p', '-r', '-t', '-T', '-U',
  '--user', '--group', '--close-from', '--host', '--prompt', '--role', '--type', '--other-user', '--chdir',
]);
const TIMEOUT_COM_VALOR = new Set(['-s', '--signal', '-k', '--kill-after']);
const STDBUF_COM_VALOR = new Set(['-i', '-o', '-e']);
const ATRIBUICAO = /^[A-Za-z_]\w*=/;

// Palavras de um segmento respeitando aspas simples/duplas e barra de escape.
function palavrasDe(segmento) {
  const ps = [];
  let atual = '';
  let tem = false;
  let aspa = null;
  const fim = () => {
    if (tem) ps.push(atual);
    atual = '';
    tem = false;
  };
  for (let i = 0; i < segmento.length; i += 1) {
    const c = segmento[i];
    if (aspa) {
      if (c === '\\' && aspa === '"' && i + 1 < segmento.length) {
        atual += segmento[++i];
        tem = true;
      } else if (c === aspa) {
        aspa = null;
      } else {
        atual += c;
        tem = true;
      }
      continue;
    }
    if (c === '\\' && i + 1 < segmento.length) {
      atual += segmento[++i];
      tem = true;
      continue;
    }
    if (c === "'" || c === '"') {
      aspa = c;
      tem = true;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      fim();
      continue;
    }
    atual += c;
    tem = true;
  }
  fim();
  return ps;
}

// Índice da palavra que é o comando executado, pulando atribuições e envoltórios de shell.
// -1 quando não sobra comando.
function indiceDoComando(palavras) {
  let k = 0;
  for (;;) {
    const p = palavras[k];
    if (p === undefined) return -1;
    if (ATRIBUICAO.test(p)) {
      k += 1;
      continue;
    }
    // O shell aplica o envoltório pelo binário, com ou sem caminho: `/usr/bin/env` é o mesmo
    // comando que `env`. Comparar a palavra inteira deixava `/usr/bin/timeout 9 ...`,
    // `/usr/bin/nohup ...` e `/usr/bin/env ...` passarem sem que o wrapper aparecesse.
    const base = path.basename(p);
    if (ENVOLTORIOS.has(base)) {
      k += 1;
      continue;
    }
    if (base === 'sudo') {
      k += 1;
      while (k < palavras.length && palavras[k].startsWith('-')) k += SUDO_COM_VALOR.has(palavras[k]) ? 2 : 1;
      continue;
    }
    if (base === 'env') {
      k += 1;
      while (k < palavras.length && (ATRIBUICAO.test(palavras[k]) || palavras[k].startsWith('-'))) k += 1;
      continue;
    }
    if (base === 'nice') {
      k += 1;
      if (palavras[k] === '-n') k += 2;
      else if (/^-\d+$/.test(palavras[k] ?? '')) k += 1;
      continue;
    }
    if (base === 'timeout') {
      k += 1;
      while (k < palavras.length && palavras[k].startsWith('-')) k += TIMEOUT_COM_VALOR.has(palavras[k]) ? 2 : 1;
      k += 1; // a duração
      continue;
    }
    // setsid só tem opções sem valor (`-f`, `-c`, `-w`, `--fork`...).
    if (base === 'setsid') {
      k += 1;
      while (k < palavras.length && palavras[k].startsWith('-')) k += 1;
      continue;
    }
    // stdbuf usa `-i`, `-o` e `-e` com modo colado (`-oL`) ou na palavra seguinte (`-o L`).
    if (base === 'stdbuf') {
      k += 1;
      while (k < palavras.length && palavras[k].startsWith('-')) k += STDBUF_COM_VALOR.has(palavras[k]) ? 2 : 1;
      continue;
    }
    return k;
  }
}

// Nome do executável de um segmento, só o basename; null sem comando e `DINAMICO` quando o
// nome vem de variável ou substituição de comando.
function nomeDoSegmento(segmento) {
  const palavras = palavrasDe(segmento);
  const indice = indiceDoComando(palavras);
  if (indice < 0) return null;
  const nome = palavras[indice];
  if (nome.includes('$') || nome.includes('`')) return 'DINAMICO';
  return path.basename(nome);
}

module.exports = { palavrasDe, indiceDoComando, nomeDoSegmento };
