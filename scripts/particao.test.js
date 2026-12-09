// Testes da prova de partição (scripts/particao.js). Roda com: npm run testes:node -- --filter=@phati/scripts
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { compararParticao } = require('./particao');

const SCRIPT = path.join(__dirname, 'particao.js');
const COLETA = ['a::1', 'a::2', 'b::1', 'c::1', 'c::2'];

test('união exata dos shards é ok', () => {
  const r = compararParticao(COLETA, [['a::1', 'a::2'], ['b::1', 'c::1', 'c::2']]);
  assert.equal(r.ok, true);
  assert.equal(r.total, 5);
  assert.deepEqual(r.faltando, []);
});

test('teste que nenhum shard roda aparece em faltando', () => {
  const r = compararParticao(COLETA, [['a::1', 'a::2'], ['b::1']]);
  assert.equal(r.ok, false);
  assert.deepEqual(r.faltando, ['c::1', 'c::2']);
});

test('teste repetido em dois shards aparece em duplicados', () => {
  const r = compararParticao(COLETA, [['a::1', 'a::2', 'b::1'], ['b::1', 'c::1', 'c::2']]);
  assert.equal(r.ok, false);
  assert.deepEqual(r.duplicados, ['b::1']);
});

test('item que não está na coleta aparece em sobrando', () => {
  const r = compararParticao(COLETA, [[...COLETA, 'fantasma::1']]);
  assert.equal(r.ok, false);
  assert.deepEqual(r.sobrando, ['fantasma::1']);
});

test('coleta vazia não prova nada e falha', () => {
  assert.equal(compararParticao([], [[]]).ok, false);
});

test('CLI: rc 0 na união exata e rc 1 com a diferença impressa', () => {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'particao-cli-'));
  try {
    const completa = path.join(pasta, 'completa.txt');
    const parte1 = path.join(pasta, 'parte-1.txt');
    const parte2 = path.join(pasta, 'parte-2.txt');
    fs.writeFileSync(completa, COLETA.join('\n') + '\n');
    fs.writeFileSync(parte1, 'a::1\na::2\n');
    fs.writeFileSync(parte2, 'b::1\nc::1\nc::2\n');
    const ok = spawnSync(process.execPath, [SCRIPT, completa, parte1, parte2], { encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /ok=true/);

    fs.writeFileSync(parte2, 'b::1\n');
    const falha = spawnSync(process.execPath, [SCRIPT, completa, parte1, parte2], { encoding: 'utf8' });
    assert.equal(falha.status, 1);
    assert.match(falha.stdout, /faltando=2 .* ok=false/);
    assert.match(falha.stdout, /c::1/);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('CLI sem argumentos suficientes sai com rc 2', () => {
  const r = spawnSync(process.execPath, [SCRIPT, 'so-um.txt'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /uso:/);
});
