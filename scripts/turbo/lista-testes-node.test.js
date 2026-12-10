// Testes da descoberta dos testes node (scripts/turbo/lista-testes-node.js). Roda com: npm run testes:node -- --filter=@phati/scripts
// Só pastas temporárias: nada aqui roda o complexipy nem os testes de integração.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { listar, argumentosNode, SOB_PAUSA } = require('./lista-testes-node.js');
const { pausaDe, ARQUIVO_PAUSA } = require('./complexidade.js');

const RAIZ = path.resolve(__dirname, '..', '..');

// Raiz temporária com scripts/ (dois testes de topo, um de turbo/ e o teste de complexidade em turbo/).
function raizTemporaria({ comPausa }) {
  const raiz = fs.mkdtempSync(path.join(os.tmpdir(), 'lista-testes-node-'));
  fs.mkdirSync(path.join(raiz, 'scripts', 'turbo'), { recursive: true });
  for (const arquivo of ['a.test.js', 'b.test.js', 'turbo/c.test.js', 'turbo/complexidade.test.js', 'turbo/nao-teste.js']) {
    fs.writeFileSync(path.join(raiz, 'scripts', arquivo), '');
  }
  if (comPausa) {
    fs.mkdirSync(path.join(raiz, '.claude'));
    fs.writeFileSync(path.join(raiz, ARQUIVO_PAUSA), '');
  }
  return raiz;
}

test('com a chave de pausa: a lista não traz turbo/complexidade.test.js e mantém os demais', () => {
  const raiz = raizTemporaria({ comPausa: true });
  try {
    assert.deepEqual(listar(raiz), ['a.test.js', 'b.test.js', 'turbo/c.test.js']);
  } finally {
    fs.rmSync(raiz, { recursive: true, force: true });
  }
});

test('sem a chave de pausa: a lista traz turbo/complexidade.test.js (comportamento do CI)', () => {
  const raiz = raizTemporaria({ comPausa: false });
  try {
    assert.deepEqual(listar(raiz), ['a.test.js', 'b.test.js', 'turbo/c.test.js', 'turbo/complexidade.test.js']);
  } finally {
    fs.rmSync(raiz, { recursive: true, force: true });
  }
});

test('caminho infeliz: raiz sem scripts/ lança erro em vez de rodar suíte vazia', () => {
  const raiz = fs.mkdtempSync(path.join(os.tmpdir(), 'lista-testes-node-vazia-'));
  try {
    assert.throws(() => listar(raiz), /scripts\/ não existe/);
  } finally {
    fs.rmSync(raiz, { recursive: true, force: true });
  }
});

test('sem alvo informado, roda a lista de PADROES; as opções vêm antes, como o node pede', () => {
  assert.deepEqual(argumentosNode(['--filter=x'], ['b.test.js']), ['--test', '--filter=x', 'b.test.js']);
  assert.deepEqual(argumentosNode([], ['b.test.js']), ['--test', 'b.test.js']);
});

test('alvo posicional informado vale por ele: roda só o alvo, inclusive fora de PADROES', () => {
  assert.deepEqual(argumentosNode(['a.test.js'], ['b.test.js']), ['--test', 'a.test.js']);
  assert.deepEqual(argumentosNode(['--', 'turbo/outro.js'], ['b.test.js']), ['--test', 'turbo/outro.js']);
});

test('o separador -- que a trava põe antes dos alvos não vai ao node', () => {
  const r = argumentosNode(['--', 'a.test.js'], ['b.test.js']);
  assert.equal(r.includes('--'), false, r.join(' '));
  assert.deepEqual(r, ['--test', 'a.test.js']);
});

test('--test-name-pattern AAA (valor separado) e --test-name-pattern=AAA: o valor fica com a opção, não vira alvo', () => {
  assert.deepEqual(argumentosNode(['--test-name-pattern', 'AAA'], ['b.test.js']), ['--test', '--test-name-pattern', 'AAA', 'b.test.js']);
  assert.deepEqual(argumentosNode(['--test-name-pattern=AAA'], ['b.test.js']), ['--test', '--test-name-pattern=AAA', 'b.test.js']);
});

test('forma que a trava repassa (opção com valor, depois --, depois alvo fora de PADROES) sai na ordem certa', () => {
  const argv = ['--test-name-pattern', 'AAA', '--', 'turbo/outro.js'];
  assert.deepEqual(argumentosNode(argv, ['b.test.js']), ['--test', '--test-name-pattern', 'AAA', 'turbo/outro.js']);
});

test('a exclusão vale só para o teste de complexidade, nunca para outro arquivo', () => {
  assert.deepEqual([...SOB_PAUSA], ['turbo/complexidade.test.js']);
});

test('lista real do repositório: complexidade.test.js sai exatamente quando a chave existe', () => {
  const lista = listar(RAIZ);
  assert.equal(lista.includes('turbo/complexidade.test.js'), pausaDe(RAIZ) === null);
  assert.ok(lista.includes('turbo/lista-testes-node.test.js'));
});
