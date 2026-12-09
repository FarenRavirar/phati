#!/usr/bin/env node
'use strict';
// Prova de partição dos shards do CI (.github/workflows/ci.yml, jobs `testes` e `navegador`): a união das listas de
// cada shard tem de ser a lista completa, sem repetir e sem deixar de fora. Uma lista vazia não prova nada, então falha.
// Uso: node scripts/particao.js <completa.txt> <parte-1.txt> [<parte-2.txt> ...]

const fs = require('node:fs');

// Núcleo puro: `completa` e `partes` são arrays de identificadores (um por linha no arquivo).
function compararParticao(completa, partes) {
  const esperado = new Set(completa);
  const contagem = new Map();
  for (const parte of partes) {
    for (const item of parte) contagem.set(item, (contagem.get(item) ?? 0) + 1);
  }
  const faltando = [...esperado].filter((item) => !contagem.has(item));
  const sobrando = [...contagem.keys()].filter((item) => !esperado.has(item));
  const duplicados = [...contagem].filter(([, vezes]) => vezes > 1).map(([item]) => item);
  const ok = esperado.size > 0 && faltando.length === 0 && sobrando.length === 0 && duplicados.length === 0;
  return { ok, total: esperado.size, faltando, sobrando, duplicados };
}

function lerLista(caminho) {
  return fs
    .readFileSync(caminho, 'utf8')
    .split('\n')
    .map((linha) => linha.trim())
    .filter(Boolean);
}

function principal(argumentos) {
  if (argumentos.length < 2) {
    process.stderr.write('uso: node scripts/particao.js <completa.txt> <parte.txt> [<parte.txt> ...]\n');
    return 2;
  }
  const [completa, ...partes] = argumentos;
  const resultado = compararParticao(lerLista(completa), partes.map(lerLista));
  process.stdout.write(
    `particao: total=${resultado.total} partes=${partes.length} faltando=${resultado.faltando.length} ` +
      `sobrando=${resultado.sobrando.length} duplicados=${resultado.duplicados.length} ok=${resultado.ok}\n`,
  );
  for (const item of [...resultado.faltando, ...resultado.sobrando, ...resultado.duplicados].slice(0, 20)) {
    process.stdout.write(`  ${item}\n`);
  }
  return resultado.ok ? 0 : 1;
}

if (require.main === module) process.exitCode = principal(process.argv.slice(2));

module.exports = { compararParticao, lerLista };
