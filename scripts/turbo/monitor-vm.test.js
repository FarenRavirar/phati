// Testes do monitor da VM (scripts/turbo/monitor-vm.sh). Roda com: node --test scripts/turbo/monitor-vm.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, 'monitor-vm.sh');
const CABECALHO = 'ts,cpu_pct,load1,mem_used_mb,pytest,cont_teste,cont_cpu_pct,top_cpu';

function rodar(csv, env = {}) {
  return spawnSync('bash', [SCRIPT, csv], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, ...env },
    timeout: 60000,
  });
}

function temporario() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-vm-teste-'));
}

test('caminho feliz: cabeçalho e 3 amostras com 8 colunas, com PHATI_MONITOR_MAX=3', () => {
  const dir = temporario();
  const csv = path.join(dir, 'vm.csv');
  const r = rodar(csv, { PHATI_MONITOR_MAX: '3' });
  assert.equal(r.status, 0, r.stderr);
  const linhas = fs.readFileSync(csv, 'utf8').trim().split('\n');
  assert.equal(linhas[0], CABECALHO);
  assert.equal(linhas.length, 4);
  for (const linha of linhas.slice(1)) {
    assert.equal(linha.split(',').length, 8, linha);
  }
});

test('segunda execução acrescenta sem repetir o cabeçalho', () => {
  const dir = temporario();
  const csv = path.join(dir, 'vm.csv');
  rodar(csv, { PHATI_MONITOR_MAX: '1' });
  const r = rodar(csv, { PHATI_MONITOR_MAX: '1' });
  assert.equal(r.status, 0, r.stderr);
  const linhas = fs.readFileSync(csv, 'utf8').trim().split('\n');
  assert.equal(linhas.filter((l) => l === CABECALHO).length, 1);
  assert.equal(linhas.length, 3);
});

test('arquivo <csv>.stop existente encerra antes da primeira amostra', () => {
  const dir = temporario();
  const csv = path.join(dir, 'vm.csv');
  fs.writeFileSync(`${csv}.stop`, '');
  const r = rodar(csv, { PHATI_MONITOR_MAX: '100' });
  assert.equal(r.status, 0, r.stderr);
  const linhas = fs.readFileSync(csv, 'utf8').trim().split('\n');
  assert.deepEqual(linhas, [CABECALHO]);
});

test('caminho infeliz: diretório do CSV inexistente sai com rc diferente de zero e mensagem', () => {
  const dir = temporario();
  const csv = path.join(dir, 'nao-existe', 'vm.csv');
  const r = rodar(csv, { PHATI_MONITOR_MAX: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /diretório do CSV não existe/);
  assert.equal(fs.existsSync(csv), false);
});

test('caminho infeliz: PHATI_MONITOR_MAX não numérico sai com rc 2', () => {
  const dir = temporario();
  const csv = path.join(dir, 'vm.csv');
  const r = rodar(csv, { PHATI_MONITOR_MAX: '3; rm -rf /' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /PHATI_MONITOR_MAX inválido/);
});
