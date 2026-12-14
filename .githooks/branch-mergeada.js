#!/usr/bin/env node
'use strict';
// Branch com PR já mergeada não recebe commit (AGENTS.md §Git: branch nova para cada trabalho).
//
// Causa medida em 2026-12-14: PR #178 foi mergeada com headRefOid c74a44b; depois a branch
// `chore/skills-delta-pr` ganhou o commit 8ad6308, que não está em origin/dev. O branch-gate só
// conferia `HEAD` ancestral de `origin/dev`, e 8ad6308 não é, então o commit passou.
//
// Regra: a branch tem PR MERGED com o mesmo nome (`gh pr list --state merged --head <nome>`) e o
// headRefOid dessa PR está em `git rev-list --first-parent HEAD`. Aí nega. Sem PR mergeada, ou
// com headRefOid fora desse histórico (branch recriada com o mesmo nome), passa.
//
// Falha de rede ou de `gh` (sem autenticação, sem rede, JSON ilegível): falha aberta, sem negar.
// A regra de `origin/dev` do branch-gate continua valendo sem rede. Isto é decisão registrada: a
// barreira de PR não pode travar commit quando o GitHub está fora.
//
// Usado pelo branch-gate (PreToolUse) e pelo .githooks/pre-commit (CLI, sem argumento: branch atual).

const { spawnSync } = require('node:child_process');

const OID = /^[0-9a-f]{40}$/;

// Lista as PRs mergeadas com o nome da branch. Erro (sem gh, sem rede, saída ilegível): `erro`.
function lerPrsMergeadas(nome, cwd, { timeout = 5000 } = {}) {
  const r = spawnSync('gh', ['pr', 'list', '--state', 'merged', '--head', nome,
    '--json', 'headRefOid,mergedAt', '--limit', '20'], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout,
  });
  if (r.error || r.status !== 0) return { erro: `gh pr list falhou (rc ${r.status})` };
  try {
    const lista = JSON.parse(r.stdout || '[]');
    if (!Array.isArray(lista)) return { erro: 'gh devolveu JSON que não é lista' };
    return { prs: lista.filter((pr) => pr && typeof pr.headRefOid === 'string' && OID.test(pr.headRefOid)) };
  } catch {
    return { erro: 'gh devolveu JSON ilegível' };
  }
}

// Veredito puro sobre as PRs já lidas. `ancestral(oid)` diz se `oid` está no primeiro-pai.
function decidirMergeada({ nome, prs, ancestral }) {
  for (const pr of prs) {
    if (ancestral(pr.headRefOid)) {
      return { motivo: `Branch ${nome} já teve PR mergeada com headRefOid ${pr.headRefOid.slice(0, 7)}, e o HEAD parte dele. Reuso de branch mergeada é proibido (AGENTS.md §Git): crie branch nova com git switch -c <tipo>/<escopo> --no-track origin/dev, levando as mudanças não commitadas.` };
    }
  }
  return null;
}

function primeiroPai(cwd) {
  const historico = spawnSync('git', ['rev-list', '--first-parent', 'HEAD'], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024,
  });
  if (historico.error || historico.status !== 0) return null;
  return new Set((historico.stdout || '').split('\n').filter(Boolean));
}

// Entrada completa: lê as PRs (injetável para teste), confere e devolve veredito ou null.
// Falha de leitura devolve null (falha aberta, documentada no cabeçalho).
function mergeadaPorPr({ nome, cwd, lerPrs = lerPrsMergeadas }) {
  const lidas = lerPrs(nome, cwd);
  if (lidas.erro || !lidas.prs.length) return null;
  const historico = primeiroPai(cwd);
  if (!historico) return null;
  return decidirMergeada({ nome, prs: lidas.prs, ancestral: (oid) => historico.has(oid) });
}

module.exports = { decidirMergeada, mergeadaPorPr, lerPrsMergeadas };

if (require.main === module) {
  const cwd = process.cwd();
  const ramo = spawnSync('git', ['symbolic-ref', '--short', '-q', 'HEAD'], { cwd, encoding: 'utf8' });
  const nome = (ramo.stdout || '').trim();
  if (ramo.status !== 0 || !nome) process.exit(0); // HEAD destacado: fora da regra
  const veredito = mergeadaPorPr({ nome, cwd });
  if (veredito) {
    process.stderr.write(`[branch-mergeada] ${veredito.motivo}\n`);
    process.exit(1);
  }
  process.exit(0);
}

