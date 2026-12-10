// Testes do monitor da VM (scripts/turbo/monitor-vm.sh). Roda com: node --test scripts/turbo/monitor-vm.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, 'monitor-vm.sh');
const CABECALHO = 'ts,cpu_pct,load1,mem_used_mb,pytest,cont_teste,cont_cpu_pct,top_cpu';

// Espera uma condição (sondagem a cada 100 ms) até o limite; devolve se ela ficou verdadeira.
async function esperar(condicao, limiteMs) {
  const fim = Date.now() + limiteMs;
  while (Date.now() < fim) {
    if (condicao()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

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

// --- valores calculados, com fontes injetadas (PHATI_MONITOR_STAT, _MEMINFO, _LOADAVG) e docker falso no PATH ---

// Primeira linha do /proc/stat: busy 200 e total 1000. Com STAT_2 (busy 500, total 1500): delta 300/500 = 60%.
const STAT_1 = 'cpu  100 0 100 800 0 0 0 0\n';
const STAT_2 = 'cpu  300 0 200 1000 0 0 0 0\n';
const MEMINFO = 'MemTotal: 1048576 kB\nMemAvailable: 524288 kB\n'; // uso: 512 MB
const LOADAVG = '0.50 0.40 0.30 1/200 999\n';

// Docker falso: `ps` e `stats` leem as saídas dos arquivos dados; qualquer outro subcomando sai 0 sem saída.
function preparar(dir, ps, stats, stat) {
  const arquivo = (nome, conteudo) => {
    const caminho = path.join(dir, nome);
    fs.writeFileSync(caminho, conteudo);
    return caminho;
  };
  const docker = path.join(dir, 'docker');
  fs.writeFileSync(docker, '#!/usr/bin/env bash\ncase "$1" in\n  ps) cat "$FAKE_PS" ;;\n  stats) cat "$FAKE_STATS" ;;\nesac\nexit 0\n');
  fs.chmodSync(docker, 0o755);
  return {
    PATH: `${dir}:${process.env.PATH}`,
    FAKE_PS: arquivo('ps.txt', ps),
    FAKE_STATS: arquivo('stats.txt', stats),
    PHATI_MONITOR_STAT: arquivo('stat.txt', stat),
    PHATI_MONITOR_MEMINFO: arquivo('meminfo.txt', MEMINFO),
    PHATI_MONITOR_LOADAVG: arquivo('loadavg.txt', LOADAVG),
    PHATI_MONITOR_INTERVALO: '0.01',
  };
}

test('valores: delta de CPU entre amostras, memória usada, contêineres contados e soma de CPU', async () => {
  const dir = temporario();
  const csv = path.join(dir, 'vm.csv');
  const env = preparar(dir, 'a\nb\nc\n', '12.5%\n7.5%\n0.0%\n', STAT_1);
  const filho = spawn('bash', [SCRIPT, csv], { env: { ...env, PHATI_MONITOR_MAX: '2', PHATI_MONITOR_INTERVALO: '2' } });
  let erro = '';
  filho.stderr.on('data', (parte) => { erro += parte; });
  const linhas = () => (fs.existsSync(csv) ? fs.readFileSync(csv, 'utf8').trim().split('\n') : []);
  try {
    // A 1ª amostra sai antes da espera de 2 s: o /proc/stat muda nessa janela, então a 2ª amostra mede o delta.
    assert.ok(await esperar(() => linhas().length >= 2, 10000), `a primeira amostra não apareceu: ${erro}`);
    fs.writeFileSync(env.PHATI_MONITOR_STAT, STAT_2);
    const status = await new Promise((resolve) => filho.on('close', resolve));
    assert.equal(status, 0, erro);
  } finally {
    if (filho.exitCode === null) filho.kill();
  }
  const [, primeira, segunda] = linhas().map((l) => l.split(','));
  assert.equal(primeira[1], '0', 'sem avanço entre a base e a 1ª amostra, a CPU é 0');
  assert.equal(segunda[1], '60', 'delta 300 de 500 unidades = 60%');
  assert.equal(segunda[2], '0.50', 'load1 do PHATI_MONITOR_LOADAVG');
  assert.equal(segunda[3], '512', 'memória usada = (total - disponível) / 1024');
  assert.equal(segunda[5], '3', 'três contêineres do filtro phati.teste');
  assert.equal(segunda[6], '20.0', 'soma das CPUs dos contêineres: 12.5 + 7.5 + 0.0');
});

test('contadores sem avanço dão CPU 0; sem contêineres, contagem 0 e CPU dos contêineres vazia', () => {
  const dir = temporario();
  const csv = path.join(dir, 'vm.csv');
  const env = preparar(dir, '', '', STAT_1);
  const r = rodar(csv, { ...env, PHATI_MONITOR_MAX: '1' });
  assert.equal(r.status, 0, r.stderr);
  const [, linha] = fs.readFileSync(csv, 'utf8').trim().split('\n');
  const colunas = linha.split(',');
  assert.equal(colunas.length, 8, linha);
  assert.equal(colunas[1], '0');
  assert.equal(colunas[5], '0');
  assert.equal(colunas[6], '');
});

test('PHATI_MONITOR_MAX com zeros à esquerda é decimal: 010 grava 10 amostras e 08 grava 8', () => {
  for (const [valor, amostras] of [['010', 10], ['08', 8]]) {
    const dir = temporario();
    const csv = path.join(dir, 'vm.csv');
    const r = rodar(csv, { ...preparar(dir, '', '', STAT_1), PHATI_MONITOR_MAX: valor });
    assert.equal(r.status, 0, `${valor}: ${r.stderr}`);
    assert.equal(fs.readFileSync(csv, 'utf8').trim().split('\n').length, amostras + 1, valor);
  }
});

test('PHATI_MONITOR_MAX 0 é válido e não grava amostra além do cabeçalho', () => {
  const dir = temporario();
  const csv = path.join(dir, 'vm.csv');
  const r = rodar(csv, { ...preparar(dir, '', '', STAT_1), PHATI_MONITOR_MAX: '0' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readFileSync(csv, 'utf8').trim().split('\n'), [CABECALHO]);
});

test('caminho infeliz: PHATI_MONITOR_MAX fora da faixa 0 a 1000000 sai com rc 2 antes de gravar', () => {
  const dir = temporario();
  const csv = path.join(dir, 'vm.csv');
  const r = rodar(csv, { ...preparar(dir, '', '', STAT_1), PHATI_MONITOR_MAX: '1000001' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /PHATI_MONITOR_MAX fora da faixa 0 a 1000000/);
  assert.equal(fs.existsSync(csv), false);
});

test('caminho infeliz: PHATI_MONITOR_INTERVALO não numérico sai com rc 2', () => {
  const dir = temporario();
  const csv = path.join(dir, 'vm.csv');
  const r = rodar(csv, { ...preparar(dir, '', '', STAT_1), PHATI_MONITOR_MAX: '1', PHATI_MONITOR_INTERVALO: 'x' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /PHATI_MONITOR_INTERVALO inválido/);
});

test('caminho infeliz: fonte de carga ausente sai com rc 1 e não grava amostra incompleta', () => {
  const dir = temporario();
  const csv = path.join(dir, 'vm.csv');
  const env = { ...preparar(dir, '', '', STAT_1), PHATI_MONITOR_MAX: '1', PHATI_MONITOR_LOADAVG: path.join(dir, 'ausente') };
  const r = rodar(csv, env);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /fonte de carga ilegível/);
  assert.deepEqual(fs.readFileSync(csv, 'utf8').trim().split('\n'), [CABECALHO]);
});

test('caminho infeliz: meminfo sem MemAvailable sai com rc 1 e não grava uso 0 em silêncio', () => {
  const dir = temporario();
  const csv = path.join(dir, 'vm.csv');
  const meminfoSem = path.join(dir, 'meminfo-sem.txt');
  fs.writeFileSync(meminfoSem, 'MemTotal: 1048576 kB\n');
  const env = { ...preparar(dir, '', '', STAT_1), PHATI_MONITOR_MAX: '1', PHATI_MONITOR_MEMINFO: meminfoSem };
  const r = rodar(csv, env);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /fonte de memória ilegível/);
  assert.deepEqual(fs.readFileSync(csv, 'utf8').trim().split('\n'), [CABECALHO]);
});

test('top_cpu: nome do processo com vírgula e aspas vira caractere seguro e a linha segue com 8 colunas', () => {
  const dir = temporario();
  const csv = path.join(dir, 'vm.csv');
  // `ps` falso: primeira linha de processo com nome que quebraria o CSV (vírgula e aspas).
  const ps = path.join(dir, 'ps');
  fs.writeFileSync(ps, '#!/bin/sh\nprintf "COMMAND %%CPU\\nev,il\\"x 5.0\\n"\n', { mode: 0o755 });
  const env = { ...preparar(dir, '', '', STAT_1), PHATI_MONITOR_MAX: '1' };
  const r = rodar(csv, env);
  assert.equal(r.status, 0, r.stderr);
  const [, linha] = fs.readFileSync(csv, 'utf8').trim().split('\n');
  const colunas = linha.split(',');
  assert.equal(colunas.length, 8, linha);
  assert.equal(colunas[7], 'ev_il_x');
});

test('caminho infeliz: falha ao gravar a amostra (limite de tamanho do arquivo) sai com rc 1 e mensagem', () => {
  const dir = temporario();
  const csv = path.join(dir, 'vm.csv');
  // Arquivo já não vazio: o cabeçalho não é gravado de novo. Com limite de 1 KiB (ulimit -f 1, em blocos de 1024 bytes),
  // a 1ª amostra passa do limite; SIGXFSZ ignorado faz o `echo` falhar em vez de matar o processo.
  fs.writeFileSync(csv, `${'x'.repeat(1000)}\n`);
  const env = { ...preparar(dir, '', '', STAT_1), PHATI_MONITOR_MAX: '1' };
  // Limitador 0700 em script próprio (sem `bash -c`): o caminho do monitor e do csv vão como argumentos posicionais.
  const limitador = path.join(dir, 'limitador.sh');
  fs.writeFileSync(limitador, '#!/usr/bin/env bash\ntrap "" XFSZ\nulimit -f 1\nexec bash "$1" "$2"\n', { mode: 0o700 });
  let r;
  try {
    r = spawnSync('bash', [limitador, SCRIPT, csv], {
      encoding: 'utf8',
      env,
      timeout: 60000,
    });
  } finally {
    fs.rmSync(limitador, { force: true });
  }
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /falha ao gravar amostra em /);
});
