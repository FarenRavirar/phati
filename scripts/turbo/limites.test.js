// Testes do runner de testes Python (scripts/turbo/limites.js, lib.sh e testes-python.sh). Os unitários e de stub usam
// docker, systemctl e processos falsos (sem carga). Os de integração (`carga`, `pai do runner`) sobem o runner de verdade
// (systemd-run --user, docker e banco descartável): são lentos e pesados; não rode por padrão.
// Roda com: npm run testes:node -- --filter=@phati/scripts
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { calcularLimites, limitesDoHost, cpuMaxDoUserSlice, paraShell, recusaCarga, avaliarResponsividade } = require('./limites');

const RAIZ = path.resolve(__dirname, '..', '..');
const RUNNER = path.join(__dirname, 'testes-python.sh');
const LIB = path.join(__dirname, 'lib.sh');
const LIMITES = path.join(__dirname, 'limites.js');
const PASTA = path.join(RAIZ, '.turbo', 'teste-runner-limites');
// Dois testes de CPU: o xdist sobe floor(cota) workers (2 no host medido), então os dois laços rodam em paralelo.
const LACO = 'def test_gasta_cpu_a():\n    while True:\n        sum(range(10**5))\n\n\ndef test_gasta_cpu_b():\n    while True:\n        sum(range(10**5))\n';
const DORME = 'import time\n\ndef test_dorme():\n    time.sleep(600)\n';

const dormir = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function esperar(condicao, limiteMs) {
  const fim = Date.now() + limiteMs;
  while (Date.now() < fim) {
    if (condicao()) return true;
    await dormir(500);
  }
  return false;
}

// --- cálculo (unitários) ---
// Orçamento de memória do host de 23972 MB: 80% = 19177 (reserva de 20% fora). Com 2 vagas, cada corrida recebe a metade:
// 9588; banco = 25% da parte = 2397; pytest = o resto = 7191. Banco + pytest nunca passam da parte da corrida.

test('base = menor entre nproc e a cota do user.slice; fração 0,80; xdist pelo piso; memória dentro do orçamento', () => {
  // Medido nesta VM: nproc 4, cpu.max do user.slice 320000/100000 = 3,2 núcleos → base 3,2 → cota 2,56.
  const l = calcularLimites({ nproc: 4, memTotalMb: 23972, cpuMaxCores: 3.2 }, {});
  assert.equal(l.cpuBase, 3.2);
  assert.equal(l.fracao, 0.8);
  assert.equal(l.cpus, 2.56);
  assert.equal(l.cotaPct, 256);
  // 2 vagas (padrão): cada corrida recebe 1,28 núcleo; xdist = floor(1,28) = 1.
  assert.equal(l.vagas, 2);
  assert.equal(l.cpusPorCorrida, 1.28);
  assert.equal(l.cotaPctPorCorrida, 128);
  assert.equal(l.xdist, 1);
  assert.equal(l.pesoCpu, 20);
  assert.equal(l.cpuShares, 128);
  assert.equal(l.orcamentoTotalMb, 19177);
  assert.equal(l.orcamentoMemoriaMb, 9588, 'por corrida: metade do orçamento com 2 vagas');
  assert.equal(l.bancoMemoriaMb, 2397);
  assert.equal(l.memoriaMb, 7191);
  assert.equal(l.folgaMemMb, 4795);
  assert.equal(l.timeoutSeg, 1800);
  assert.equal(l.bancoCpus, 1);
});

test('banco + pytest ≤ parte da corrida, e total + reserva = memória do host, para vários hosts', () => {
  for (const memTotalMb of [8000, 23972, 65536]) {
    const l = calcularLimites({ nproc: 4, memTotalMb, cpuMaxCores: null }, {});
    assert.ok(l.bancoMemoriaMb + l.memoriaMb <= l.orcamentoMemoriaMb, `soma passa da parte da corrida em ${memTotalMb} MB`);
    assert.equal(l.orcamentoTotalMb + l.folgaMemMb, memTotalMb, `reserva não fecha o total em ${memTotalMb} MB`);
  }
});

test('sem cota no cgroup (null ou max), a base é nproc; a menor vence', () => {
  assert.equal(calcularLimites({ nproc: 4, memTotalMb: 8000, cpuMaxCores: null }, {}).cpuBase, 4);
  assert.equal(calcularLimites({ nproc: 4, memTotalMb: 8000, cpuMaxCores: 6 }, {}).cpuBase, 4);
  assert.equal(calcularLimites({ nproc: 8, memTotalMb: 8000, cpuMaxCores: 3.2 }, {}).cpuBase, 3.2);
});

test('xdist nunca fica abaixo de 1 e acompanha a cota', () => {
  assert.equal(calcularLimites({ nproc: 1, memTotalMb: 8000, cpuMaxCores: null }, {}).xdist, 1);
  // 8 núcleos → total 6,4; com 2 vagas, cada corrida 3,2 → xdist 3.
  assert.equal(calcularLimites({ nproc: 8, memTotalMb: 8000, cpuMaxCores: null }, {}).xdist, 3);
  assert.equal(calcularLimites({ nproc: 8, memTotalMb: 8000, cpuMaxCores: null }, { PHATI_TESTES_VAGAS: '1' }).xdist, 6);
});

test('vagas divide a cota total: soma das corridas simultâneas não passa da cota total', () => {
  // 16000 MB: 12800 de orçamento, que ÷ 4 vagas ainda fica acima do piso de 2 GiB por corrida.
  const host = { nproc: 8, memTotalMb: 16000, cpuMaxCores: null };
  for (const vagas of ['1', '2', '3', '4']) {
    const l = calcularLimites(host, { PHATI_TESTES_VAGAS: vagas });
    // Tolerância zero: a soma sai em centésimos inteiros (cotaPct), então a comparação é exata.
    assert.ok(l.cotaPctPorCorrida * l.vagas <= l.cotaPct, `vagas ${vagas}: soma ${l.cotaPctPorCorrida * l.vagas} passa de ${l.cotaPct}`);
    assert.ok(l.xdist >= 1);
  }
  // Caminho infeliz: vagas zero, negativa, texto ou fração são recusadas; cota por corrida abaixo de 0,01 também.
  for (const ruim of ['0', '-1', 'abc', '1.5']) {
    assert.throws(() => calcularLimites(host, { PHATI_TESTES_VAGAS: ruim }), /PHATI_TESTES_VAGAS aceita só inteiro positivo/, `aceitou ${ruim}`);
  }
  assert.throws(() => calcularLimites({ nproc: 1, memTotalMb: 8000, cpuMaxCores: null }, { PHATI_TESTES_VAGAS: '200' }), /menor que 0,01 por corrida/);
  assert.throws(() => calcularLimites(host, { PHATI_TESTES_ESPERA_SEG: '0' }), /PHATI_TESTES_ESPERA_SEG aceita só inteiro positivo/);
  assert.equal(calcularLimites(host, {}).esperaSeg, 1800);
});

test('cota por corrida com piso: 2,56 ÷ 6 dá 0,42 por corrida (soma 2,52), nunca 0,43 (soma 2,58 passaria da cota total)', () => {
  const l = calcularLimites({ nproc: 4, memTotalMb: 23972, cpuMaxCores: 3.2 }, { PHATI_TESTES_VAGAS: '6' });
  assert.equal(l.cotaPct, 256);
  assert.equal(l.cotaPctPorCorrida, 42);
  assert.equal(l.cpusPorCorrida, 0.42);
  assert.ok(l.cotaPctPorCorrida * l.vagas <= l.cotaPct);
});

test('fração sobrescrita pelo mantenedor vale; fração inválida é recusada', () => {
  const host = { nproc: 4, memTotalMb: 8000, cpuMaxCores: 3.2 };
  assert.equal(calcularLimites(host, { PHATI_TESTES_FRACAO_CPU: '0.5' }).cpus, 1.6);
  assert.equal(calcularLimites(host, { PHATI_TESTES_FRACAO_CPU: '1' }).cpus, 3.2);
  for (const ruim of ['0', '0.0', '1.5', '-0.2', 'abc', '80']) {
    assert.throws(() => calcularLimites(host, { PHATI_TESTES_FRACAO_CPU: ruim }), /PHATI_TESTES_FRACAO_CPU aceita/, `aceitou ${ruim}`);
  }
});

test('cota que o arredondamento zera ou infla é recusada; fração que cabe passa (núcleos injetados)', () => {
  const host = { nproc: 4, memTotalMb: 8000, cpuMaxCores: null };
  // 4 × 0,001 = 0,004 núcleo: arredonda para zero (cotaPct 0), recusado.
  assert.throws(() => calcularLimites(host, { PHATI_TESTES_FRACAO_CPU: '0.001' }), /não representável em centésimos/);
  // 4 × 0,00373 = 0,01492 núcleo: arredonda para 0,01, aumento de ~33%, recusado em vez de crescer em silêncio.
  assert.throws(() => calcularLimites(host, { PHATI_TESTES_FRACAO_CPU: '0.00373' }), /não representável em centésimos/);
  assert.equal(calcularLimites(host, { PHATI_TESTES_FRACAO_CPU: '0.01' }).cotaPct, 4);
});

test('cota NaN (cpu.max injetado como NaN) é recusada, não passa pela checagem de cota mínima', () => {
  // Math.min(4, NaN) = NaN: cotaPct NaN. Com `!(x >= 1)` NaN era recusado; a forma `Number.isNaN(x) || x < 1` precisa manter isso.
  const host = { nproc: 4, memTotalMb: 8000, cpuMaxCores: NaN };
  assert.throws(() => calcularLimites(host, {}), /não representável em centésimos/);
  assert.throws(() => calcularLimites(host, { PHATI_TESTES_FRACAO_CPU: '0.5' }), /não representável em centésimos/);
});

test('sobrescrita de memória respeita o orçamento; timeout é validado', () => {
  // Host de 8000 MB, 2 vagas: orçamento 6400, parte por corrida 3200, banco 800, sobra 2400 para o pytest.
  const host = { nproc: 4, memTotalMb: 8000, cpuMaxCores: null };
  assert.equal(calcularLimites(host, { PHATI_TESTES_MEM_MB: '2048', PHATI_TESTES_TIMEOUT_SEG: '60' }).memoriaMb, 2048);
  assert.throws(() => calcularLimites(host, { PHATI_TESTES_MEM_MB: '0' }), /aceita só inteiro positivo/);
  assert.throws(() => calcularLimites(host, { PHATI_TESTES_MEM_MB: '9000' }), /passa da memória do host/);
  assert.throws(() => calcularLimites(host, { PHATI_TESTES_MEM_MB: '2600' }), /passa do orçamento de memória por corrida 3200 MB/);
  assert.throws(() => calcularLimites(host, { PHATI_TESTES_TIMEOUT_SEG: '-5' }), /aceita só inteiro positivo/);
});

test('memória por corrida: host de 24 GB com 2 vagas dá metade; 1 vaga dá o total; sem vaga ou abaixo do piso, recusa', () => {
  const host = { nproc: 4, memTotalMb: 23972, cpuMaxCores: null };
  const duas = calcularLimites(host, { PHATI_TESTES_VAGAS: '2' });
  const uma = calcularLimites(host, { PHATI_TESTES_VAGAS: '1' });
  assert.equal(duas.orcamentoMemoriaMb, Math.floor(uma.orcamentoMemoriaMb / 2), '2 vagas: metade (arredondada para baixo) do orçamento de 1 vaga');
  assert.equal(uma.orcamentoMemoriaMb, uma.orcamentoTotalMb, '1 vaga: a corrida recebe o orçamento total');
  // Soma das corridas simultâneas (2 × parte) nunca passa do orçamento total.
  assert.ok(duas.orcamentoMemoriaMb * duas.vagas <= duas.orcamentoTotalMb);
  // Host de 4 GB com 2 vagas: total 3276, parte 1638, abaixo do piso de 2048 MB: recusa com mensagem clara.
  assert.throws(() => calcularLimites({ nproc: 4, memTotalMb: 4096, cpuMaxCores: null }, {}), /abaixo do piso de 2048 MB: recusado/);
  // Host de 2 GB com 1 vaga: 1638 MB, também abaixo do piso.
  assert.throws(() => calcularLimites({ nproc: 4, memTotalMb: 2048, cpuMaxCores: null }, { PHATI_TESTES_VAGAS: '1' }), /abaixo do piso/);
  // Host de 8 GB com 2 vagas: 3200 MB por corrida, acima do piso; 4 vagas: 1638, recusa.
  assert.equal(calcularLimites({ nproc: 4, memTotalMb: 8192, cpuMaxCores: null }, {}).orcamentoMemoriaMb, 3276);
  assert.throws(() => calcularLimites({ nproc: 4, memTotalMb: 8192, cpuMaxCores: null }, { PHATI_TESTES_VAGAS: '4' }), /abaixo do piso/);
});

test('host sem medição não calcula limite', () => {
  assert.throws(() => calcularLimites({ nproc: 0, memTotalMb: 8000 }, {}), /sem núcleos ou memória medidos/);
  assert.throws(() => calcularLimites({ nproc: 4, memTotalMb: undefined }, {}), /sem núcleos ou memória medidos/);
});

test('cpu.max do cgroup: "320000 100000" vira 3,2 núcleos; "max" e arquivo ausente viram null', () => {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-cpumax-'));
  try {
    const com = path.join(pasta, 'cpu.max');
    fs.writeFileSync(com, '320000 100000\n');
    assert.equal(cpuMaxDoUserSlice(com), 3.2);
    fs.writeFileSync(com, 'max 100000\n');
    assert.equal(cpuMaxDoUserSlice(com), null);
    assert.equal(cpuMaxDoUserSlice(path.join(pasta, 'ausente')), null);
    // Caminho infeliz (NaN, zero e negativo): texto que não é número, cota zero ou período negativo viram null.
    for (const ruim of ['abc 100000', '0 100000', '320000 -1', '320000 abc']) {
      fs.writeFileSync(com, `${ruim}\n`);
      assert.equal(cpuMaxDoUserSlice(com), null, ruim);
    }
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('saída para shell traz as variáveis que o lib.sh e o runner leem', () => {
  const texto = paraShell(calcularLimites({ nproc: 4, memTotalMb: 23972, cpuMaxCores: 3.2 }, {}));
  for (const nome of [
    'PHATI_LIMITE_CPUS=1.28',
    'PHATI_LIMITE_CPU_QUOTA_PCT=128',
    'PHATI_LIMITE_CPUS_TOTAL=2.56',
    'PHATI_LIMITE_CPU_QUOTA_TOTAL_PCT=256',
    'PHATI_LIMITE_VAGAS=2',
    'PHATI_LIMITE_ESPERA_SEG=1800',
    'PHATI_LIMITE_XDIST=1',
    'PHATI_LIMITE_PESO_CPU=20',
    'PHATI_LIMITE_CPU_SHARES=128',
    'PHATI_LIMITE_ORCAMENTO_MEM_MB=9588',
    'PHATI_LIMITE_MEM_MB=7191',
    'PHATI_LIMITE_BANCO_MEM_MB=2397',
    'PHATI_LIMITE_TIMEOUT_SEG=1800',
    'PHATI_LIMITE_BANCO_CPUS=1',
    'PHATI_LIMITE_NPROC=4',
  ]) {
    assert.ok(texto.split('\n').includes(nome), `falta ${nome}`);
  }
});

test('guarda de carga: acima de 70% dos núcleos recusa, no limite e abaixo passa', () => {
  const msg = recusaCarga(3.1, 4);
  assert.match(msg, /acima de 70% dos 4 núcleos/);
  assert.equal(recusaCarga(2.8, 4), null, 'no limite exato não recusa');
  assert.equal(recusaCarga(2.7, 4), null);
});

test('guarda de carga via CLI: PHATI_CARGA_LOAD1 fixa a carga (abaixo passa, acima recusa rc 3, inválido recusa)', () => {
  const com = (valor) => spawnSync(process.execPath, [LIMITES, '--guarda'], { encoding: 'utf8', env: { ...process.env, PHATI_CARGA_LOAD1: valor } });
  const baixa = com('0');
  assert.equal(baixa.status, 0, baixa.stderr);
  assert.match(baixa.stdout, /carga dentro do limite/);
  const alta = com('99');
  assert.equal(alta.status, 3);
  assert.match(alta.stderr, /RECUSADO: carga de 1 min 99\.00/);
  const invalida = com('abc');
  assert.equal(invalida.status, 3, 'valor inválido fecha a guarda, não cai na carga real');
  assert.match(invalida.stderr, /RECUSADO: carga de 1 min NaN/);
});

test('guarda de carga: PHATI_CARGA_LOAD1 vazia, negativa, Infinity ou não numérica recusa (rc 3); "0" passa', () => {
  const com = (valor) => spawnSync(process.execPath, [LIMITES, '--guarda'], { encoding: 'utf8', env: { ...process.env, PHATI_CARGA_LOAD1: valor } });
  assert.equal(com('0').status, 0, 'o zero é carga válida');
  for (const ruim of ['', '   ', '-1', 'Infinity', 'abc']) {
    const r = com(ruim);
    assert.equal(r.status, 3, `aceitou ${JSON.stringify(ruim)}`);
    assert.match(r.stderr, /RECUSADO: carga de 1 min NaN/);
  }
});

test('limitesDoHost usa o cpu.max de um caminho dado; CLI imprime atribuições com rc 0 e rejeita fração inválida', () => {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-limites-'));
  try {
    const com = path.join(pasta, 'cpu.max');
    fs.writeFileSync(com, '200000 100000\n');
    // nproc injetado (4): o resultado não depende dos núcleos da máquina que roda o teste.
    assert.equal(limitesDoHost({}, com, 4).cpuBase, 2);
    assert.equal(limitesDoHost({}, com, 4).cpus, 1.6);
    assert.equal(limitesDoHost({}, com, 1).cpuBase, 1, 'nproc 1 vence a cota de 2 núcleos');
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
  const r = spawnSync('node', [LIMITES], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^PHATI_LIMITE_CPU_QUOTA_PCT=\d+$/m);
  const ruim = spawnSync('node', [LIMITES], { encoding: 'utf8', env: { PATH: process.env.PATH, PHATI_TESTES_FRACAO_CPU: 'x' } });
  assert.equal(ruim.status, 1);
  assert.match(ruim.stderr, /PHATI_TESTES_FRACAO_CPU aceita fração/);
});

// --- scripts temporários para o lib.sh (sem interpolar caminho em `bash -c`) ---

// Escreve um script 0700 que carrega a lib recebida como primeiro parâmetro e roda o corpo com os demais parâmetros.
// O caminho da lib nunca entra no texto do comando: vai como argumento posicional.
function escreverScript(pasta, corpo) {
  const dir = fs.mkdtempSync(path.join(pasta, 'script-'));
  const script = path.join(dir, 'roda.sh');
  fs.writeFileSync(script, `#!/usr/bin/env bash\nset -euo pipefail\nsource "$1"\nshift\n${corpo}\n`, { mode: 0o700 });
  return { script, dir };
}

// Roda o corpo com a lib carregada e devolve o resultado; apaga o script ao sair.
function rodarComLib(pasta, corpo, args, env) {
  const { script, dir } = escreverScript(pasta, corpo);
  try {
    return spawnSync('bash', [script, LIB, ...args], { encoding: 'utf8', env });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function comPasta(fn) {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-lib-'));
  try {
    return fn(pasta);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
}

// --- docker falso: tabela de contêineres "id|rótulo|prazo" (rótulo "phati.teste=<pid>" ou "-" sem a label) ---

function fingirDocker(pasta, contêineres) {
  const tabela = path.join(pasta, 'tabela');
  fs.writeFileSync(tabela, contêineres.map((c) => `${c.id}|${c.rotulo}|${c.prazo ?? '0'}`).join('\n') + '\n');
  const log = path.join(pasta, 'log');
  fs.writeFileSync(log, '');
  const docker = path.join(pasta, 'docker');
  fs.writeFileSync(
    docker,
    `#!/usr/bin/env bash
case "$1" in
  ps)
    filtro=""
    for a in "$@"; do case "$a" in label=*) filtro="\${a#label=}";; esac; done
    while IFS='|' read -r id rotulo prazo; do
      [[ -n "$id" ]] || continue
      if [[ "$filtro" == *=* ]]; then [[ "$rotulo" == "$filtro" ]] || continue
      else [[ "$rotulo" == "$filtro="* ]] || continue; fi
      echo "$id"
    done <"$FAKE_TABELA"
    ;;
  inspect)
    while IFS='|' read -r id rotulo prazo; do
      [[ "$id" == "$4" ]] || continue
      if [[ "$rotulo" == -* ]]; then echo '<no value>|<no value>'; else echo "\${rotulo#phati.teste=}|$prazo"; fi
    done <"$FAKE_TABELA"
    ;;
  rm) echo "docker rm $3" >>"$FAKE_LOG" ;;
esac
exit 0
`,
  );
  fs.chmodSync(docker, 0o755);
  return { log, tabela };
}

function ambienteFalso(pasta, extra = {}) {
  return { ...process.env, PATH: `${pasta}:${process.env.PATH}`, FAKE_TABELA: path.join(pasta, 'tabela'), FAKE_LOG: path.join(pasta, 'log'), ...extra };
}

function lerLog(log) {
  return fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
}

// --- remoção por label (lib.sh) ---

test('remover_por_label remove só a label da corrida; contêiner sem a label (phati-app) fica', () => {
  comPasta((pasta) => {
    const { log } = fingirDocker(pasta, [
      { id: 'a1', rotulo: 'phati.teste=77' },
      { id: 'a2', rotulo: 'phati.teste=77' },
      { id: 'b1', rotulo: 'phati.teste=88' },
      { id: 'c1', rotulo: '-' },
    ]);
    const r = rodarComLib(pasta, 'remover_por_label "$1"; echo CONTINUOU', ['77'], ambienteFalso(pasta));
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /CONTINUOU/);
    assert.deepEqual(lerLog(log), ['docker rm a1', 'docker rm a2']);
  });
});

test('remover_por_label sem contêiner da corrida não remove nada e não derruba o script', () => {
  comPasta((pasta) => {
    const { log } = fingirDocker(pasta, [{ id: 'b1', rotulo: 'phati.teste=88' }]);
    const r = rodarComLib(pasta, 'set -euo pipefail; remover_por_label "$1"; echo CONTINUOU', ['99'], ambienteFalso(pasta));
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /CONTINUOU/);
    assert.deepEqual(lerLog(log), []);
  });
});

// --- reaper por prazo da própria corrida (lib.sh) ---

// Pid de um processo que já morreu: a corrida dele está abandonada por definição.
function pidMorto() {
  // Script pelo stdin (`bash -s`), sem `bash -c`: o `$$` é o pid do próprio bash, que já saiu.
  return Number(spawnSync('bash', ['-s'], { input: 'echo $$\n', encoding: 'utf8' }).stdout.trim());
}

test('reaper: corrida ativa com prazo futuro é preservada; abandonada (pid morto) ou com prazo vencido é removida', () => {
  comPasta((pasta) => {
    const futuro = Math.floor(Date.now() / 1000) + 3600;
    const passado = 1000;
    const { log } = fingirDocker(pasta, [
      { id: 'ativa_futura', rotulo: `phati.teste=${process.pid}`, prazo: futuro },
      { id: 'ativa_vencida', rotulo: `phati.teste=${process.pid}`, prazo: passado },
      { id: 'morta_futura', rotulo: `phati.teste=${pidMorto()}`, prazo: futuro },
      { id: 'sem_labels', rotulo: '-', prazo: passado },
    ]);
    const r = rodarComLib(pasta, 'set -euo pipefail; reaper_contineres; echo CONTINUOU', [], ambienteFalso(pasta));
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /CONTINUOU/);
    assert.deepEqual(lerLog(log), ['docker rm ativa_vencida', 'docker rm morta_futura']);
  });
});

test('reaper não depende do timeout da corrida atual: sem argumento, decide por cada prazo gravado', () => {
  comPasta((pasta) => {
    const { log } = fingirDocker(pasta, [{ id: 'antiga_mas_viva', rotulo: `phati.teste=${process.pid}`, prazo: Math.floor(Date.now() / 1000) + 60 }]);
    const r = rodarComLib(pasta, 'reaper_contineres', [], ambienteFalso(pasta));
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(lerLog(log), []);
  });
});

// --- inteiro do ambiente: teto de 1e9 e número seguro (limites.js) ---

test('inteiro do ambiente: acima do teto de 1e9 ou fora de Number.MAX_SAFE_INTEGER é recusado; no teto passa', () => {
  const host = { nproc: 8, memTotalMb: 16000, cpuMaxCores: null };
  for (const ruim of ['1000000001', '9007199254740993']) {
    assert.throws(() => calcularLimites(host, { PHATI_TESTES_TIMEOUT_SEG: ruim }), /PHATI_TESTES_TIMEOUT_SEG aceita só inteiro positivo/, `aceitou ${ruim}`);
  }
  assert.equal(calcularLimites(host, { PHATI_TESTES_TIMEOUT_SEG: '1000000000' }).timeoutSeg, 1000000000);
});

// --- reaper por EPERM (lib.sh): processo existente que não se consegue sondar não é abandono ---

test('reaper: PID existente sem permissão de sondagem (EPERM) não é abandono; a corrida dele é preservada', () => {
  comPasta((pasta) => {
    const futuro = Math.floor(Date.now() / 1000) + 3600;
    // PID 1 existe (/proc/1) e pertence ao init: um usuário comum recebe EPERM de `kill -0 1`.
    const { log } = fingirDocker(pasta, [{ id: 'dono_vivo', rotulo: 'phati.teste=1', prazo: futuro }]);
    const r = rodarComLib(pasta, 'reaper_contineres; echo CONTINUOU', [], ambienteFalso(pasta));
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /CONTINUOU/);
    assert.deepEqual(lerLog(log), []);
  });
});

// --- tag de imagem e garantir_imagem: hash do contexto que falha não vira tag vazia (lib.sh) ---

test('tag de imagem: hash do contexto que falha sai com erro e não imprime tag; garantir_imagem recusa tag vazia', () => {
  comPasta((pasta) => {
    const r = rodarComLib(pasta, 'RAIZ=/caminho/que/nao/existe\ntag_imagem_runner\necho FIM', [], ambienteFalso(pasta));
    assert.notEqual(r.status, 0, 'a tag saiu mesmo com o hash do contexto falhando');
    assert.doesNotMatch(r.stdout, /phati-teste-turbo-pytest-runner:/);
    assert.doesNotMatch(r.stdout, /FIM/);
    const vazia = rodarComLib(pasta, 'garantir_imagem "" "$1"; echo CONTINUOU', [pasta], ambienteFalso(pasta));
    assert.notEqual(vazia.status, 0, vazia.stderr);
    assert.match(vazia.stderr, /tag de imagem vazia/);
    assert.doesNotMatch(vazia.stdout, /CONTINUOU/);
  });
});

test('tag de imagem: com contexto válido sai no formato nome:hash de 16 caracteres', () => {
  comPasta((pasta) => {
    const r = rodarComLib(pasta, 'tag_imagem_banco', [], ambienteFalso(pasta));
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout.trim(), /^phati-teste-turbo-banco:[0-9a-f]{16}$/);
  });
});

// --- confirmação da limpeza pelo Docker (lib.sh): "removidos" só com o Docker confirmando ---

test('confirmar_limpeza: diz removidos só quando o Docker não lista a corrida; resto na lista ou falha do docker ps é aviso', () => {
  comPasta((pasta) => {
    fingirDocker(pasta, [{ id: 'resto', rotulo: 'phati.teste=77' }]);
    const com = rodarComLib(pasta, 'if confirmar_limpeza "$1"; then echo RC=0; else echo RC=1; fi', ['77'], ambienteFalso(pasta));
    assert.match(com.stderr, /ainda listados pelo Docker: resto/);
    assert.doesNotMatch(com.stderr, /removidos/);
    assert.match(com.stdout, /RC=1/);
  });
  comPasta((pasta) => {
    fingirDocker(pasta, []);
    const sem = rodarComLib(pasta, 'if confirmar_limpeza "$1"; then echo RC=0; else echo RC=1; fi', ['77'], ambienteFalso(pasta));
    assert.match(sem.stderr, /removidos \(Docker confirmou\)/);
    assert.match(sem.stdout, /RC=0/);
  });
  comPasta((pasta) => {
    const docker = path.join(pasta, 'docker');
    fs.writeFileSync(docker, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const falha = rodarComLib(pasta, 'if confirmar_limpeza "$1"; then echo RC=0; else echo RC=1; fi', ['77'], ambienteFalso(pasta));
    assert.match(falha.stderr, /docker ps falhou/);
    assert.doesNotMatch(falha.stderr, /removidos/);
    assert.match(falha.stdout, /RC=1/);
  });
});

// --- heartbeat de fundo (lib.sh, iniciar_heartbeat): sai sozinho quando o pai morre, também por KILL ---

test('heartbeat de fundo: emite com o pai vivo e sai sozinho quando o pai morre por KILL', async () => {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-heartbeat-pai-'));
  const pai = spawn('sleep', ['60']);
  let filho = null;
  let saida = '';
  try {
    const { script } = escreverScript(pasta, 'msg_teste() { echo HB; }\niniciar_heartbeat "$1" msg_teste\necho "HB_PID=$HEARTBEAT_ULTIMO_PID"');
    filho = spawn('bash', [script, LIB, String(pai.pid)], { env: { ...process.env, PHATI_HEARTBEAT_SEG: '1' } });
    filho.stdout.on('data', (parte) => { saida += parte; });
    const fechou = new Promise((resolve) => filho.on('close', resolve));
    assert.ok(await esperar(() => /HB_PID=\d+/.test(saida), 10000), `sem PID do heartbeat: ${saida}`);
    const hb = Number(/HB_PID=(\d+)/.exec(saida)[1]);
    assert.ok(await esperar(() => saida.includes('HB\n'), 5000), 'o heartbeat não emitiu com o pai vivo');
    assert.equal(vivo(hb), true, 'o heartbeat não ficou vivo com o pai vivo');
    pai.kill('SIGKILL');
    assert.ok(await esperar(() => !vivo(hb), 5000), `heartbeat ${hb} sobreviveu à morte do pai`);
    await fechou;
  } finally {
    pai.kill('SIGKILL');
    if (filho && filho.exitCode === null) filho.kill('SIGKILL');
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('heartbeat de fundo: pai já morto ao iniciar não emite linha nenhuma e sai', async () => {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-heartbeat-morto-'));
  let filho = null;
  let saida = '';
  try {
    const { script } = escreverScript(pasta, 'msg_teste() { echo HB; }\niniciar_heartbeat "$1" msg_teste');
    filho = spawn('bash', [script, LIB, String(pidMorto())], { env: { ...process.env, PHATI_HEARTBEAT_SEG: '1' } });
    filho.stdout.on('data', (parte) => { saida += parte; });
    const saiu = await Promise.race([new Promise((resolve) => filho.on('close', () => resolve(true))), dormir(5000).then(() => false)]);
    assert.equal(saiu, true, 'o heartbeat ficou preso com o pai morto');
    assert.doesNotMatch(saida, /HB/);
  } finally {
    if (filho && filho.exitCode === null) filho.kill('SIGKILL');
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

// --- rc final do pytest (lib.sh) ---

test('rc_do_pytest: 124 ou 137 só viram timeout com duração medida ≥ limite; caso contrário o rc passa intacto', () => {
  const casos = [
    // [rc, duração, limite, esperado]
    [124, 60, 60, '124'],
    [137, 61, 60, '124'],
    [137, 5, 60, '137'],
    [1, 1, 60, '1'],
    [0, 1, 60, '0'],
  ];
  for (const [rc, duracao, limite, esperado] of casos) {
    const r = comPasta((pasta) => rodarComLib(pasta, 'rc_do_pytest "$1" "$2" "$3"', [String(rc), String(duracao), String(limite)], process.env));
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), esperado, `rc ${rc}, duração ${duracao}, limite ${limite}`);
  }
});

test('rc_do_pytest: preparação de 70 s seguida de falha do pytest em 1 s, com limite de 60 s, mantém o rc do pytest', () => {
  // Só a duração do próprio `docker run` conta. O tempo total do runner (70 s de preparação) não entra.
  const r = comPasta((pasta) => rodarComLib(pasta, 'rc_do_pytest 1 1 60', [], process.env));
  assert.equal(r.stdout.trim(), '1');
});

// --- heartbeat e build (lib.sh) ---

test('garantir_imagem: tag em cache não builda; tag ausente builda com --cpu-quota e não deixa filho de heartbeat', () => {
  comPasta((pasta) => {
    const docker = path.join(pasta, 'docker');
    fs.writeFileSync(
      docker,
      `#!/usr/bin/env bash
case "$1" in
  image) case " $FAKE_IMAGENS " in *" $3 "*) exit 0 ;; *) exit 1 ;; esac ;;
  build) echo "build $*" >>"$FAKE_LOG" ;;
esac
exit 0
`,
    );
    fs.chmodSync(docker, 0o755);
    const log = path.join(pasta, 'log');
    fs.writeFileSync(log, '');
    const env = { ...ambienteFalso(pasta), FAKE_IMAGENS: 'imagem:em_cache' };
    const emCache = rodarComLib(pasta, 'garantir_imagem "$1" "$2"', ['imagem:em_cache', pasta], env);
    assert.equal(emCache.status, 0, emCache.stderr);
    assert.match(emCache.stderr, /imagem em cache, sem build/);
    assert.deepEqual(lerLog(log), [], 'buildou apesar do cache');
    const jobsArq = path.join(pasta, 'jobs');
    const ausente = rodarComLib(pasta, 'garantir_imagem "$1" "$2"; jobs -p >"$3"; echo FIM', ['imagem:nova', pasta, jobsArq], env);
    assert.equal(ausente.status, 0, ausente.stderr);
    assert.match(ausente.stderr, /AVISO: construindo imagem imagem:nova/);
    assert.match(lerLog(log).join('\n'), /build .*--cpu-quota=50000 .*--tag imagem:nova/);
    // Ao retornar, o heartbeat e o `sleep` dele já foram encerrados e colhidos: nenhum job de fundo sobra no shell.
    assert.equal(fs.readFileSync(jobsArq, 'utf8').trim(), '', 'sobrou job de fundo do heartbeat');
  });
});

test('garantir_imagem: falha de build sai com rc diferente de 0 e não continua', () => {
  comPasta((pasta) => {
    const docker = path.join(pasta, 'docker');
    fs.writeFileSync(docker, '#!/usr/bin/env bash\ncase "$1" in image) exit 1 ;; build) exit 7 ;; esac\n');
    fs.chmodSync(docker, 0o755);
    const r = rodarComLib(pasta, 'garantir_imagem "$1" "$2"; echo CONTINUOU', ['imagem:quebrada', pasta], ambienteFalso(pasta));
    assert.notEqual(r.status, 0, 'falha de build passou como sucesso');
    assert.doesNotMatch(r.stdout, /CONTINUOU/);
  });
});

test('garantir_imagem: o PID do heartbeat sai da variável global após sucesso e após falha, sem job sobrando', () => {
  comPasta((pasta) => {
    const docker = path.join(pasta, 'docker');
    fs.writeFileSync(docker, '#!/bin/sh\ncase "$1" in image) exit 1 ;; build) exit "${FAKE_RC_BUILD:-0}" ;; esac\nexit 0\n', { mode: 0o755 });
    const corpo = 'garantir_imagem "$1" "$2" || echo "RC=$?"; echo "PID=[$HEARTBEAT_IMAGEM_PID]"; jobs -p';
    const ok = rodarComLib(pasta, corpo, ['imagem:ok', pasta], { ...ambienteFalso(pasta), FAKE_RC_BUILD: '0' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /PID=\[\]/, 'o PID do heartbeat ficou na variável depois do sucesso');
    assert.doesNotMatch(ok.stdout, /RC=/);
    assert.doesNotMatch(ok.stdout, /^\d+$/m, 'sobrou job de fundo depois do sucesso');
    const falha = rodarComLib(pasta, corpo, ['imagem:falha', pasta], { ...ambienteFalso(pasta), FAKE_RC_BUILD: '7' });
    assert.equal(falha.status, 0, falha.stderr);
    assert.match(falha.stdout, /RC=7/, 'a falha do build precisa propagar o rc');
    assert.match(falha.stdout, /PID=\[\]/, 'o PID do heartbeat ficou na variável depois da falha');
    assert.doesNotMatch(falha.stdout, /^\d+$/m, 'sobrou job de fundo depois da falha');
  });
});

function vivo(pid) {
  // Zumbi ('Z') conta como morto: já saiu, só não foi colhido pelo pai.
  const stat = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim();
  return stat !== '' && !stat.startsWith('Z');
}

test('limpeza do heartbeat: SIGTERM no meio do build encerra o heartbeat e seus filhos (encerrar_heartbeat_imagem no trap)', async () => {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-heartbeat-'));
  let filho = null;
  try {
    const docker = path.join(pasta, 'docker');
    fs.writeFileSync(docker, '#!/bin/sh\ncase "$1" in image) exit 1 ;; build) sleep 4 ;; esac\nexit 0\n', { mode: 0o755 });
    const { script } = escreverScript(pasta, "trap 'encerrar_heartbeat_imagem; exit 143' TERM\ngarantir_imagem \"$1\" \"$2\"");
    let erro = '';
    filho = spawn('bash', [script, LIB, 'imagem:hb', pasta], { env: ambienteFalso(pasta) });
    filho.stderr.on('data', (parte) => { erro += parte; });
    const saiu = new Promise((resolve) => filho.on('exit', (code) => resolve(code)));
    // O heartbeat sobe antes do build: com dois filhos do shell, os dois existem.
    const filhos = () => spawnSync('pgrep', ['-P', String(filho.pid)], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean).map(Number);
    assert.ok(await esperar(() => filhos().length >= 2, 5000), `heartbeat e build não subiram: ${erro}`);
    const antes = filhos();
    filho.kill('SIGTERM');
    const codigo = await saiu;
    assert.equal(codigo, 143, erro);
    for (const pid of antes) assert.equal(vivo(pid), false, `pid ${pid} sobreviveu ao SIGTERM`);
  } finally {
    if (filho && filho.exitCode === null) filho.kill('SIGKILL');
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('testes-python.sh: limpar chama encerrar_heartbeat_imagem (o heartbeat do build não sobrevive ao trap)', () => {
  const texto = fs.readFileSync(RUNNER, 'utf8');
  const corpo = texto.slice(texto.indexOf('limpar() {'), texto.indexOf('trap limpar EXIT'));
  assert.ok(corpo.length > 0, 'limpar() não achado');
  assert.match(corpo, /encerrar_heartbeat_imagem/);
});

test('hash do contexto muda com conteúdo e inclui .complexipy_cache, mas ignora __pycache__', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-hash-'));
  const scripts = fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-hash-scripts-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.py'), 'x = 1\n');
    fs.mkdirSync(path.join(dir, '__pycache__'));
    fs.writeFileSync(path.join(dir, '__pycache__', 'marcador.txt'), 'v1');
    fs.mkdirSync(path.join(dir, '.complexipy_cache'));
    fs.writeFileSync(path.join(dir, '.complexipy_cache', 'marcador.txt'), 'v1');
    // O script fica fora do diretório hasheado: senão o próprio script mudaria o hash.
    const hash = () => rodarComLib(scripts, 'hash_do_contexto "$1"', [dir], process.env).stdout.trim();
    const h1 = hash();
    assert.match(h1, /^[0-9a-f]{16}$/);
    fs.writeFileSync(path.join(dir, '.complexipy_cache', 'marcador.txt'), 'v2');
    const h2 = hash();
    assert.notEqual(h2, h1, '.complexipy_cache mudou e o hash não');
    fs.writeFileSync(path.join(dir, '__pycache__', 'marcador.txt'), 'v2');
    assert.equal(hash(), h2, '__pycache__ não deveria mudar o hash');
    fs.writeFileSync(path.join(dir, 'a.py'), 'x = 2\n');
    assert.notEqual(hash(), h1, 'conteúdo mudou e o hash não');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(scripts, { recursive: true, force: true });
  }
});

// --- grupo e watchdog (lib.sh) ---

test('encerrar_grupo mata só o grupo dado; o grupo do próprio shell é recusado', async () => {
  const alheio = spawn('sleep', ['60']);
  const grupo = spawn('setsid', ['sleep', '60']);
  try {
    comPasta((pasta) => {
      const r = rodarComLib(
        pasta,
        'encerrar_grupo "$1"; encerrar_grupo "$(ps -o pgid= -p $$ | tr -d " ")"; echo SOBREVIVI',
        [String(grupo.pid)],
        ambienteFalso(pasta),
      );
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /SOBREVIVI/);
    });
    // O filho é colhido pelo Node no loop de eventos: espera o evento exit (kill -0 veria o zumbi).
    const morreu = await esperar(() => grupo.exitCode !== null || grupo.signalCode !== null, 10000);
    assert.ok(morreu, 'o grupo criado com setsid não morreu');
    assert.equal(alheio.exitCode, null, 'processo fora do grupo foi morto');
  } finally {
    alheio.kill('SIGKILL');
    grupo.kill('SIGKILL');
  }
});

test('encerrar_grupo ignora PGID inválido (vazio, zero, um, texto)', () => {
  comPasta((pasta) => {
    for (const valor of ['', '0', '1', 'abc']) {
      const r = rodarComLib(pasta, 'encerrar_grupo "$1"; echo CONTINUOU', [valor], ambienteFalso(pasta));
      assert.equal(r.status, 0, `valor ${JSON.stringify(valor)}: ${r.stderr}`);
      assert.match(r.stdout, /CONTINUOU/);
    }
  });
});

test('watchdog: pai vivo não dispara; pai morto por KILL para a unidade e remove a label da corrida', async () => {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-watchdog-'));
  const { script, dir } = escreverScript(pasta, 'vigiar_pai "$1" phati-testes-python-555.scope 555');
  try {
    const { log } = fingirDocker(pasta, [
      { id: 'da_corrida', rotulo: 'phati.teste=555' },
      { id: 'de_outra', rotulo: 'phati.teste=666' },
      { id: 'sem_label', rotulo: '-' },
    ]);
    const systemctl = path.join(pasta, 'systemctl');
    fs.writeFileSync(systemctl, `#!/usr/bin/env bash\necho "systemctl $*" >>"$FAKE_LOG"\nexit 0\n`);
    fs.chmodSync(systemctl, 0o755);
    const pai = spawn('sleep', ['600'], { stdio: 'ignore' });
    const vigia = spawn('bash', [script, LIB, String(pai.pid)], { env: ambienteFalso(pasta), stdio: 'ignore' });
    try {
      await dormir(3000);
      assert.deepEqual(lerLog(log), [], 'watchdog disparou com o pai vivo');
      pai.kill('SIGKILL');
      const saiu = await esperar(() => vigia.exitCode !== null, 15000);
      assert.ok(saiu, 'watchdog não saiu depois do KILL do pai');
      assert.deepEqual(lerLog(log), ['systemctl --user stop phati-testes-python-555.scope', 'docker rm da_corrida']);
    } finally {
      pai.kill('SIGKILL');
      vigia.kill('SIGKILL');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('watchdog sem unidade (fallback sem systemd): pai morto remove só os contêineres da label, sem systemctl', async () => {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-watchdog-sem-unidade-'));
  const { script, dir } = escreverScript(pasta, 'vigiar_pai "$1" "" 777');
  try {
    const { log } = fingirDocker(pasta, [
      { id: 'da_corrida', rotulo: 'phati.teste=777' },
      { id: 'de_outra', rotulo: 'phati.teste=666' },
    ]);
    const pai = spawn('sleep', ['600'], { stdio: 'ignore' });
    const vigia = spawn('bash', [script, LIB, String(pai.pid)], { env: ambienteFalso(pasta), stdio: 'ignore' });
    try {
      pai.kill('SIGKILL');
      const saiu = await esperar(() => vigia.exitCode !== null, 15000);
      assert.ok(saiu, 'watchdog sem unidade não saiu depois do KILL do pai');
      assert.deepEqual(lerLog(log), ['docker rm da_corrida'], 'sem unidade, deve remover só a label da corrida e não chamar systemctl');
    } finally {
      pai.kill('SIGKILL');
      vigia.kill('SIGKILL');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

// Molde estático: o runner monta o nome da unidade com .scope e o repassa inteiro ao watchdog e ao stop.
test('testes-python.sh: unidade systemd tem sufixo .scope em todo uso (criação, watchdog e parada)', () => {
  const texto = fs.readFileSync(RUNNER, 'utf8');
  assert.match(texto, /UNIDADE_SYSTEMD="phati-testes-python-\$\{PHATI_RUN_ID\}\.scope"/);
  assert.match(texto, /vigiar_pai "\$\$" "\$UNIDADE_SYSTEMD" "\$PHATI_RUN_ID"/);
  assert.match(texto, /--unit="\$UNIDADE_SYSTEMD"/);
  assert.doesNotMatch(texto, /phati-testes-python-\$\{PHATI_RUN_ID\}"/, 'nome de unidade sem .scope');
  assert.match(fs.readFileSync(LIB, 'utf8'), /systemctl --user stop "\$unidade"/);
});

// --- responsividade (função pura) ---

const amostra = (t, extra = {}) => ({ t, emPytest: true, latenciaMs: 5, cpu: 0.9, load: 1.0, ...extra });

test('responsividade: amostras saudáveis passam', () => {
  assert.deepEqual(avaliarResponsividade([amostra(0), amostra(2000), amostra(4000)], 3), []);
});

test('responsividade: sonda de 1 s ou mais reprova', () => {
  assert.match(avaliarResponsividade([amostra(0, { latenciaMs: 1000 })], 3).join(' '), /sonda demorou 1000 ms/);
});

test('responsividade: CPU do pytest acima do teto reprova; o teto é parâmetro', () => {
  assert.match(avaliarResponsividade([amostra(0, { cpu: 1.2 })], 3).join(' '), /CPU do pytest 1\.2 núcleos/);
  assert.deepEqual(avaliarResponsividade([amostra(0, { cpu: 2.5 })], 3, 10000, 2.66), []);
});

test('responsividade: load acima de nproc na fase de build é ignorado', () => {
  const am = [amostra(0, { emPytest: false, load: 3.5 }), amostra(2000, { emPytest: false, load: 3.5 })];
  assert.deepEqual(avaliarResponsividade(am, 3), []);
});

test('responsividade: load acima de nproc por 5 s e depois cai passa; por mais de 10 s reprova', () => {
  const curto = [0, 2000, 4000].map((t) => amostra(t, { load: 3.2 })).concat([amostra(6000, { load: 1 })]);
  assert.deepEqual(avaliarResponsividade(curto, 3), []);
  const longo = [0, 2000, 4000, 6000, 8000, 10000, 12000].map((t) => amostra(t, { load: 3.2 }));
  assert.match(avaliarResponsividade(longo, 3).join(' '), /acima de nproc 3 por mais de 10000 ms/);
});

// --- runner real (integração: systemd-run, docker e banco descartável; lento) ---

// Contêineres da corrida, pelo id dela (o supervisor é o pid do processo filho): nunca pela contagem global.
function contêineresDaCorrida(id) {
  const r = spawnSync('docker', ['ps', '-a', '--filter', `label=phati.teste=${id}`, '--format', '{{.Names}}'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.split('\n').filter(Boolean).sort();
}

// Sem systemd-run --user (fallback do runner) não há unidade a consultar: a checagem fica fora do systemctl.
function systemdDisponivel() {
  return spawnSync('systemd-run', ['--user', '--scope', '--quiet', 'true'], { encoding: 'utf8' }).status === 0;
}

// Unidades (scope) da corrida testada, pelo id dela: a consulta global misturaria corridas de outros processos.
// Falha do systemctl (rc diferente de 0 ou stdout ausente) vira erro com o rc, não um `split` sobre nada.
function unidadesDoRunner(id) {
  if (!systemdDisponivel()) return [];
  const r = spawnSync('systemctl', ['--user', 'list-units', '--all', '--plain', '--no-legend', '--type=scope', `phati-testes-python-${id}.scope`], {
    encoding: 'utf8',
  });
  if (r.error || r.status !== 0 || typeof r.stdout !== 'string') {
    throw new Error(`systemctl --user falhou (rc ${r.status}): ${r.stderr || (r.error && r.error.code) || 'sem saída'}`);
  }
  return r.stdout.split('\n').map((l) => l.trim().split(/\s+/)[0]).filter(Boolean);
}

// Remove os contêineres da corrida pela label, no finally do teste: não depende do trap do runner (morto por KILL).
function removerContineresDaCorrida(id) {
  const r = spawnSync('docker', ['ps', '-aq', '--filter', `label=phati.teste=${id}`], { encoding: 'utf8' });
  for (const conteiner of (r.stdout ?? '').split('\n').filter(Boolean)) spawnSync('docker', ['rm', '-f', conteiner]);
}

function processosPor(padrao) {
  // `pgrep -f` não casa o próprio processo; o padrão é o nome do arquivo sintético do teste.
  const r = spawnSync('pgrep', ['-f', padrao], { encoding: 'utf8' });
  return r.stdout.split('\n').filter(Boolean);
}

// Uma leitura do `docker stats` do contêiner do pytest da corrida (pelo id), em núcleos.
function cpuDoPytest(id) {
  const r = spawnSync('docker', ['stats', '--no-stream', '--format', '{{.Name}} {{.CPUPerc}}'], { encoding: 'utf8' });
  const linha = r.stdout.split('\n').find((l) => l.includes(`pytest-runner-${id}-`));
  if (!linha) return null;
  return Number(linha.split(' ')[1].replace('%', '')) / 100;
}

// Corrida em grupo próprio (detached): ao sair do teste, o grupo inteiro (heartbeat incluído) é encerrado pelo teste.
function executar(args, env) {
  const filho = spawn('bash', [RUNNER, ...args], { cwd: RAIZ, env: { ...process.env, ...env }, detached: true });
  let stdout = '';
  let stderr = '';
  filho.stdout.on('data', (d) => (stdout += d));
  filho.stderr.on('data', (d) => (stderr += d));
  const promessa = new Promise((resolve) => filho.on('close', (rc) => resolve({ rc, stdout, stderr })));
  return { filho, promessa };
}

function encerrarGrupoDoTeste(filho) {
  try {
    process.kill(-filho.pid, 'SIGKILL');
  } catch (error_) {
    // Grupo já encerrado: nada a fazer (o ESRCH é o estado esperado depois de uma corrida normal).
    void error_;
  }
}

// A guarda do runner recusa com carga 1 min acima de 70% dos núcleos: o teste espera a carga cair antes de subir.
async function aguardarCargaBaixa() {
  const limite = 0.7 * os.availableParallelism();
  const ok = await esperar(() => os.loadavg()[0] <= limite, 180000);
  assert.ok(ok, `carga 1 min ${os.loadavg()[0].toFixed(2)} não caiu abaixo de ${limite.toFixed(2)} em 180 s: teste não iniciado`);
}

test('caminho feliz: arquivo pequeno passa sob o limite; o runner imprime limites e mecanismo; rc 0', async () => {
  fs.mkdirSync(PASTA, { recursive: true });
  const arquivo = path.join(PASTA, 'test_pequeno.py');
  fs.writeFileSync(arquivo, 'def test_soma():\n    assert 1 + 1 == 2\n');
  await aguardarCargaBaixa();
  const { filho, promessa } = executar([arquivo], { PHATI_TESTES_LOCAL: '1' });
  try {
    const r = await promessa;
    assert.equal(r.rc, 0, `rc ${r.rc}\n${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /\[testes-python\] limites: cota=\d+(\.\d+)? núcleos/);
    assert.match(r.stdout, /\[testes-python\] mecanismo: (systemd-run --user|docker --cpus)/);
    assert.match(r.stdout, /1 passed/);
    assert.deepEqual(contêineresDaCorrida(filho.pid), [], 'sobrou contêiner com a label da corrida');
    assert.deepEqual(unidadesDoRunner(filho.pid), [], 'sobrou unidade systemd');
  } finally {
    encerrarGrupoDoTeste(filho);
    fs.rmSync(PASTA, { recursive: true, force: true });
  }
});

test('carga: dois laços em paralelo dentro da cota; host responde e o timeout aborta com rc 124 sem órfão', async () => {
  fs.mkdirSync(PASTA, { recursive: true });
  const arquivo = path.join(PASTA, 'test_gasta_cpu.py');
  fs.writeFileSync(arquivo, LACO);
  await aguardarCargaBaixa();
  const { filho, promessa } = executar([arquivo], { PHATI_TESTES_LOCAL: '1', PHATI_TESTES_TIMEOUT_SEG: '15' });
  try {
    const amostras = [];
    const inicio = Date.now();
    let terminou = false;
    promessa.then(() => (terminou = true));
    while (!terminou) {
      // Amostra a cada 2 s; a fase do pytest é o contêiner da PRÓPRIA corrida (filho.pid), não a contagem global.
      const emPytest = contêineresDaCorrida(filho.pid).some((n) => n.includes('pytest-runner'));
      const t0 = Date.now();
      const sonda = spawnSync('timeout', ['5', 'true']);
      const latenciaMs = Date.now() - t0;
      assert.equal(sonda.status, 0, 'sonda concorrente falhou');
      amostras.push({ t: Date.now() - inicio, emPytest, latenciaMs, cpu: emPytest ? cpuDoPytest(filho.pid) : null, load: os.loadavg()[0] });
      await dormir(2000);
    }
    const r = await promessa;
    const naFase = amostras.filter((a) => a.emPytest);
    const pico = Math.max(0, ...naFase.map((a) => a.cpu ?? 0));
    const piorLatencia = Math.max(0, ...naFase.map((a) => a.latenciaMs));
    const picoLoad = Math.max(0, ...naFase.map((a) => a.load));
    // A medida é de um contêiner (um pytest da corrida): a cota a comparar é a da corrida (total ÷ vagas), não a total.
    const cota = limitesDoHost().cpusPorCorrida;
    console.log(`medição carga: cota por corrida=${cota}; amostras na fase do pytest=${naFase.length}; pico CPU somado=${pico} núcleo(s); pior latência da sonda=${piorLatencia} ms; pico load 1 min na fase=${picoLoad}`);
    assert.equal(r.rc, 124, `rc ${r.rc}\n${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /ABORTADO: timeout de 15s estourado/);
    assert.ok(naFase.length > 0, 'nenhuma amostra na fase do pytest (o contêiner da corrida não apareceu)');
    assert.ok(pico > 0, 'não mediu CPU do contêiner (docker stats)');
    assert.ok(pico <= 0.8 * os.availableParallelism() + 0.1, `CPU somada ${pico} acima de 80% de nproc`);
    assert.deepEqual(avaliarResponsividade(amostras, os.availableParallelism(), 10000, cota + 0.1), [], 'responsividade reprovada na fase do pytest');
    assert.deepEqual(unidadesDoRunner(filho.pid), [], 'sobrou unidade systemd após timeout');
    assert.deepEqual(contêineresDaCorrida(filho.pid), [], 'sobrou contêiner com a label da corrida após timeout');
    assert.deepEqual(processosPor('test_gasta_cpu'), [], 'sobrou laço de CPU após timeout');
  } finally {
    encerrarGrupoDoTeste(filho);
    fs.rmSync(PASTA, { recursive: true, force: true });
  }
});

test('pai do runner morto por KILL no meio do teste: nada sobra (unidade, grupo, contêiner pela label)', async () => {
  fs.mkdirSync(PASTA, { recursive: true });
  const arquivo = path.join(PASTA, 'test_dorme.py');
  fs.writeFileSync(arquivo, DORME);
  await aguardarCargaBaixa();
  const { filho, promessa } = executar([arquivo], { PHATI_TESTES_LOCAL: '1', PHATI_TESTES_TIMEOUT_SEG: '120' });
  try {
    // Só conta como subido quando o contêiner da PRÓPRIA corrida existe (o pai sozinho não prova que o pytest começou).
    const subiu = await esperar(() => contêineresDaCorrida(filho.pid).some((n) => n.includes('pytest-runner')), 240000);
    assert.ok(subiu, 'o contêiner do pytest da corrida não subiu antes do KILL');
    filho.kill('SIGKILL');
    // Prazo independente do evento close: o pai morto por KILL pode nunca emitir close com o grupo ainda vivo.
    const fechou = await Promise.race([promessa.then(() => true), dormir(60000).then(() => false)]);
    assert.ok(fechou || filho.exitCode !== null || filho.signalCode !== null, 'o pai não morreu no prazo');
    const limpo = await esperar(
      () => unidadesDoRunner(filho.pid).length === 0 && processosPor('test_dorme').length === 0 && contêineresDaCorrida(filho.pid).length === 0,
      60000,
    );
    assert.ok(limpo, `órfãos após KILL: unidades=${unidadesDoRunner(filho.pid)} processos=${processosPor('test_dorme')} contêineres=${contêineresDaCorrida(filho.pid)}`);
  } finally {
    encerrarGrupoDoTeste(filho);
    // Rede de segurança do próprio teste: se o watchdog falhou, o contêiner da corrida não pode ficar no host.
    removerContineresDaCorrida(filho.pid);
    fs.rmSync(PASTA, { recursive: true, force: true });
  }
});

test('timeout inválido recusa antes de subir o banco', async () => {
  const { promessa } = executar(['--'], { PHATI_TESTES_TIMEOUT_SEG: 'nao' });
  const r = await promessa;
  assert.notEqual(r.rc, 0);
  assert.match(r.stderr, /PHATI_TESTES_TIMEOUT_SEG aceita só inteiro positivo/);
});

// --- vagas (semáforo flock do lib.sh, sem carga): a segunda corrida espera e recusa com rc 5; o lock some com o processo ---
test('vagas: sem vaga livre recusa com rc 5 e mensagem; com a vaga solta (processo morto) adquire de novo', async () => {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-vagas-'));
  // Scripts ficam fora da pasta de vagas, que é contada pelo lib.sh.
  const scripts = fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-vagas-scripts-'));
  let segura = null;
  try {
    const env = { ...process.env, PHATI_TESTES_VAGAS: '1', PHATI_TESTES_ESPERA_SEG: '1', PHATI_TESTES_VAGAS_DIR: pasta };
    // Corrida que segura a única vaga enquanto o processo vive (sleep 3 é só espera, sem carga).
    const { script } = escreverScript(scripts, 'carregar_limites && adquirir_vaga && sleep 3');
    segura = spawn('bash', [script, LIB], { env, stdio: 'ignore' });
    // Registrado já no spawn: se a corrida que segura a vaga sair antes do `await` abaixo, o evento não se perde.
    const saiu = new Promise((resolve) => segura.on('exit', resolve));
    const pronto = () => fs.existsSync(path.join(pasta, '1.lock'));
    const ok = await esperar(pronto, 10000);
    assert.ok(ok, 'lock da vaga não apareceu');
    await dormir(300);
    const recusada = rodarComLib(scripts, 'carregar_limites && adquirir_vaga', [], env);
    assert.equal(recusada.status, 5);
    assert.match(recusada.stderr, /sem vaga por 1s \(1 corridas simultâneas\): recusado/);
    await saiu;
    const livre = rodarComLib(scripts, 'carregar_limites && adquirir_vaga && echo adquiriu', [], env);
    assert.equal(livre.status, 0, livre.stderr);
    assert.match(livre.stdout, /adquiriu/);
  } finally {
    if (segura && segura.exitCode === null) segura.kill();
    fs.rmSync(pasta, { recursive: true, force: true });
    fs.rmSync(scripts, { recursive: true, force: true });
  }
});

// Config das vagas: corridas com a mesma PHATI_TESTES_VAGAS convivem; com outra config ativa na mesma pasta, recusa (rc 5).
test('vagas: duas corridas com a mesma PHATI_TESTES_VAGAS convivem na mesma pasta', async () => {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-vagas-mesma-'));
  const scripts = fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-vagas-mesma-scripts-'));
  let segura = null;
  try {
    const env = { ...process.env, PHATI_TESTES_VAGAS: '2', PHATI_TESTES_ESPERA_SEG: '1', PHATI_TESTES_VAGAS_DIR: pasta };
    const { script } = escreverScript(scripts, 'carregar_limites && adquirir_vaga && sleep 3');
    segura = spawn('bash', [script, LIB], { env, stdio: 'ignore' });
    const ok = await esperar(() => fs.existsSync(path.join(pasta, '1.lock')), 10000);
    assert.ok(ok, 'lock da vaga não apareceu');
    await dormir(300);
    const igual = rodarComLib(scripts, 'carregar_limites && adquirir_vaga && echo adquiriu', [], env);
    assert.equal(igual.status, 0, igual.stderr);
    assert.match(igual.stdout, /adquiriu/);
  } finally {
    if (segura && segura.exitCode === null) segura.kill();
    fs.rmSync(pasta, { recursive: true, force: true });
    fs.rmSync(scripts, { recursive: true, force: true });
  }
});

test('vagas: corrida com outra PHATI_TESTES_VAGAS ativa na mesma pasta é recusada com rc 5 e mensagem; depois que a primeira sai, passa', async () => {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-vagas-cfg-'));
  const scripts = fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-vagas-cfg-scripts-'));
  let segura = null;
  try {
    const envDois = { ...process.env, PHATI_TESTES_VAGAS: '2', PHATI_TESTES_ESPERA_SEG: '1', PHATI_TESTES_VAGAS_DIR: pasta };
    const envQuatro = { ...envDois, PHATI_TESTES_VAGAS: '4' };
    const { script } = escreverScript(scripts, 'carregar_limites && adquirir_vaga && sleep 3');
    segura = spawn('bash', [script, LIB], { env: envDois, stdio: 'ignore' });
    const ok = await esperar(() => fs.existsSync(path.join(pasta, '1.lock')), 10000);
    assert.ok(ok, 'lock da vaga não apareceu');
    await dormir(300);
    const recusada = rodarComLib(scripts, 'carregar_limites && adquirir_vaga && echo adquiriu', [], envQuatro);
    assert.equal(recusada.status, 5, recusada.stderr);
    assert.match(recusada.stderr, /vagas incompatíveis: corrida ativa com PHATI_TESTES_VAGAS=2 e esta pede 4: recusado/);
    assert.doesNotMatch(recusada.stdout, /adquiriu/);
    await new Promise((resolve) => segura.on('exit', resolve));
    const depois = rodarComLib(scripts, 'carregar_limites && adquirir_vaga && echo adquiriu', [], envQuatro);
    assert.equal(depois.status, 0, depois.stderr);
    assert.match(depois.stdout, /adquiriu/);
  } finally {
    if (segura && segura.exitCode === null) segura.kill();
    fs.rmSync(pasta, { recursive: true, force: true });
    fs.rmSync(scripts, { recursive: true, force: true });
  }
});

test('vagas: PHATI_TESTES_VAGAS inválida recusa no lib.sh antes de adquirir', () => {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-vagas-ruim-'));
  // Scripts em pasta separada: a pasta de vagas tem de continuar vazia (o teste confere).
  const scripts = fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-vagas-ruim-scripts-'));
  try {
    const r = rodarComLib(scripts, 'carregar_limites && adquirir_vaga', [], {
      ...process.env,
      PHATI_TESTES_VAGAS: '0',
      PHATI_TESTES_VAGAS_DIR: pasta,
    });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /PHATI_TESTES_VAGAS aceita só inteiro positivo/);
    assert.equal(fs.readdirSync(pasta).length, 0, 'não deveria criar lock');
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
    fs.rmSync(scripts, { recursive: true, force: true });
  }
});

// Ambiente sem os PHATI_LIMITE_* (o do processo de teste pode trazê-los); os testes abaixo decidem o que carregar.
// O extra entra depois da limpeza: quem passa PHATI_LIMITE_* de propósito (ex.: teste do lib.sh) não o perde.
function semLimites(extra = {}) {
  const env = { ...process.env };
  for (const nome of Object.keys(env)) if (nome.startsWith('PHATI_LIMITE_')) delete env[nome];
  return { ...env, ...extra };
}

test('carregar_limites: o source da lib não calcula os limites; só a função os carrega', () => {
  comPasta((pasta) => {
    const r = rodarComLib(pasta, 'echo "antes=${PHATI_LIMITE_VAGAS:-vazio}"; carregar_limites; echo "depois=${PHATI_LIMITE_VAGAS:-vazio}"', [], semLimites());
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /antes=vazio/);
    assert.match(r.stdout, /depois=\d+/);
  });
});

// --- herança dos limites: fora da unidade calcula e exporta; dentro da unidade só confere o que o supervisor repassou ---
// Ambiente da lib: sem PHATI_LIMITE_* herdados, sem marca de unidade e sem a lista; `dentro` liga a marca da unidade.
function ambienteDaLib(extra = {}, dentro = false) {
  const env = semLimites({});
  delete env.PHATI_DENTRO_UNIDADE;
  delete env.PHATI_LIMITES_NOMES;
  return { ...env, ...(dentro ? { PHATI_DENTRO_UNIDADE: '1' } : {}), ...extra };
}

// Limites calculados pelo próprio limites.js (nome=valor), como o supervisor os exporta.
function limitesHerdados() {
  const herdados = {};
  for (const linha of paraShell(limitesDoHost()).split('\n')) {
    const i = linha.indexOf('=');
    herdados[linha.slice(0, i)] = linha.slice(i + 1);
  }
  return herdados;
}

// `node` falso no PATH: registra cada chamada no log (o teste confere que o corpo dentro da unidade não o chama).
function stubNode(pasta) {
  const bin = fs.mkdtempSync(path.join(pasta, 'bin-'));
  const log = path.join(pasta, 'node.log');
  fs.writeFileSync(path.join(bin, 'node'), '#!/usr/bin/env bash\necho chamou >>"$NODE_LOG"\nexit 0\n', { mode: 0o700 });
  return { bin, log };
}

test('carregar_limites fora da unidade exporta os PHATI_LIMITE_* (processo filho enxerga) e grava a lista de nomes', () => {
  comPasta((pasta) => {
    const r = rodarComLib(pasta, 'carregar_limites && printenv PHATI_LIMITE_VAGAS PHATI_LIMITES_NOMES', [], ambienteDaLib({ PHATI_TESTES_VAGAS: '1' }));
    assert.equal(r.status, 0, r.stderr);
    const [vagas, nomes] = r.stdout.trim().split('\n');
    assert.match(vagas, /^\d+$/);
    assert.ok(nomes.split(' ').includes('PHATI_LIMITE_VAGAS') && nomes.split(' ').includes('PHATI_LIMITE_CPUS'), `lista sem os nomes: ${nomes}`);
  });
});

test('dentro da unidade: carregar_limites não chama node e preserva os valores herdados', () => {
  comPasta((pasta) => {
    const stub = stubNode(pasta);
    const herdados = limitesHerdados();
    const env = ambienteDaLib({ ...herdados, PATH: `${stub.bin}:${process.env.PATH}`, NODE_LOG: stub.log, PHATI_LIMITES_NOMES: Object.keys(herdados).join(' ') }, true);
    const r = rodarComLib(pasta, 'carregar_limites && printenv PHATI_LIMITE_VAGAS PHATI_LIMITE_CPUS', [], env);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.stdout.trim().split('\n'), [herdados.PHATI_LIMITE_VAGAS, herdados.PHATI_LIMITE_CPUS]);
    assert.equal(fs.existsSync(stub.log), false, 'chamou node dentro da unidade');
  });
});

test('dentro da unidade com variável herdada ausente: falha com o nome dela, rc diferente de 0 e sem node', () => {
  comPasta((pasta) => {
    const stub = stubNode(pasta);
    const herdados = limitesHerdados();
    delete herdados.PHATI_LIMITE_VAGAS;
    const env = ambienteDaLib({ ...herdados, PATH: `${stub.bin}:${process.env.PATH}`, NODE_LOG: stub.log, PHATI_LIMITES_NOMES: 'PHATI_LIMITE_CPUS PHATI_LIMITE_VAGAS' }, true);
    const r = rodarComLib(pasta, 'carregar_limites', [], env);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /PHATI_LIMITE_VAGAS ausente \(herança do supervisor quebrada\)/);
    assert.equal(fs.existsSync(stub.log), false, 'chamou node dentro da unidade');
  });
});

test('dentro da unidade sem a lista de nomes (supervisor não repassou): falha com mensagem clara', () => {
  comPasta((pasta) => {
    const r = rodarComLib(pasta, 'carregar_limites', [], ambienteDaLib({ ...limitesHerdados() }, true));
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /PHATI_LIMITES_NOMES ausente/);
  });
});

test('molde estático: a unidade herda o ambiente do supervisor (sem clearenv) e os limites são carregados antes dela', () => {
  const texto = fs.readFileSync(RUNNER, 'utf8');
  const lib = fs.readFileSync(LIB, 'utf8');
  assert.match(texto, /setsid env PHATI_DENTRO_UNIDADE=1 /);
  assert.doesNotMatch(texto, /--clearenv|env -i\b/, 'a unidade não pode começar com ambiente vazio');
  assert.ok(texto.indexOf('carregar_limites || exit 1') < texto.indexOf('systemd-run --user --scope --quiet --unit'), 'limites precisam ser calculados antes da unidade');
  assert.match(lib, /set -a\n\s+eval "\$limites_sh"\n\s+set \+a/, 'o eval dos limites precisa exportar');
  assert.match(lib, /export PHATI_LIMITES_NOMES/);
});

test('adquirir_vaga sem carregar_limites recusa com mensagem clara e não cria lock', () => {
  comPasta((pasta) => {
    const vagas = path.join(pasta, 'vagas');
    const r = rodarComLib(pasta, 'adquirir_vaga', [], semLimites({ PHATI_TESTES_VAGAS_DIR: vagas }));
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /carregar_limites antes de adquirir_vaga/);
    assert.equal(fs.existsSync(vagas) ? fs.readdirSync(vagas).length : 0, 0, 'criou lock sem limites');
  });
});

test('prazo_da_corrida grava agora + timeout + 300 s, o prazo que o reaper compara', () => {
  comPasta((pasta) => {
    const antes = Math.floor(Date.now() / 1000);
    // carregar_limites deriva PHATI_LIMITE_TIMEOUT_SEG de PHATI_TESTES_TIMEOUT_SEG (limites.js): valor controlado, prazo previsível.
    const r = rodarComLib(pasta, 'carregar_limites && prazo_da_corrida', [], semLimites({ PHATI_TESTES_TIMEOUT_SEG: '100' }));
    assert.equal(r.status, 0, r.stderr);
    const prazo = Number(r.stdout.trim());
    assert.ok(prazo >= antes + 400 && prazo <= antes + 410, `prazo fora da faixa: ${prazo}`);
  });
});

test('prazo_da_corrida sem carregar_limites falha com mensagem clara (sem prazo vazio)', () => {
  comPasta((pasta) => {
    const r = rodarComLib(pasta, 'prazo_da_corrida', [], semLimites());
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /carregar_limites antes de prazo_da_corrida/);
  });
});

test('supervisor morto por KILL com build e heartbeat em segundo plano libera a vaga para outra corrida', async () => {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-vaga-kill-'));
  const vagas = path.join(pasta, 'vagas');
  const log = path.join(pasta, 'log');
  let supervisor = null;
  try {
    fs.mkdirSync(vagas);
    fs.writeFileSync(log, '');
    // Docker falso: a tag nunca está em cache e o build fica parado (sleep 60), como um build longo.
    const docker = path.join(pasta, 'docker');
    fs.writeFileSync(docker, '#!/usr/bin/env bash\ncase "$1" in\n  image) exit 1 ;;\n  build) echo build >>"$FAKE_LOG"; sleep 60 ;;\nesac\nexit 0\n');
    fs.chmodSync(docker, 0o755);
    const env = ambienteFalso(pasta, { PHATI_TESTES_VAGAS: '1', PHATI_TESTES_ESPERA_SEG: '1', PHATI_TESTES_VAGAS_DIR: vagas });
    // Grupo próprio (detached): ao fim, o grupo inteiro (supervisor, heartbeat, build) é encerrado.
    const { script } = escreverScript(pasta, 'carregar_limites && adquirir_vaga && garantir_imagem "$1" "$2"; echo CONTINUOU');
    supervisor = spawn('bash', [script, LIB, 'imagem:vaga', pasta], { env, detached: true, stdio: 'ignore' });
    const construindo = await esperar(() => fs.readFileSync(log, 'utf8').includes('build'), 10000);
    assert.ok(construindo, 'o build não começou');
    process.kill(supervisor.pid, 'SIGKILL');
    await new Promise((resolve) => supervisor.on('exit', resolve));
    // Sem o fechamento do fd nos filhos, o heartbeat e o build seguram o flock e a vaga não volta.
    const livre = rodarComLib(pasta, 'carregar_limites && adquirir_vaga && echo adquiriu', [], env);
    assert.equal(livre.status, 0, livre.stderr);
    assert.match(livre.stdout, /adquiriu/);
  } finally {
    if (supervisor) {
      try { process.kill(-supervisor.pid, 'SIGKILL'); } catch { /* grupo já encerrado */ }
    }
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('testes-python.sh: carregar_limites logo após o source, e o build do runner antes do banco (o prazo do banco não espera build)', () => {
  const texto = fs.readFileSync(RUNNER, 'utf8');
  const posLib = texto.indexOf('source "$(cd');
  const posCarregar = texto.indexOf('carregar_limites || exit 1');
  const posAdquirir = texto.indexOf('adquirir_vaga || exit $?');
  assert.ok(posLib >= 0 && posCarregar > posLib, 'carregar_limites precisa vir depois do source');
  assert.ok(posAdquirir > posCarregar, 'adquirir_vaga precisa vir depois de carregar_limites');
  const posImagem = texto.indexOf('garantir_imagem "$IMAGEM"');
  const posBanco = texto.indexOf('subir_banco_descartavel pytest');
  assert.ok(posImagem >= 0 && posBanco > posImagem, 'o build da imagem do runner precisa vir antes de subir_banco_descartavel');
});

test('molde estático: testes-python.sh adquire vaga fora da unidade e o comando nunca leva --slice=', () => {
  const texto = fs.readFileSync(RUNNER, 'utf8');
  assert.match(texto, /adquirir_vaga \|\| exit \$\?/);
  assert.match(texto, /--cpus "\$PHATI_LIMITE_CPUS"/);
  assert.doesNotMatch(texto, /--slice=/);
});

test('testes-python.sh: os dois builds ficam antes do scope do systemd; o banco sobe depois, dentro da unidade', () => {
  const texto = fs.readFileSync(RUNNER, 'utf8');
  const posBuildRunner = texto.indexOf('garantir_imagem "$(tag_imagem_runner)"');
  const posBuildBanco = texto.indexOf('garantir_imagem "$(tag_imagem_banco)"');
  const posProbe = texto.indexOf('if systemd-run --user --scope --quiet true');
  const posUnidade = texto.indexOf('systemd-run --user --scope --quiet --unit=');
  const posBancoSobe = texto.indexOf('subir_banco_descartavel pytest');
  // O watchdog sobe antes dos builds (vigia o supervisor também durante o build); o probe do systemd fica junto dele.
  const posVigia = texto.indexOf('vigiar_pai "$$"');
  assert.ok(posBuildRunner > 0 && posBuildBanco > 0 && posProbe > 0 && posUnidade > 0 && posBancoSobe > 0 && posVigia > 0, 'trecho ausente no runner');
  assert.ok(posVigia < posBuildRunner && posProbe < posBuildRunner, 'watchdog depois do build: o supervisor morto no build não seria vigiado');
  assert.ok(posBuildRunner < posUnidade && posBuildBanco < posUnidade, 'build dentro do scope: o RuntimeMaxSec o contaria');
  assert.ok(posUnidade > posProbe && posBancoSobe > posUnidade, 'banco fora da unidade ou antes do scope');
});

test('unidadesDoRunner sem systemd-run (fallback) não consulta o systemctl e devolve lista vazia', () => {
  comPasta((pasta) => {
    const log = path.join(pasta, 'log');
    fs.writeFileSync(path.join(pasta, 'systemctl'), `#!/bin/sh\necho chamou >>"${log}"\nexit 0\n`, { mode: 0o755 });
    const original = process.env.PATH;
    process.env.PATH = pasta;
    try {
      assert.deepEqual(unidadesDoRunner(12345), []);
    } finally {
      process.env.PATH = original;
    }
    assert.equal(fs.existsSync(log), false, 'consultou o systemctl no fallback');
  });
});

test('unidadesDoRunner: systemctl que falha vira erro com o rc, não split sobre stdout ausente', () => {
  comPasta((pasta) => {
    fs.writeFileSync(path.join(pasta, 'systemd-run'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(pasta, 'systemctl'), '#!/bin/sh\necho "falha simulada" >&2\nexit 3\n', { mode: 0o755 });
    const original = process.env.PATH;
    process.env.PATH = pasta;
    try {
      assert.throws(() => unidadesDoRunner(12345), /systemctl --user falhou \(rc 3\): falha simulada/);
    } finally {
      process.env.PATH = original;
    }
  });
});
