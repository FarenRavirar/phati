#!/usr/bin/env node
'use strict';
// Suite do branch-mergeada (regra de PR mergeada, causa medida em 2026-12-14). Lógica pura com
// PRs injetadas: o gh real não roda aqui. O caminho do branch-gate com gh falso está em
// .claude/hooks/branch-gate.test.js.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { decidirMergeada, mergeadaPorPr, lerPrsMergeadas } = require('./branch-mergeada.js');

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
  assert.equal(mergeadaPorPr({ nome: 'chore/x', cwd: '/', lerPrs }), null);
});

test('gh lento expira no prazo injetado e falha aberta', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'branch-mergeada-timeout-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\nsleep 2\nprintf \'[]\\n\'\n', { mode: 0o755 });
  const anterior = process.env.PATH;
  process.env.PATH = `${bin}:${anterior}`;
  try {
    const inicio = Date.now();
    const lidas = lerPrsMergeadas('fix/lenta', dir, { timeout: 20 });
    assert.ok(Date.now() - inicio < 1000);
    assert.match(lidas.erro, /gh pr list falhou/);
  } finally {
    process.env.PATH = anterior;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('leitura do gh com PR válida devolve o veredito da entrada completa', () => {
  const dir = criarRepositorio();
  const oid = git(dir, 'rev-parse', 'HEAD');
  const lerPrs = () => ({ prs: [{ headRefOid: oid }] });
  const v = mergeadaPorPr({ nome: 'chore/x', cwd: dir, lerPrs });
  assert.ok(v);
});

test('falha do git rev-list é falha aberta (rc 0, sem negar)', () => {
  const dir = criarRepositorio();
  const oid = git(dir, 'rev-parse', 'HEAD');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'branch-mergeada-git-'));
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh
if [ "$1" = rev-list ]; then echo ${oid}; exit 1; fi
exec /usr/bin/git "$@"
`, { mode: 0o755 });
  const anterior = process.env.PATH;
  process.env.PATH = `${bin}:${anterior}`;
  try {
    const v = mergeadaPorPr({ nome: 'chore/x', cwd: dir, lerPrs: () => ({ prs: [{ headRefOid: oid }] }) });
    assert.equal(v, null);
  } finally {
    process.env.PATH = anterior;
    fs.rmSync(bin, { recursive: true, force: true });
  }
});

test('leitura que devolve lista vazia passa', () => {
  assert.equal(mergeadaPorPr({ nome: 'chore/x', cwd: '/', lerPrs: () => ({ prs: [] }) }), null);
});

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

function criarRepositorio() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'branch-mergeada-unit-'));
  git(dir, 'init', '-q', '-b', 'fix/teste');
  git(dir, 'config', 'user.name', 'Teste');
  git(dir, 'config', 'user.email', 'teste@example.invalid');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'base');
  return dir;
}

function executarCli(cwd, env = {}) {
  return spawnSync(process.execPath, [path.join(__dirname, 'branch-mergeada.js')], {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
}

function criarCenario() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'branch-mergeada-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  git(dir, 'init', '-q', '-b', 'dev');
  git(dir, 'config', 'user.name', 'Teste');
  git(dir, 'config', 'user.email', 'teste@example.invalid');
  fs.writeFileSync(path.join(dir, 'base'), 'base\n');
  git(dir, 'add', 'base');
  git(dir, 'commit', '-qm', 'base');
  git(dir, 'switch', '-q', '-c', 'fix/reuso');
  fs.writeFileSync(path.join(dir, 'branch'), 'mudanca\n');
  git(dir, 'add', 'branch');
  git(dir, 'commit', '-qm', 'mudanca');
  const branchOid = git(dir, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\nprintf '[{"headRefOid":"${branchOid}"}]\\n'\n`);
  fs.chmodSync(path.join(bin, 'gh'), 0o755);
  return { dir, branchOid, ambiente: { PATH: `${bin}:${process.env.PATH}` } };
}

function verificarContinuacao(dir, ambiente, branchOid) {
  const r = executarCli(dir, ambiente);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, new RegExp(`headRefOid ${branchOid.slice(0, 7)}`));
}

test('branch recriada de dev passa sem commit e com commit novo', () => {
  const { dir, ambiente } = criarCenario();
  git(dir, 'switch', '-q', 'dev');
  git(dir, 'merge', '--no-ff', '-qm', 'merge real', 'fix/reuso');
  git(dir, 'branch', '-Dq', 'fix/reuso');
  git(dir, 'switch', '-q', '-c', 'fix/reuso');
  assert.equal(executarCli(dir, ambiente).status, 0);
  fs.writeFileSync(path.join(dir, 'novo'), 'novo\n');
  git(dir, 'add', 'novo');
  git(dir, 'commit', '-qm', 'novo');
  assert.equal(executarCli(dir, ambiente).status, 0);
});

test('continuação da branch antiga, inclusive depois de git merge dev, sai 1', () => {
  const { dir, ambiente, branchOid } = criarCenario();
  git(dir, 'switch', '-q', 'dev');
  fs.writeFileSync(path.join(dir, 'dev'), 'dev\n');
  git(dir, 'add', 'dev');
  git(dir, 'commit', '-qm', 'dev');
  git(dir, 'switch', '-q', 'fix/reuso');
  fs.writeFileSync(path.join(dir, 'continuacao'), 'continuacao\n');
  git(dir, 'add', 'continuacao');
  git(dir, 'commit', '-qm', 'continuacao');
  verificarContinuacao(dir, ambiente, branchOid);
  git(dir, 'merge', '--no-ff', '-qm', 'merge dev', 'dev');
  verificarContinuacao(dir, ambiente, branchOid);
});

test('squash merge com continuação sai 1', () => {
  const { dir, ambiente, branchOid } = criarCenario();
  git(dir, 'switch', '-q', 'dev');
  git(dir, 'merge', '--squash', 'fix/reuso');
  git(dir, 'commit', '-qm', 'squash');
  git(dir, 'switch', '-q', 'fix/reuso');
  fs.writeFileSync(path.join(dir, 'continuacao'), 'continuacao\n');
  git(dir, 'add', 'continuacao');
  git(dir, 'commit', '-qm', 'continuacao');
  verificarContinuacao(dir, ambiente, branchOid);
});

test('CLI passa em HEAD destacado e sem PR mergeada com gh falso', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'branch-mergeada-cli-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\nprintf \'[]\\n\'\n');
  fs.chmodSync(path.join(bin, 'gh'), 0o755);
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.name', 'Teste');
  git(dir, 'config', 'user.email', 'teste@example.invalid');
  fs.writeFileSync(path.join(dir, 'arquivo'), 'base\n');
  git(dir, 'add', 'arquivo');
  git(dir, 'commit', '-qm', 'base');
  git(dir, 'checkout', '-q', '--detach');
  const detached = executarCli(dir, { PATH: `${bin}:${process.env.PATH}` });
  assert.equal(detached.status, 0, detached.stderr);
  git(dir, 'switch', '-q', '-c', 'fix/sem-pr');
  const semPr = executarCli(dir, { PATH: `${bin}:${process.env.PATH}` });
  assert.equal(semPr.status, 0, semPr.stderr);
});
