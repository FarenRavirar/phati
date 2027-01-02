// Testes do revisao-pre-commit-gate: roda o hook como processo (stdin = payload) em repositório
// git temporário e HOME temporário.
'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOOK = path.join(__dirname, 'revisao-pre-commit-gate.js');
const LIB = path.join(__dirname, '..', '..', 'scripts', 'revisao-pre-commit.js');
const { registrar, mudancaForaDoStage } = require(LIB);
const executorGate = require('./executor-padrao-gate.js');
// Nomes das skills do skills-lock de teste (fixture; o código lê a lista do lock).
const TODAS = ['differential-review', 'insecure-defaults', 'sharp-edges', 'karpathy-guidelines'];

let raiz;
let home;

function git(args) {
  const r = spawnSync('git', args, { cwd: raiz, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')} falhou: ${r.stderr}`);
}

function escrever(nome, conteudo) {
  fs.writeFileSync(path.join(raiz, nome), conteudo);
}

function registrarMarcador() {
  const r = registrar(raiz, { skills: TODAS, bloqueantes: 0, executor: 'deepseek', modelo: 'deepseek/deepseek-flash' });
  assert.equal(r.ok, true, `registrar falhou: ${r.motivo}`);
}

// Roda o hook com o comando dado; devolve { rc, negado, motivo } (negado = permissionDecision deny).
function rodar(comando, cwd = raiz, envExtra = {}) {
  const payload = JSON.stringify({ tool_name: 'Bash', tool_input: { command: comando }, cwd, session_id: 'sess-test' });
  const base = { ...process.env, HOME: home };
  delete base.PHATI_EXECUTOR_ATIVO;
  const r = spawnSync('node', [HOOK], { input: payload, encoding: 'utf8', env: { ...base, ...envExtra } });
  const saida = (r.stdout || '').trim();
  if (!saida) return { rc: r.status, negado: false, motivo: '' };
  const json = JSON.parse(saida);
  const d = json.hookSpecificOutput;
  return { rc: r.status, negado: d.permissionDecision === 'deny', motivo: d.permissionDecisionReason || '' };
}

beforeEach(() => {
  raiz = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rpg-repo-')));
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rpg-home-')));
  git(['init', '-q']);
  fs.mkdirSync(path.join(home, '.claude', 'state', 'executor-padrao'), { recursive: true });
  fs.writeFileSync(executorGate.caminhoEstado(home, 'sess-test'), JSON.stringify({ padrao: 'deepseek' }));
  const lock = { version: 2, skills: {} };
  for (const s of TODAS) {
    fs.mkdirSync(path.join(raiz, '.agents', 'skills', s), { recursive: true });
    fs.writeFileSync(path.join(raiz, '.agents', 'skills', s, 'SKILL.md'), `---\nname: ${s}\n---\n`);
    lock.skills[s] = { source: 'fixture/teste', commit: 'a'.repeat(40) };
  }
  fs.writeFileSync(path.join(raiz, 'skills-lock.json'), JSON.stringify(lock));
  // Linha de base commitada, como no repositório real: skills e lock rastreados (sem isso, são arquivos fora do stage).
  git(['add', '-A']);
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'base']);
});

afterEach(() => {
  fs.rmSync(raiz, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

test('infeliz: git commit sem marcador nega com a mensagem que manda acionar o revisor', () => {
  escrever('a.txt', 'um\n');
  git(['add', 'a.txt']);
  const r = rodar('git commit -F -');
  assert.equal(r.negado, true);
  assert.match(r.motivo, /\[revisao-pre-commit-gate\]/);
  assert.match(r.motivo, /revisor-pre-commit/);
});

test('feliz: git commit com marcador válido para o stage atual libera (sem saída, rc 0)', () => {
  escrever('a.txt', 'um\n');
  git(['add', 'a.txt']);
  registrarMarcador();
  const r = rodar('git commit -F -');
  assert.deepEqual(r, { rc: 0, negado: false, motivo: '' });
});

test('infeliz: marcador de outro executor que a escolha atual nega', () => {
  escrever('a.txt', 'um\n'); git(['add', 'a.txt']); registrarMarcador();
  fs.writeFileSync(executorGate.caminhoEstado(home, 'sess-test'), JSON.stringify({ padrao: 'luna' }));
  const r = rodar('git commit -F -');
  assert.equal(r.negado, true); assert.match(r.motivo, /diferente da escolha atual/);
});

test('infeliz: escolha ausente ou corrompida nega pedindo escolha do executor', () => {
  escrever('a.txt', 'um\n'); git(['add', 'a.txt']); registrarMarcador();
  fs.writeFileSync(executorGate.caminhoEstado(home, 'sess-test'), '{bad');
  const r = rodar('git commit -F -');
  assert.equal(r.negado, true); assert.match(r.motivo, /escolha o executor/);
});

test('feliz: executor ativo com marcador passa sem escolha do executor', () => {
  escrever('a.txt', 'um\n'); git(['add', 'a.txt']); registrarMarcador();
  fs.rmSync(executorGate.caminhoEstado(home, 'sess-test'));
  const r = rodar('git commit -F -', raiz, { PHATI_EXECUTOR_ATIVO: '1' });
  assert.deepEqual(r, { rc: 0, negado: false, motivo: '' });
});

test('infeliz: executor ativo sem marcador nega', () => {
  escrever('a.txt', 'um\n'); git(['add', 'a.txt']);
  const r = rodar('git commit -F -', raiz, { PHATI_EXECUTOR_ATIVO: '1' });
  assert.equal(r.negado, true);
  assert.match(r.motivo, /revisor-pre-commit/);
});

test('infeliz: sem a marca de executor ativo e sem escolha nega', () => {
  escrever('a.txt', 'um\n'); git(['add', 'a.txt']); registrarMarcador();
  fs.rmSync(executorGate.caminhoEstado(home, 'sess-test'));
  const r = rodar('git commit -F -');
  assert.equal(r.negado, true); assert.match(r.motivo, /escolha o executor/);
});

test('infeliz: diff mudou depois da revisão nega', () => {
  escrever('a.txt', 'um\n');
  git(['add', 'a.txt']);
  registrarMarcador();
  escrever('a.txt', 'dois\n');
  git(['add', 'a.txt']);
  const r = rodar('git commit -F -');
  assert.equal(r.negado, true);
  assert.match(r.motivo, /sem marcador de revisão para este diff/);
});

test('infeliz: git commit -a com mudança fora do stage nega', () => {
  escrever('a.txt', 'um\n');
  git(['add', 'a.txt']);
  registrarMarcador();
  escrever('a.txt', 'um-e-meio\n');
  const r = rodar('git commit -a -F -');
  assert.equal(r.negado, true);
  assert.match(r.motivo, /mudança fora do stage/);
});

test('infeliz: commit com stage vazio nega (nada revisado)', () => {
  const r = rodar('git commit -m x');
  assert.equal(r.negado, true);
  assert.match(r.motivo, /nada em stage/);
});

test('feliz: commit com stage só de config de agente passa sem marcador (fora da revisão)', () => {
  fs.mkdirSync(path.join(raiz, '.githooks'), { recursive: true });
  escrever('.githooks/pre-commit', '#!/bin/sh\n');
  git(['add', '.githooks/pre-commit']);
  assert.deepEqual(rodar('git commit -F -'), { rc: 0, negado: false, motivo: '' });
});

test('infeliz: commit com config de agente e código no stage, sem marcador, nega', () => {
  escrever('a.txt', 'um\n');
  fs.mkdirSync(path.join(raiz, '.claude', 'hooks'), { recursive: true });
  escrever('.claude/hooks/x.js', 'um\n');
  git(['add', 'a.txt', '.claude/hooks/x.js']);
  const r = rodar('git commit -F -');
  assert.equal(r.negado, true);
  assert.match(r.motivo, /sem marcador/);
});

test('feliz: comando que não é commit passa sem decisão', () => {
  escrever('a.txt', 'um\n');
  git(['add', 'a.txt']);
  assert.deepEqual(rodar('git status --short'), { rc: 0, negado: false, motivo: '' });
  assert.deepEqual(rodar('ls -la'), { rc: 0, negado: false, motivo: '' });
});

test('feliz: --amend fica com os gates que já o negam (este hook não decide)', () => {
  escrever('a.txt', 'um\n');
  git(['add', 'a.txt']);
  const r = rodar('git commit --amend -F -');
  assert.equal(r.negado, false);
});

test('infeliz: payload ilegível não derruba nem nega (fail-open só para JSON inválido)', () => {
  const r = spawnSync('node', [HOOK], { input: '{quebrado', encoding: 'utf8', env: { ...process.env, HOME: home } });
  assert.equal(r.status, 0);
  assert.equal((r.stdout || '').trim(), '');
});

test('infeliz: commit fora de repositório não é decidido aqui', () => {
  const fora = fs.mkdtempSync(path.join(os.tmpdir(), 'rpg-fora-'));
  try {
    const r = rodar('git commit -m x', fora);
    assert.equal(r.negado, false);
  } finally {
    fs.rmSync(fora, { recursive: true, force: true });
  }
});

test('feliz: repositório sem skills-lock.json (ex.: phati-specs) não é negado pelo gate', () => {
  const semLock = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rpg-sem-lock-')));
  try {
    spawnSync('git', ['init', '-q'], { cwd: semLock });
    fs.writeFileSync(path.join(semLock, 'a.txt'), 'um\n');
    spawnSync('git', ['add', 'a.txt'], { cwd: semLock });
    const r = rodar('git commit -m x', semLock);
    assert.equal(r.negado, false, r.motivo);
  } finally {
    fs.rmSync(semLock, { recursive: true, force: true });
  }
});

// Exclusão explícita do mantenedor (<git-dir>/phati-excluir-do-commit): só a checagem de fora do stage.
function excluir(conteudo) {
  fs.writeFileSync(path.join(raiz, '.git', 'phati-excluir-do-commit'), conteudo);
}

test('negativo: sem lista de exclusão, arquivo não rastreado fora do stage barra', () => {
  escrever('solto.txt', 'x\n');
  assert.equal(mudancaForaDoStage(raiz).existe, true);
});

test('feliz: arquivo não rastreado listado na exclusão não barra, com comentário e linha vazia', () => {
  escrever('solto.txt', 'x\n');
  excluir('# comentário\n\nsolto.txt\n');
  assert.equal(mudancaForaDoStage(raiz).existe, false);
});

test('feliz: arquivo rastreado modificado e listado também não barra', () => {
  escrever('a.txt', 'um\n');
  git(['add', 'a.txt']);
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'a']);
  escrever('a.txt', 'dois\n');
  excluir('a.txt\n');
  assert.equal(mudancaForaDoStage(raiz).existe, false);
});

test('hostil: caminho com .., absoluto, glob, diretório ou inexistente não exclui e barra', () => {
  escrever('solto.txt', 'x\n');
  fs.mkdirSync(path.join(raiz, 'pasta'));
  fs.writeFileSync(path.join(raiz, 'pasta', 'dentro.txt'), 'y\n');
  for (const linha of ['../solto.txt', '/etc/passwd', `${raiz}/solto.txt`, '*.txt', 'solto.*', 'pasta', 'pasta/', 'nao-existe.txt', './solto.txt', 'pasta//dentro.txt']) {
    excluir(`${linha}\n`);
    assert.equal(mudancaForaDoStage(raiz).existe, true, `linha ${linha} não deveria excluir`);
  }
});

test('hostil: caminho listado mas no stage continua contando', () => {
  escrever('solto.txt', 'x\n');
  git(['add', 'solto.txt']);
  excluir('solto.txt\n');
  escrever('solto.txt', 'x mudado\n');
  assert.equal(mudancaForaDoStage(raiz).existe, true);
});

test('mutação alvo: a exclusão de arquivo listado é o que libera (sem ela o mesmo caso barra)', () => {
  escrever('solto.txt', 'x\n');
  excluir('solto.txt\n');
  assert.equal(mudancaForaDoStage(raiz).existe, false);
  fs.rmSync(path.join(raiz, '.git', 'phati-excluir-do-commit'));
  assert.equal(mudancaForaDoStage(raiz).existe, true);
});
