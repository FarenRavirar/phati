#!/usr/bin/env node
'use strict';
// Trava contra código público sem uso em Rust (AGENTS.md §Código; decisão do mantenedor, 2026-12-26).
// Motivo medido: concessao.rs, titularidade.rs e parte de convite.rs tinham centenas de linhas `pub` em crates/dominio
// sem chamador de produção; o rustc não avisa `pub` sem uso em biblioteca.
//
// Regra: cada item `pub` (fn, const, static, struct, enum, trait, type, union; com async, const fn, unsafe) ADICIONADO em
// crates/*/src precisa de ao menos uma referência, pelo nome, em código de produção de crates/*/src além da própria
// definição. Não contam comentários, strings, blocos `#[cfg(test)]` ou `#[cfg(all(...))]` com `test` (qualquer outro cfg conta como produção), crates/*/tests nem
// `pub(crate)` (o rustc já cobre). Um bloco `impl` que começa na linha e tem o nome como tipo (`impl X`, `impl<T> X<T>`,
// `impl Tr for X`) não conta; o nome como argumento (`impl From<X> for E`, `impl Into<X>`) conta.
// Limite conhecido: a referência é por nome, não por caminho; um nome igual em outro módulo conta como uso, e um
// `pub use` de reexportação também conta. A trava só pega o que o diff acrescenta; item antigo não é revisto.
// Exceção: `ORDEM-DO-MANTENEDOR: AAAA-MM-DD` (data real) na linha imediatamente acima do item.
//
// Uso: node scripts/rust-pub-sem-uso.js            (lê o stage: pré-commit)
//      node scripts/rust-pub-sem-uso.js <base>     (lê <base>...HEAD: CI da PR)
// Saída: `arquivo:linha: ...` por achado. rc 0 sem achado; rc 1 com achado; rc 2 erro de git ou de uso (falha fechada).
//
// Decisão: verificador de diff próprio, sem dependência nova · fonte: git diff e git show (doc do git, sem rede) ·
// escalável: uma regra para todos os crates, sem lista de nomes · robusto: testado no caminho feliz e no infeliz
// (scripts/rust-pub-sem-uso.test.js) · dinâmico: o uso vem do próprio código do stage, não de constante.

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');

// git por caminho fixo do sistema (Sonar S4036: sem depender do PATH); sem ele, falha fechada (rc 2).
const GIT = ['/usr/bin/git', '/usr/local/bin/git'].find((caminho) => fs.existsSync(caminho));
// Base vem da linha de comando: não pode virar opção do git (`--...`) nem ter espaço.
const RE_BASE = /^[A-Za-z0-9_][A-Za-z0-9._/~^-]*$/;

const PATHSPEC = ':(glob)crates/*/src/**/*.rs';
const RE_CAMINHO_PROD = /^crates\/[^/]+\/src\/(?:.*\/)?[^/]+\.rs$/;
const RE_ITEM = /^\s*pub\s+((?:async\s+|const\s+|unsafe\s+|extern\s+(?:"[^"]*"\s+)?)*)(fn|const|static|struct|enum|trait|type|union)\s+([A-Za-z_]\w*)/;
const RE_ORDEM = /ORDEM-DO-MANTENEDOR: (\d{4})-(\d{2})-(\d{2})/;
// Atributo de código de teste: `#[cfg(test)]`, `#[cfg(all(...))]` com `test` como item e sem parênteses aninhados.
// Limite: qualquer outra forma (any, not, aninhada, feature = "test") conta como produção, para nunca recusar uso real.
const RE_CFG_TESTE = /#\s*\[\s*cfg\s*\(\s*(?:test|all\s*\((?:[^()]*,\s*)?test(?:\s*,[^()]*)?\))\s*\)\s*\]/g;
const RE_DEF_ANTES = /\b(fn|const|static|struct|enum|trait|type|union)\s+$/;

function git(args, opcoes = {}) {
  if (!GIT) throw new Error('git não achado em /usr/bin nem em /usr/local/bin');
  return execFileSync(GIT, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...opcoes });
}

// Troca comentário e string por espaço, mantendo as quebras de linha (os números de linha não mudam).
function mascarar(src) {
  const out = src.split('');
  const n = src.length;
  const apaga = (a, b) => { for (let k = a; k < b; k++) if (out[k] !== '\n') out[k] = ' '; };
  const reRaw = /b?r(#*)"/y;
  let i = 0;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') {
      const e = src.indexOf('\n', i);
      const fim = e < 0 ? n : e;
      apaga(i, fim);
      i = fim;
      continue;
    }
    if (c === '/' && d === '*') {
      let prof = 1;
      let k = i + 2;
      while (k < n && prof > 0) {
        if (src[k] === '/' && src[k + 1] === '*') { prof++; k += 2; }
        else if (src[k] === '*' && src[k + 1] === '/') { prof--; k += 2; }
        else k++;
      }
      apaga(i, k);
      i = k;
      continue;
    }
    if ((c === 'r' || c === 'b') && (i === 0 || !/\w/.test(src[i - 1]))) {
      reRaw.lastIndex = i;
      const m = reRaw.exec(src);
      if (m) {
        const fecho = '"' + m[1];
        const e = src.indexOf(fecho, i + m[0].length);
        const fim = e < 0 ? n : e + fecho.length;
        apaga(i, fim);
        i = fim;
        continue;
      }
    }
    if (c === '"') {
      let k = i + 1;
      while (k < n && src[k] !== '"') k += src[k] === '\\' ? 2 : 1;
      apaga(i, k + 1);
      i = k + 1;
      continue;
    }
    if (c === "'") {
      const m = /^'(\\(?:u\{[0-9a-fA-F_]*\}|x[0-9a-fA-F]{2}|.)|[^\\'\n])'/.exec(src.slice(i, i + 12));
      if (m) {
        apaga(i, i + m[0].length);
        i += m[0].length;
        continue;
      }
    }
    i++;
  }
  return out.join('');
}

// Intervalos [início, fim] (índices do texto mascarado) de #[cfg(test)] com item ou bloco.
function regioesTeste(masc) {
  const regioes = [];
  for (const m of masc.matchAll(RE_CFG_TESTE)) {
    const fimAtributo = m.index + m[0].length;
    const ini = m.index;
    const dele = masc.indexOf(';', fimAtributo);
    const abre = masc.indexOf('{', fimAtributo);
    if (dele >= 0 && (abre < 0 || dele < abre)) {
      regioes.push([ini, dele]);
      continue;
    }
    if (abre < 0) continue;
    let prof = 0;
    let fim = masc.length - 1;
    for (let k = abre; k < masc.length; k++) {
      if (masc[k] === '{') prof++;
      else if (masc[k] === '}' && --prof === 0) { fim = k; break; }
    }
    regioes.push([ini, fim]);
  }
  return regioes;
}

function apagarRegioes(masc, regioes) {
  const out = masc.split('');
  for (const [a, b] of regioes) for (let k = a; k <= b; k++) if (out[k] !== '\n') out[k] = ' ';
  return out.join('');
}

const numeroLinha = (texto, idx) => texto.slice(0, idx).split('\n').length;

// Itens `pub` acrescentados no diff: [{ arquivo, linha }] com a linha no lado novo.
function adicionados(diff) {
  const achados = [];
  let arquivo = null;
  let linha = 0;
  let emHunk = false;
  for (const l of diff.split('\n')) {
    if (l.startsWith('diff --git ')) { emHunk = false; arquivo = null; continue; }
    if (!emHunk && l.startsWith('+++ ')) { arquivo = l === '+++ /dev/null' ? null : l.slice(6); continue; }
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (h) { emHunk = true; linha = Number(h[1]); continue; }
    if (!emHunk || arquivo === null) continue;
    if (l.startsWith('+')) { achados.push({ arquivo, linha }); linha++; }
    else if (!l.startsWith('-') && !l.startsWith('\\')) linha++;
  }
  return achados;
}

function ordemValida(linhaTexto) {
  const m = RE_ORDEM.exec(linhaTexto || '');
  if (!m) return false;
  const s = `${m[1]}-${m[2]}-${m[3]}`;
  return new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
}

function main(base) {
  if (base !== undefined && !RE_BASE.test(base)) throw new Error(`base inválida: ${base}`);
  const diffArgs = base
    ? ['diff', '--no-renames', '--unified=0', `${base}...HEAD`, '--', PATHSPEC]
    : ['diff', '--cached', '--no-renames', '--unified=0', '--', PATHSPEC];
  const novos = adicionados(git(diffArgs));
  if (novos.length === 0) return 0;

  // Lado de referência: o stage (pré-commit) ou o HEAD (CI, depois do merge da base).
  // ls-tree não aceita pathspec :(glob), então lista tudo e filtra aqui pelo mesmo padrão do diff.
  const listar = (base
    ? git(['ls-tree', '-r', '--name-only', '-z', 'HEAD'])
    : git(['ls-files', '--cached', '-z'])).split('\0').filter((c) => RE_CAMINHO_PROD.test(c));
  const ler = (caminho) => git(['show', base ? `HEAD:${caminho}` : `:${caminho}`]);

  const prodMasc = new Map();
  const textosProd = [];
  for (const caminho of listar) {
    const bruto = ler(caminho);
    const masc = mascarar(bruto);
    const sem = apagarRegioes(masc, regioesTeste(masc));
    textosProd.push({ caminho, sem });
    prodMasc.set(caminho, { bruto, masc, sem });
  }

  // Fim do cabeçalho de um item: o `{` ou o `;` fora de `(...)` e `[...]` (assim `[u8; 4]` não encerra o cabeçalho).
  const achaCabecalho = (texto, ini) => {
    let pr = 0;
    for (let k = ini; k < texto.length; k++) {
      const ch = texto[k];
      if (ch === '(' || ch === '[') pr++;
      else if (ch === ')' || ch === ']') pr--;
      else if (pr === 0 && (ch === '{' || ch === ';')) return k;
    }
    return texto.length;
  };

  // Fim do item que começa em `ini`: `;` (item sem corpo) ou a chave que fecha o primeiro bloco.
  const fimBloco = (texto, ini) => {
    const k = achaCabecalho(texto, ini);
    if (k >= texto.length || texto[k] === ';') return Math.min(k, texto.length - 1);
    let prof = 0;
    for (let j = k; j < texto.length; j++) {
      if (texto[j] === '{') prof++;
      else if (texto[j] === '}' && --prof === 0) return j;
    }
    return texto.length - 1;
  };

  // Nome do tipo que um bloco `impl` implementa: `impl X`, `impl<T> X<T>`, `impl Tr for X` dão X; null se não der.
  const tipoDoImpl = (cab) => {
    let s = cab.replace(/^[ \t]*(?:unsafe[ \t]+)?impl\b/, '').trim();
    if (s.startsWith('<')) {
      let prof = 0;
      let j = 0;
      for (; j < s.length; j++) {
        if (s[j] === '<') prof++;
        else if (s[j] === '>' && --prof === 0) break;
      }
      s = s.slice(j + 1).trim();
    }
    const f = /\bfor\b/.exec(s);
    if (f) s = s.slice(f.index + 3).trim();
    const h = /^(?:&\s*)?(?:mut\s+)?(?:dyn\s+)?([A-Za-z_][\w:]*)/.exec(s);
    return h ? h[1].split('::').pop() : null;
  };

  // Usos do nome em produção, sem: a definição do próprio item (recursão), o bloco `impl` cujo tipo é o nome (cabeçalho
  // e corpo) e as ocorrências em definições (`fn nome`, `struct nome`...). O nome como argumento de outro bloco
  // (`impl From<X> for E`) conta. Limite: a comparação é por nome, não por caminho; um nome igual em outro módulo conta.
  const contarUsos = (nome, caminhoDef, defIdx) => {
    const re = new RegExp(`\\b${nome}\\b`, 'g');
    let total = 0;
    for (const { caminho, sem } of textosProd) {
      const zonas = [];
      if (caminho === caminhoDef) zonas.push([defIdx, fimBloco(sem, defIdx)]);
      for (const m of sem.matchAll(/^[ \t]*(?:unsafe[ \t]+)?impl\b/gm)) {
        if (tipoDoImpl(sem.slice(m.index, achaCabecalho(sem, m.index))) === nome) zonas.push([m.index, fimBloco(sem, m.index)]);
      }
      for (const m of sem.matchAll(re)) {
        if (RE_DEF_ANTES.test(sem.slice(Math.max(0, m.index - 40), m.index))) continue;
        if (zonas.some(([a, b]) => m.index >= a && m.index <= b)) continue;
        total++;
      }
    }
    return total;
  };

  const achados = [];
  for (const { arquivo, linha } of novos) {
    const info = prodMasc.get(arquivo);
    if (!info) throw new Error(`arquivo do diff fora da referência: ${arquivo}`);
    const masc = info.masc;
    const linhasMasc = masc.split('\n');
    const teste = regioesTeste(masc).some(([a, b]) => numeroLinha(masc, a) <= linha && linha <= numeroLinha(masc, b));
    if (teste) continue;
    const m = RE_ITEM.exec(linhasMasc[linha - 1] || '');
    if (!m) continue;
    const [, , tipo, nome] = m;
    const defIdx = info.sem.split('\n').slice(0, linha - 1).reduce((s, l) => s + l.length + 1, 0);
    if (contarUsos(nome, arquivo, defIdx) > 0) continue;
    const acima = info.bruto.split('\n')[linha - 2];
    if (acima !== undefined && acima.includes('ORDEM-DO-MANTENEDOR')) {
      if (ordemValida(acima)) continue;
    }
    achados.push(`${arquivo}:${linha}: pub ${tipo} ${nome} sem uso em código de produção de crates/*/src`);
  }

  if (achados.length === 0) return 0;
  process.stdout.write(achados.join('\n') + '\n');
  process.stdout.write('Apague o item ou escreva-o junto com quem o usa. Exceção só com `ORDEM-DO-MANTENEDOR: AAAA-MM-DD` (data real) na linha acima do item.\n');
  return 1;
}

try {
  process.exitCode = main(process.argv[2]);
} catch (erro) {
  process.stderr.write(`rust-pub-sem-uso: ${erro.message}\n`);
  process.exitCode = 2;
}
