// Testes do tipos-rust.sh (cargo check do workspace Rust, spec 019 T1.7). Cargo falso registra os argumentos.
// Roda com: npm run testes:node -- --filter=@phati/scripts
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const RAIZ = path.join(__dirname, '..', '..');
const SCRIPT = path.join(RAIZ, 'scripts', 'turbo', 'tipos-rust.sh');
const BASH = spawnSync('sh', ['-c', 'command -v bash'], { encoding: 'utf8' }).stdout.trim();

function pastaTemporaria(t) {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-tipos-rust-'));
  t.after(() => fs.rmSync(pasta, { recursive: true, force: true }));
  return pasta;
}

function cargoFalso(pasta, saidaRc) {
  const caminho = path.join(pasta, 'cargo-falso');
  fs.writeFileSync(caminho, `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "$FAKE_CARGO_LOG"\nexit ${saidaRc}\n`);
  fs.chmodSync(caminho, 0o755);
  return caminho;
}

test('tipos-rust.sh roda cargo check --workspace --all-targets na raiz e sai com rc 0', (t) => {
  const pasta = pastaTemporaria(t);
  const log = path.join(pasta, 'cargo.log');
  const r = spawnSync(BASH, [SCRIPT], {
    cwd: pasta, encoding: 'utf8',
    env: { ...process.env, PHATI_CARGO: cargoFalso(pasta, 0), FAKE_CARGO_LOG: log },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['check', '--workspace', '--all-targets']);
});

test('tipos-rust.sh propaga o rc do cargo (erro de tipo reprova)', (t) => {
  const pasta = pastaTemporaria(t);
  const r = spawnSync(BASH, [SCRIPT], {
    cwd: pasta, encoding: 'utf8',
    env: { ...process.env, PHATI_CARGO: cargoFalso(pasta, 101), FAKE_CARGO_LOG: path.join(pasta, 'cargo.log') },
  });
  assert.equal(r.status, 101, r.stderr);
});

test('tipos-rust.sh recusa PHATI_CARGO que não é executável, com rc 2 e mensagem', (t) => {
  const pasta = pastaTemporaria(t);
  const r = spawnSync(BASH, [SCRIPT], {
    cwd: pasta, encoding: 'utf8',
    env: { ...process.env, PHATI_CARGO: path.join(pasta, 'nao-existe') },
  });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /PHATI_CARGO não é executável/);
});

test('tipos-rust.sh sem cargo no PATH nem em ~/.cargo/bin falha com rc 2 e mensagem clara', (t) => {
  const pasta = pastaTemporaria(t);
  const vazio = path.join(pasta, 'vazio');
  const casa = path.join(pasta, 'casa');
  fs.mkdirSync(vazio);
  fs.mkdirSync(casa);
  const r = spawnSync(BASH, [SCRIPT], {
    cwd: pasta, encoding: 'utf8',
    // dirname e os utilitários do sistema seguem no PATH; só o cargo fica de fora (o diretório `vazio` não tem cargo).
    env: { PATH: `${vazio}${path.delimiter}/usr/bin${path.delimiter}/bin`, HOME: casa },
  });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /cargo não encontrado/);
});

// tipos.sh: o cargo roda depois do pyright e só se o pyright passou (o erro do pyright reprova sem chegar ao cargo).
function tiposComFalsos(t, rcPyright) {
  const pasta = pastaTemporaria(t);
  const pyright = path.join(pasta, 'pyright-falso');
  fs.writeFileSync(pyright, `#!/usr/bin/env bash\nexit ${rcPyright}\n`);
  fs.chmodSync(pyright, 0o755);
  const log = path.join(pasta, 'cargo.log');
  const r = spawnSync(BASH, [path.join(RAIZ, 'scripts', 'turbo', 'tipos.sh')], {
    cwd: RAIZ, encoding: 'utf8',
    env: { ...process.env, PHATI_PYRIGHT: pyright, PHATI_PYTHON: '', PHATI_CARGO: cargoFalso(pasta, 0), FAKE_CARGO_LOG: log },
  });
  return { r, log };
}

test('tipos.sh roda o cargo check depois do pyright quando o pyright passa', (t) => {
  const { r, log } = tiposComFalsos(t, 0);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['check', '--workspace', '--all-targets']);
});

test('tipos.sh não roda o cargo quando o pyright reprova, e sai com o rc do pyright', (t) => {
  const { r, log } = tiposComFalsos(t, 3);
  assert.equal(r.status, 3, r.stderr);
  assert.equal(fs.existsSync(log), false, 'o cargo não pode rodar depois de falha do pyright');
});

// PHATI_TIPOS_RUST=0 (só o CI, no job sem toolchain Rust): o cargo não roda e o passo sai 0 com a mensagem. Qualquer
// outro valor (1, 00, vazio, false) roda o cargo: local continua sempre rodando.
test('tipos-rust.sh com PHATI_TIPOS_RUST=0 pula o cargo, sai 0 e diz o motivo', (t) => {
  const pasta = pastaTemporaria(t);
  const log = path.join(pasta, 'cargo.log');
  const r = spawnSync(BASH, [SCRIPT], {
    cwd: pasta, encoding: 'utf8',
    env: { ...process.env, PHATI_TIPOS_RUST: '0', PHATI_CARGO: cargoFalso(pasta, 101), FAKE_CARGO_LOG: log },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^tipos-rust: pulado por PHATI_TIPOS_RUST=0 \(o job rust cobre\)$/m);
  assert.equal(fs.existsSync(log), false, 'o cargo não pode rodar com PHATI_TIPOS_RUST=0');
});

test('tipos-rust.sh roda o cargo para qualquer valor de PHATI_TIPOS_RUST que não seja exatamente 0', (t) => {
  for (const valor of ['1', '00', 'false', '']) {
    const pasta = pastaTemporaria(t);
    const log = path.join(pasta, 'cargo.log');
    const r = spawnSync(BASH, [SCRIPT], {
      cwd: pasta, encoding: 'utf8',
      env: { ...process.env, PHATI_TIPOS_RUST: valor, PHATI_CARGO: cargoFalso(pasta, 0), FAKE_CARGO_LOG: log },
    });
    assert.equal(r.status, 0, `${valor}: ${r.stderr}`);
    assert.equal(fs.existsSync(log), true, `PHATI_TIPOS_RUST='${valor}' não pode pular o cargo`);
    assert.doesNotMatch(r.stdout, /pulado/, valor);
  }
});
