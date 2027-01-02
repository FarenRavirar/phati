// Testes da descoberta dos testes node (scripts/turbo/lista-testes-node.js). Roda com: npm run testes:node -- --filter=@phati/scripts
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { listar, argumentosNode } = require('./lista-testes-node.js');

const RAIZ = path.resolve(__dirname, '..', '..');

// Raiz temporária com scripts/ (dois testes de topo e um de turbo/).
function raizTemporaria() {
  const raiz = fs.mkdtempSync(path.join(os.tmpdir(), 'lista-testes-node-'));
  fs.mkdirSync(path.join(raiz, 'scripts', 'turbo'), { recursive: true });
  for (const arquivo of ['a.test.js', 'b.test.js', 'turbo/c.test.js', 'turbo/nao-teste.js']) {
    fs.writeFileSync(path.join(raiz, 'scripts', arquivo), '');
  }
  return raiz;
}

test('lista os testes conhecidos e mantém os demais', () => {
  const raiz = raizTemporaria();
  try {
    assert.deepEqual(listar(raiz), ['a.test.js', 'b.test.js', 'turbo/c.test.js']);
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

// CLI: o rc do node --test chega ao chamador. Alvo absoluto, em pasta temporária: nada é escrito em scripts/.
test('CLI propaga o rc do node --test: teste que falha dá rc diferente de zero; teste que passa dá 0; alvo inexistente também falha', () => {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'lista-testes-node-cli-'));
  try {
    const falha = path.join(pasta, 'falha.test.js');
    const passa = path.join(pasta, 'passa.test.js');
    fs.writeFileSync(falha, "const test = require('node:test');\nconst assert = require('node:assert/strict');\ntest('falha', () => assert.equal(1, 2));\n");
    fs.writeFileSync(passa, "const test = require('node:test');\nconst assert = require('node:assert/strict');\ntest('passa', () => assert.equal(1, 1));\n");
    const cli = path.join(__dirname, 'lista-testes-node.js');
    // Sem NODE_TEST_CONTEXT: o node recusa `run()` aninhado dentro de um teste, e a CLI herda este ambiente.
    const { NODE_TEST_CONTEXT: _ignorado, ...ambiente } = process.env;
    const rodar = (alvo) => spawnSync(process.execPath, [cli, alvo], { encoding: 'utf8', env: ambiente });
    const r1 = rodar(falha);
    assert.notEqual(r1.status, 0, `teste que falha passou: ${r1.stdout}${r1.stderr}`);
    const r2 = rodar(passa);
    assert.equal(r2.status, 0, `teste que passa falhou: ${r2.stdout}${r2.stderr}`);
    const r3 = rodar(path.join(pasta, 'nao-existe.test.js'));
    assert.notEqual(r3.status, 0, 'alvo inexistente passou como sucesso');
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('lista real do repositório contém este teste', () => {
  const lista = listar(RAIZ);
  assert.ok(lista.includes('turbo/lista-testes-node.test.js'));
  assert.ok(lista.includes('../harness/opencode-deepseek/plugin-gates.test.js'));
  assert.ok(lista.includes('../.opencode/tests/phati-gates.test.js'));
});

test('inclui testes de harness/ e .opencode/ e mantém os de scripts/', () => {
  const raiz = raizTemporaria();
  try {
    fs.mkdirSync(path.join(raiz, 'harness', 'opencode-deepseek'), { recursive: true });
    fs.writeFileSync(path.join(raiz, 'harness', 'opencode-deepseek', 'plugin-gates.test.js'), '');
    fs.writeFileSync(path.join(raiz, 'harness', 'opencode-deepseek', 'plugin-gates.js'), '');
    fs.mkdirSync(path.join(raiz, '.opencode', 'tests'), { recursive: true });
    fs.writeFileSync(path.join(raiz, '.opencode', 'tests', 'phati-gates.test.js'), '');
    assert.deepEqual(listar(raiz), [
      '../.opencode/tests/phati-gates.test.js',
      '../harness/opencode-deepseek/plugin-gates.test.js',
      'a.test.js',
      'b.test.js',
      'turbo/c.test.js',
    ]);
  } finally {
    fs.rmSync(raiz, { recursive: true, force: true });
  }
});
