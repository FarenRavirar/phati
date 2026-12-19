// Testes da revisão por delta (scripts/revisao-delta.js). Repositório git temporário: nada grava no estado real.
'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { planejarRevisao, consolidarRevisao, lerRegistro, gravarRegistro, lerRelatorio, treeAtual, caminhoRegistro } = require('./revisao-delta.js');

let raiz;

function git(args) {
  const r = spawnSync('git', args, { cwd: raiz, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')} falhou: ${r.stderr}`);
  return r.stdout;
}

function escrever(nome, conteudo) {
  fs.writeFileSync(path.join(raiz, nome), conteudo);
}

function commit(msg) {
  git(['add', '-A']);
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', msg]);
}

// Revisão aprovada ou bloqueada do stage atual: grava o registro como o hook faz.
function revisar(texto, bloqueantes) {
  const plano = planejarRevisao(raiz);
  const r = consolidarRevisao(raiz, plano, texto, bloqueantes);
  assert.equal(r.erro, undefined, r.erro);
  assert.equal(gravarRegistro(raiz, r.registro), true);
  return r.registro;
}

const APROVADO = 'Achados: zero.\nbloqueantes: 0';

beforeEach(() => {
  raiz = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rd-repo-')));
  git(['init', '-q']);
  fs.writeFileSync(path.join(raiz, 'skills-lock.json'), JSON.stringify({ version: 2, skills: { 'karpathy-guidelines': { source: 'x', commit: 'a'.repeat(40) } } }));
  escrever('a.txt', 'um\n');
  escrever('b.txt', 'dois\n');
  commit('base');
});

afterEach(() => {
  fs.rmSync(raiz, { recursive: true, force: true });
});

test('feliz: sem registro a primeira revisão é completa; depois de registrar, mudar um arquivo dá delta só com ele', () => {
  git(['add', '-A']);
  assert.equal(planejarRevisao(raiz).modo, 'completa');
  assert.match(planejarRevisao(raiz).motivo, /sem registro válido/);
  revisar(APROVADO, 0);
  escrever('a.txt', 'um mudado\n');
  git(['add', '-A']);
  const p = planejarRevisao(raiz);
  assert.equal(p.modo, 'delta');
  assert.deepEqual(p.arquivos, ['a.txt']);
  assert.deepEqual(p.achadosAbertos, []);
  assert.equal(p.base, lerRegistro(raiz).tree);
});

test('feliz: o registro grava a árvore do stage, o HEAD e o hash do lock', () => {
  git(['add', '-A']);
  const reg = revisar(APROVADO, 0);
  assert.equal(reg.tree, treeAtual(raiz).tree);
  assert.equal(reg.head, git(['rev-parse', 'HEAD']).trim());
  assert.equal(typeof reg.lockHash, 'string');
  assert.equal(reg.revisaoCompleta, false);
});

test('infeliz: HEAD diferente do registrado cai em completa', () => {
  git(['add', '-A']);
  revisar(APROVADO, 0);
  escrever('c.txt', 'novo\n');
  commit('outro commit');
  escrever('a.txt', 'mudou\n');
  git(['add', '-A']);
  const p = planejarRevisao(raiz);
  assert.equal(p.modo, 'completa');
  assert.match(p.motivo, /HEAD mudou/);
});

test('infeliz: registro ausente cai em completa', () => {
  git(['add', '-A']);
  assert.equal(lerRegistro(raiz), null);
  assert.equal(planejarRevisao(raiz).modo, 'completa');
});

test('infeliz: registro corrompido (JSON quebrado) cai em completa', () => {
  git(['add', '-A']);
  revisar(APROVADO, 0);
  fs.writeFileSync(caminhoRegistro(raiz), '{quebrado');
  assert.equal(lerRegistro(raiz), null);
  assert.equal(planejarRevisao(raiz).modo, 'completa');
});

test('infeliz: registro de forma errada (árvore inválida) cai em completa e não vira base', () => {
  git(['add', '-A']);
  revisar(APROVADO, 0);
  const reg = lerRegistro(raiz);
  fs.writeFileSync(caminhoRegistro(raiz), JSON.stringify({ ...reg, tree: '../../etc' }));
  assert.equal(lerRegistro(raiz), null);
  assert.equal(planejarRevisao(raiz).modo, 'completa');
});

test('infeliz: árvore registrada que não existe mais no repositório cai em completa', () => {
  git(['add', '-A']);
  revisar(APROVADO, 0);
  const reg = lerRegistro(raiz);
  fs.writeFileSync(caminhoRegistro(raiz), JSON.stringify({ ...reg, tree: 'f'.repeat(40) }));
  const p = planejarRevisao(raiz);
  assert.equal(p.modo, 'completa');
  assert.match(p.motivo, /ausente/);
});

test('infeliz: lock mudou desde a revisão cai em completa', () => {
  git(['add', '-A']);
  revisar(APROVADO, 0);
  fs.writeFileSync(path.join(raiz, 'skills-lock.json'), '{"skills":{}}');
  git(['add', '-A']);
  const p = planejarRevisao(raiz);
  assert.equal(p.modo, 'completa');
  assert.match(p.motivo, /skills-lock/);
});

test('infeliz: achado aberto em arquivo sem mudança força completa', () => {
  escrever('a.txt', 'errado\n');
  git(['add', '-A']);
  revisar('achado: a.txt:1 | insecure-defaults | segredo | bloqueante: sim\nbloqueantes: 1', 1);
  escrever('b.txt', 'outro\n');
  git(['add', '-A']);
  const p = planejarRevisao(raiz);
  assert.equal(p.modo, 'completa');
  assert.match(p.motivo, /a\.txt/);
});

test('feliz: achado aberto em arquivo que mudou fica no delta para o revisor conferir', () => {
  escrever('a.txt', 'errado\n');
  git(['add', '-A']);
  revisar('achado: a.txt:1 | insecure-defaults | segredo | bloqueante: sim\nbloqueantes: 1', 1);
  escrever('a.txt', 'corrigido\n');
  git(['add', '-A']);
  const p = planejarRevisao(raiz);
  assert.equal(p.modo, 'delta');
  assert.deepEqual(p.achadosAbertos.map((a) => a.arquivo), ['a.txt']);
});

test('infeliz: achado aberto de arquivo no delta que o relatório não declara nem corrige continua aberto', () => {
  escrever('a.txt', 'errado\n');
  git(['add', '-A']);
  revisar('achado: a.txt:1 | insecure-defaults | segredo | bloqueante: sim\nbloqueantes: 1', 1);
  escrever('a.txt', 'corrigido\n');
  git(['add', '-A']);
  const r = consolidarRevisao(raiz, planejarRevisao(raiz), APROVADO, 0);
  assert.deepEqual(r.registro.achadosAbertos.map((a) => a.arquivo), ['a.txt']);
});

test('feliz: achado aberto declarado corrigido sai da lista na revisão seguinte', () => {
  escrever('a.txt', 'errado\n');
  git(['add', '-A']);
  revisar('achado: a.txt:1 | insecure-defaults | segredo | bloqueante: sim\nbloqueantes: 1', 1);
  escrever('a.txt', 'corrigido\n');
  git(['add', '-A']);
  const r = consolidarRevisao(raiz, planejarRevisao(raiz), 'corrigido: a.txt\nbloqueantes: 0', 0);
  assert.deepEqual(r.registro.achadosAbertos, []);
});

test('infeliz: bloqueante sem linha achado: marca revisão completa na próxima (contagem não bate)', () => {
  git(['add', '-A']);
  const reg = revisar('bloqueantes: 2\nachado: a.txt | sharp-edges | x | bloqueante: sim', 2);
  assert.equal(reg.revisaoCompleta, true);
  escrever('a.txt', 'x\n');
  git(['add', '-A']);
  assert.equal(planejarRevisao(raiz).modo, 'completa');
});

test('infeliz: relatório sem a linha bloqueantes grava revisão completa', () => {
  git(['add', '-A']);
  assert.equal(revisar('texto sem contagem', null).revisaoCompleta, true);
});

test('lerRelatorio: lê achado bloqueante e corrigido com e sem linha; ignora bloqueante não', () => {
  const r = lerRelatorio([
    'achado: src/a.js:12 | sharp-edges | erro de uso | bloqueante: sim',
    'achado: src/b.js | karpathy-guidelines | extra | bloqueante: não',
    'corrigido: src/c.js:3',
  ].join('\n'));
  assert.deepEqual(r.abertos, [{ arquivo: 'src/a.js', skill: 'sharp-edges', motivo: 'erro de uso' }]);
  assert.deepEqual([...r.corrigidos], ['src/c.js']);
});

test('infeliz: relatório sem nenhum achado tem listas vazias (zero não vira achado)', () => {
  const r = lerRelatorio(APROVADO);
  assert.deepEqual(r.abertos, []);
  assert.equal(r.corrigidos.size, 0);
});

test('infeliz: gravação em git-dir inexistente devolve false, não derruba', () => {
  const fora = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-fora-'));
  try {
    assert.equal(gravarRegistro(fora, { tree: 'a'.repeat(40) }), false);
  } finally {
    fs.rmSync(fora, { recursive: true, force: true });
  }
});

// Config de agente fica fora do delta (mesma exclusão do marcador, CAMINHOS_CONFIG_AGENTE).
test('feliz: mudança só em config de agente não entra no delta (arquivos vazio)', () => {
  fs.mkdirSync(path.join(raiz, '.claude'), { recursive: true });
  escrever('.claude/x.js', 'um\n');
  git(['add', '-A']);
  revisar(APROVADO, 0);
  escrever('.claude/x.js', 'dois\n');
  git(['add', '-A']);
  const p = planejarRevisao(raiz);
  assert.equal(p.modo, 'delta', JSON.stringify(p));
  assert.deepEqual(p.arquivos, []);
});

test('feliz: mudança de código junto com config no delta lista só o código', () => {
  fs.mkdirSync(path.join(raiz, '.claude'), { recursive: true });
  escrever('.claude/x.js', 'um\n');
  git(['add', '-A']);
  revisar(APROVADO, 0);
  escrever('.claude/x.js', 'dois\n');
  escrever('a.txt', 'um mudado\n');
  git(['add', '-A']);
  const p = planejarRevisao(raiz);
  assert.equal(p.modo, 'delta', JSON.stringify(p));
  assert.deepEqual(p.arquivos, ['a.txt']);
});
