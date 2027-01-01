#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { gitCommonDir, chaveProjeto, dentroDoProjeto } = require('./escopo-projeto.js');

test('gitCommonDir e dentroDoProjeto reconhecem checkout e worktree e recusam outro repositório', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'escopo-projeto-'));
  const repo = path.join(base, 'repo');
  fs.mkdirSync(repo);
  const git = (dir, args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  const worktree = path.join(base, 'worktree');
  try {
    assert.equal(git(repo, ['init', '-q']).status, 0);
    git(repo, ['config', 'user.email', 'teste@example.com']);
    git(repo, ['config', 'user.name', 'Teste']);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
    git(repo, ['add', 'a.txt']);
    assert.equal(git(repo, ['commit', '-q', '-m', 'base']).status, 0);
    const add = git(repo, ['worktree', 'add', '-q', '--detach', worktree, 'HEAD']);
    assert.equal(add.status, 0, add.stderr);
    const outro = path.join(base, 'outro');
    fs.mkdirSync(outro);
    assert.equal(git(outro, ['init', '-q']).status, 0);

    assert.equal(dentroDoProjeto(repo, repo), true);
    const sub = path.join(worktree, 'sub');
    assert.equal(dentroDoProjeto(sub, repo), false);
    fs.mkdirSync(sub);
    assert.equal(dentroDoProjeto(sub, repo), true);
    const aninhado = path.join(repo, 'aninhado');
    fs.mkdirSync(aninhado);
    assert.equal(git(aninhado, ['init', '-q']).status, 0);
    fs.mkdirSync(path.join(aninhado, 'filho'));
    assert.equal(dentroDoProjeto(aninhado, repo), false);
    assert.equal(dentroDoProjeto(path.join(aninhado, 'filho'), repo), false);
    const submodulo = path.join(repo, 'submodulo');
    const gitdirModulo = path.join(base, 'modulos', 'sub');
    fs.mkdirSync(submodulo);
    fs.mkdirSync(gitdirModulo, { recursive: true });
    fs.writeFileSync(path.join(submodulo, '.git'), `gitdir: ${path.relative(submodulo, gitdirModulo)}\n`);
    assert.equal(dentroDoProjeto(submodulo, repo), false);
    assert.equal(dentroDoProjeto(outro, repo), false);
    assert.equal(dentroDoProjeto('relativo', repo), false);
    assert.equal(dentroDoProjeto(path.join(base, 'nao-existe'), repo), false);
    assert.equal(gitCommonDir(worktree), gitCommonDir(repo));
    assert.notEqual(gitCommonDir(outro), gitCommonDir(repo));
    assert.equal(chaveProjeto(worktree), chaveProjeto(repo));
  } finally {
    git(repo, ['worktree', 'remove', '--force', worktree]);
    fs.rmSync(base, { recursive: true, force: true });
  }
});
