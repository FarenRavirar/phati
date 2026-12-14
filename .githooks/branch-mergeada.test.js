#!/usr/bin/env node
'use strict';
// Suite do branch-mergeada (regra de PR mergeada, causa medida em 2026-12-14). Lógica pura com
// PRs injetadas: o gh real não roda aqui. O caminho do branch-gate com gh falso está em
// .claude/hooks/branch-gate.test.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { decidirMergeada, mergeadaPorPr } = require('./branch-mergeada.js');

const OID = 'a'.repeat(40);
const OUTRO = 'b'.repeat(40);

test('PR mergeada com headRefOid ancestral do HEAD dá veredito', () => {
  const v = decidirMergeada({ nome: 'chore/x', prs: [{ headRefOid: OID }], ancestral: (oid) => oid === OID });
  assert.ok(v);
  assert.match(v.motivo, /já teve PR mergeada/);
});

test('PR mergeada com headRefOid fora do HEAD não dá veredito (branch nova com nome reusado)', () => {
  assert.equal(decidirMergeada({ nome: 'chore/x', prs: [{ headRefOid: OUTRO }], ancestral: () => false }), null);
});

test('sem PR mergeada não dá veredito', () => {
  assert.equal(decidirMergeada({ nome: 'chore/x', prs: [], ancestral: () => true }), null);
});

test('leitura do gh com erro é falha aberta (null, sem negar)', () => {
  const lerPrs = () => ({ erro: 'gh pr list falhou (rc 1)' });
  assert.equal(mergeadaPorPr({ nome: 'chore/x', cwd: '/', ancestral: () => true, lerPrs }), null);
});

test('leitura do gh com PR válida devolve o veredito da entrada completa', () => {
  const lerPrs = () => ({ prs: [{ headRefOid: OID }] });
  const v = mergeadaPorPr({ nome: 'chore/x', cwd: '/', ancestral: (oid) => oid === OID, lerPrs });
  assert.ok(v);
});

test('leitura que devolve lista vazia passa', () => {
  assert.equal(mergeadaPorPr({ nome: 'chore/x', cwd: '/', ancestral: () => true, lerPrs: () => ({ prs: [] }) }), null);
});
