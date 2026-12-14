// Testes do cobertura-rust.sh (spec 019, T1.8): cargo-llvm-cov e diff-cover falsos registram os argumentos.
// O piso é o do Python (diff-cover --fail-under=90, ci.yml). Roda com: npm run testes:node -- --filter=@phati/scripts
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const RAIZ = path.join(__dirname, '..', '..');
const SCRIPT = path.join(RAIZ, 'scripts', 'turbo', 'cobertura-rust.sh');
const BASH = spawnSync('sh', ['-c', 'command -v bash'], { encoding: 'utf8' }).stdout.trim();

function pastaTemporaria(t) {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-cobertura-rust-'));
  t.after(() => fs.rmSync(pasta, { recursive: true, force: true }));
  return pasta;
}

// Falso que registra "<nome> <args>" no log e sai com $<saida>; o cargo e o diff-cover usam o mesmo log, na ordem de chamada.
function falso(pasta, nome, saida) {
  const caminho = path.join(pasta, nome);
  fs.writeFileSync(caminho, `#!/usr/bin/env bash\nprintf '${nome} %s\\n' "$*" >> "$FAKE_LOG"\nexit ${saida}\n`);
  fs.chmodSync(caminho, 0o755);
  return caminho;
}

// lcovPronto: valor de PHATI_LCOV_RUST (undefined = variável ausente do ambiente, como no uso local).
function rodar(t, { saidaCargo = 0, saidaDiff = 0, diff, lcovPronto } = {}) {
  const pasta = pastaTemporaria(t);
  const log = path.join(pasta, 'log.txt');
  const lcov = path.join(pasta, 'lcov.info');
  const env = {
    ...process.env, PHATI_BASE: 'origin/dev', FAKE_LOG: log,
    PHATI_CARGO: falso(pasta, 'cargo', saidaCargo),
    PHATI_DIFF_COVER: diff ?? falso(pasta, 'diff-cover', saidaDiff),
  };
  if (lcovPronto === undefined) delete env.PHATI_LCOV_RUST;
  else env.PHATI_LCOV_RUST = lcovPronto;
  const r = spawnSync(BASH, [SCRIPT, lcov], { cwd: pasta, encoding: 'utf8', env });
  const linhas = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
  return { r, linhas, lcov, pasta };
}

test('cobertura-rust.sh grava o LCOV com cargo-llvm-cov nextest e confere com diff-cover no piso 90 contra a base', (t) => {
  const { r, linhas, lcov } = rodar(t);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(linhas, [
    `cargo llvm-cov nextest --workspace --lcov --output-path ${lcov}`,
    `diff-cover ${lcov} --compare-branch=origin/dev --fail-under=90`,
  ]);
});

test('cobertura-rust.sh reprova (rc do diff-cover) quando a linha alterada não tem cobertura', (t) => {
  const { r, linhas } = rodar(t, { saidaDiff: 1 });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(linhas.length, 2, 'o diff-cover tem de rodar e reprovar');
});

test('cobertura-rust.sh não chama o diff-cover quando o cargo falha, e sai com o rc do cargo', (t) => {
  const { r, linhas } = rodar(t, { saidaCargo: 101 });
  assert.equal(r.status, 101, r.stderr);
  assert.equal(linhas.some((l) => l.startsWith('diff-cover')), false, 'sem LCOV o piso não pode rodar');
});

test('cobertura-rust.sh recusa com rc 2 quando o diff-cover indicado não é executável', (t) => {
  const pasta = pastaTemporaria(t);
  const env = { ...process.env, PHATI_CARGO: falso(pasta, 'cargo', 0), PHATI_DIFF_COVER: path.join(pasta, 'nao-existe') };
  delete env.PHATI_LCOV_RUST;
  const r = spawnSync(BASH, [SCRIPT, path.join(pasta, 'lcov.info')], {
    cwd: pasta, encoding: 'utf8',
    env,
  });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /diff-cover não executável/);
});

test('cobertura-rust.sh com PHATI_LCOV_RUST usa o LCOV pronto: não roda o cargo e confere o piso nesse arquivo', (t) => {
  const pasta = pastaTemporaria(t);
  const pronto = path.join(pasta, 'lcov-rust.info');
  fs.writeFileSync(pronto, 'TN:\nend_of_record\n');
  const { r, linhas } = rodar(t, { lcovPronto: pronto });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(linhas, [`diff-cover ${pronto} --compare-branch=origin/dev --fail-under=90`]);
});

test('cobertura-rust.sh com PHATI_LCOV_RUST reprova (rc do diff-cover) quando a linha alterada não tem cobertura', (t) => {
  const pasta = pastaTemporaria(t);
  const pronto = path.join(pasta, 'lcov-rust.info');
  fs.writeFileSync(pronto, 'TN:\nend_of_record\n');
  const { r, linhas } = rodar(t, { lcovPronto: pronto, saidaDiff: 1 });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(linhas.length, 1, 'o diff-cover tem de rodar e reprovar; o cargo não');
});

test('cobertura-rust.sh com PHATI_LCOV_RUST apontando arquivo inexistente falha com erro claro (rc 2), sem rodar o piso', (t) => {
  const { r, linhas } = rodar(t, { lcovPronto: '/caminho/que/nao/existe/lcov-rust.info' });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /PHATI_LCOV_RUST aponta para arquivo inexistente/);
  assert.deepEqual(linhas, [], 'sem LCOV nem cargo nem diff-cover podem rodar');
});

test('cobertura-rust.sh sem PHATI_LCOV_RUST (variável vazia conta como ausente) gera o LCOV com o cargo antes do piso', (t) => {
  const { r, linhas, lcov } = rodar(t, { lcovPronto: '' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(linhas[0], `cargo llvm-cov nextest --workspace --lcov --output-path ${lcov}`);
  assert.equal(linhas.length, 2);
});

test('cobertura-rust.sh resolve caminho LCOV relativo ao diretório atual', (t) => {
  const pasta = pastaTemporaria(t);
  const relativo = 'lcov-relativo.info';
  const log = path.join(pasta, 'log-relativo.txt');
  const cargo = falso(pasta, 'cargo-relativo', 0);
  const diff = falso(pasta, 'diff-cover-relativo', 0);
  const r = spawnSync(BASH, [SCRIPT, relativo], {
    cwd: pasta,
    encoding: 'utf8',
    env: { ...process.env, PHATI_BASE: 'origin/dev', PHATI_LCOV_RUST: '', PHATI_CARGO: cargo, PHATI_DIFF_COVER: diff, FAKE_LOG: log },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(fs.readFileSync(log, 'utf8'), /--output-path \/tmp\/turbo-cobertura-rust-[^/]+\/lcov-relativo\.info/);
});

test('cobertura-rust.sh normaliza PHATI_LCOV_RUST relativo antes do cd para a raiz', (t) => {
  const pasta = pastaTemporaria(t);
  const pronto = path.join(pasta, 'lcov-rust.info');
  fs.writeFileSync(pronto, 'TN:\nend_of_record\n');
  const diff = falso(pasta, 'diff-cover-env', 0);
  const log = path.join(pasta, 'log-env.txt');
  const r = spawnSync(BASH, [SCRIPT], {
    cwd: pasta, encoding: 'utf8',
    env: { ...process.env, PHATI_BASE: 'origin/dev', PHATI_LCOV_RUST: 'lcov-rust.info', PHATI_DIFF_COVER: diff, FAKE_LOG: log },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(log, 'utf8'), `diff-cover-env ${pronto} --compare-branch=origin/dev --fail-under=90\n`);
});
