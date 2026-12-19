#!/usr/bin/env node
'use strict';
// Trava da suíte completa local (AGENTS.md §Testes; decisão do mantenedor, 2026-12-09). Um só predicado, `decidir`,
// usado por quem roda suíte: os runners scripts/turbo/testes-*.sh (`--checar -- "$@"`), os scripts `testes*` da raiz e
// dos workspaces (`node <trava> <comando> -- <alvos>`) e o hook suite-completa-gate.
// Libera com CI definido, com alvo (arquivo ou filtro), com PHATI_SUITE_ALVO (o turbo repassa o alvo por variável e ela
// entra no hash do cache) ou com PHATI_SUITE_LOCAL=mantenedor, a liberação explícita do mantenedor.
// Fora disso, nega com código 2 e diz o comando por arquivo. Sem `--`, não há alvo: a suíte inteira é negada.

const { spawnSync } = require('node:child_process');

const LIBERACAO_MANTENEDOR = 'mantenedor';
const FILTRO = /^--(?:filter|grep|test-name-pattern|shard)(?:=|$)/;
const ARQUIVO = /\.(?:py|js|mjs|cjs|sh|ts|tsx)$/;
const PASTAS_INTEIRAS = new Set(['.', './', '..', '../']);
// Opções do `node --test` que recebem valor separado (`--test-name-pattern AAA`, além da forma `--opcao=valor`). Medido em
// `node --help` (v24.23.0): test-concurrency, test-isolation, test-name-pattern, test-reporter, test-reporter-destination,
// test-shard, test-skip-pattern, test-timeout. O valor segue a opção, nunca vira alvo.
const OPCOES_COM_VALOR = new Set([
  '--test-concurrency', '--test-isolation', '--test-name-pattern', '--test-reporter', '--test-reporter-destination',
  '--test-shard', '--test-skip-pattern', '--test-timeout',
]);

const MENSAGEM = [
  'Suíte completa local negada (AGENTS.md §Testes; decisão do mantenedor, 2026-12-09): a suíte inteira roda no CI da PR, em partes.',
  'Rode o arquivo alterado: `npm run testes:python -- -- <caminho>` (pytest), `npm run testes:node -- --filter=<pacote>` (node) ou `npm run tipos`.',
  'Liberação explícita do mantenedor: `PHATI_SUITE_LOCAL=mantenedor`.',
].join(' ');

// Alvo é arquivo de teste, pasta ou filtro. `.` e `./` contam como suíte inteira.
function ehAlvo(argumento) {
  if (typeof argumento !== 'string' || argumento === '--' || PASTAS_INTEIRAS.has(argumento)) return false;
  if (FILTRO.test(argumento)) return true;
  if (argumento.startsWith('-')) return false;
  return ARQUIVO.test(argumento) || argumento.includes('/');
}

// Separa opções (`-x`, e o valor de uma opção de OPCOES_COM_VALOR junto dela) de alvos posicionais. Não descarta nada:
// o que não é opção vira alvo, na ordem em que veio. Sem isso, `--test-name-pattern AAA` perdia o AAA.
function separarOpcoes(validos) {
  const flags = [];
  const plains = [];
  for (let i = 0; i < validos.length; i += 1) {
    const argumento = validos[i];
    if (!argumento.startsWith('-')) {
      plains.push(argumento);
      continue;
    }
    flags.push(argumento);
    if (OPCOES_COM_VALOR.has(argumento) && i + 1 < validos.length) {
      i += 1;
      flags.push(validos[i]);
    }
  }
  return { flags, plains };
}

// `alvos`: o que foi passado depois do `--`. Devolve { liberada, motivo, mensagem }.
function decidir(alvos, ambiente = {}) {
  if (ambiente.CI) return { liberada: true, motivo: 'CI definido' };
  if (ambiente.PHATI_SUITE_LOCAL === LIBERACAO_MANTENEDOR) return { liberada: true, motivo: 'liberação do mantenedor' };
  if (ambiente.PHATI_SUITE_ALVO) return { liberada: true, motivo: 'alvo repassado pelo turbo' };
  if ((alvos || []).some(ehAlvo)) return { liberada: true, motivo: 'arquivo ou filtro' };
  return { liberada: false, motivo: 'suíte completa sem arquivo nem filtro', mensagem: MENSAGEM };
}

// Separa comando e alvos pelo primeiro `--`. O `--` fica no script de npm, antes do que o npm acrescenta.
// Devolve { codigo, saida } para negar ou checar; ou { codigo: null, comando, args, alvoTexto } para executar.
function executar(argv, ambiente = {}) {
  const indice = argv.indexOf('--');
  let comando = indice === -1 ? argv : argv.slice(0, indice);
  const alvos = indice === -1 ? [] : argv.slice(indice + 1);
  const checar = comando[0] === '--checar';
  if (checar) comando = comando.slice(1);

  const decisao = decidir(alvos, ambiente);
  if (!decisao.liberada) return { codigo: 2, saida: decisao.mensagem };
  if (checar) return { codigo: 0 };
  if (comando.length === 0) return { codigo: 2, saida: 'trava-suite: nada para executar depois do `--`' };

  const validos = alvos.filter((a) => a !== '--');
  const { flags, plains } = separarOpcoes(validos);
  const args = [...comando.slice(1), ...flags, ...(plains.length ? ['--', ...plains] : [])];
  return { codigo: null, comando: comando[0], args, alvoTexto: validos.join(' ') };
}

module.exports = { decidir, executar, ehAlvo, separarOpcoes, OPCOES_COM_VALOR };

if (require.main === module) {
  const resultado = executar(process.argv.slice(2), process.env);
  if (resultado.codigo !== null) {
    if (resultado.saida) process.stderr.write(`${resultado.saida}\n`);
    process.exit(resultado.codigo);
  }
  const ambiente = { ...process.env };
  if (resultado.alvoTexto) ambiente.PHATI_SUITE_ALVO = resultado.alvoTexto;
  const filho = spawnSync(resultado.comando, resultado.args, { stdio: 'inherit', env: ambiente });
  if (filho.error) {
    process.stderr.write(`trava-suite: não executou ${resultado.comando}: ${filho.error.code}\n`);
    process.exit(1);
  }
  process.exit(filho.status ?? 1);
}
