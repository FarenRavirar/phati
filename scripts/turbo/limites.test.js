// Testes dos limites de recursos e da limpeza do runner de testes Python (scripts/turbo/limites.js, lib.sh e
// testes-python.sh). Os unitários usam docker, systemctl e processos falsos (sem carga). Os de integração sobem o runner
// de verdade (systemd-run --user, docker e banco descartável): são lentos e exigem docker e systemd do usuário.
// Roda com: npm run testes:node -- --filter=@phati/scripts
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { calcularLimites, limitesDoHost, paraShell, recusaCarga, avaliarResponsividade } = require('./limites');

const RAIZ = path.resolve(__dirname, '..', '..');
const RUNNER = path.join(__dirname, 'testes-python.sh');
const LIB = path.join(__dirname, 'lib.sh');
const LIMITES = path.join(__dirname, 'limites.js');
const PASTA = path.join(RAIZ, '.turbo', 'teste-runner-limites');
const LACO = 'def test_gasta_cpu():\n    while True:\n        sum(range(10**5))\n';
const DORME = 'import time\n\ndef test_dorme():\n    time.sleep(600)\n';

// --- cálculo (unitários) ---

test('host de 4 núcleos e 23972 MB: folga de 1 núcleo, cota de 3, memória de 75%', () => {
  const l = calcularLimites({ nproc: 4, memTotalMb: 23972 }, {});
  assert.equal(l.folgaCpus, 1);
  assert.equal(l.cpus, 3);
  assert.equal(l.memoriaMb, 17979);
  assert.equal(l.folgaMemMb, 5993);
  assert.equal(l.timeoutSeg, 1800);
  assert.equal(l.bancoCpus, 1);
});

test('folga de CPU arredonda para cima e nunca fica abaixo de 1 núcleo', () => {
  assert.equal(calcularLimites({ nproc: 6, memTotalMb: 1000 }, {}).cpus, 4);
  assert.equal(calcularLimites({ nproc: 8, memTotalMb: 1000 }, {}).cpus, 6);
  const um = calcularLimites({ nproc: 1, memTotalMb: 1000 }, {});
  assert.equal(um.folgaCpus, 1);
  assert.equal(um.cpus, 1);
});

test('sobrescrita válida do mantenedor vence o cálculo', () => {
  const l = calcularLimites(
    { nproc: 4, memTotalMb: 8000 },
    { PHATI_TESTES_CPUS: '2', PHATI_TESTES_MEM_MB: '4096', PHATI_TESTES_TIMEOUT_SEG: '60' },
  );
  assert.equal(l.cpus, 2);
  assert.equal(l.memoriaMb, 4096);
  assert.equal(l.timeoutSeg, 60);
});

test('sobrescrita inválida é recusada, não cai no padrão', () => {
  const host = { nproc: 4, memTotalMb: 8000 };
  assert.throws(() => calcularLimites(host, { PHATI_TESTES_CPUS: '0' }), /aceita só inteiro positivo/);
  assert.throws(() => calcularLimites(host, { PHATI_TESTES_CPUS: 'abc' }), /aceita só inteiro positivo/);
  assert.throws(() => calcularLimites(host, { PHATI_TESTES_CPUS: '2.5' }), /aceita só inteiro positivo/);
  assert.throws(() => calcularLimites(host, { PHATI_TESTES_TIMEOUT_SEG: '-5' }), /aceita só inteiro positivo/);
});

test('sobrescrita acima do host é recusada (núcleos e memória)', () => {
  const host = { nproc: 4, memTotalMb: 8000 };
  assert.throws(() => calcularLimites(host, { PHATI_TESTES_CPUS: '5' }), /passa do host/);
  assert.throws(() => calcularLimites(host, { PHATI_TESTES_MEM_MB: '9000' }), /passa da memória do host/);
});

test('host sem medição não calcula limite', () => {
  assert.throws(() => calcularLimites({ nproc: 0, memTotalMb: 8000 }, {}), /sem núcleos ou memória medidos/);
  assert.throws(() => calcularLimites({ nproc: 4, memTotalMb: undefined }, {}), /sem núcleos ou memória medidos/);
});

test('guarda de carga: acima de 70% dos núcleos recusa, no limite e abaixo passa', () => {
  const msg = recusaCarga(3.1, 4);
  assert.match(msg, /acima de 70% dos 4 núcleos/);
  assert.equal(recusaCarga(2.8, 4), null, 'no limite exato não recusa');
  assert.equal(recusaCarga(2.7, 4), null);
});

test('saída para shell traz todas as variáveis que o lib.sh e o runner leem', () => {
  const texto = paraShell(calcularLimites({ nproc: 4, memTotalMb: 23972 }, {}));
  for (const nome of [
    'PHATI_LIMITE_CPUS=3',
    'PHATI_LIMITE_MEM_MB=17979',
    'PHATI_LIMITE_TIMEOUT_SEG=1800',
    'PHATI_LIMITE_BANCO_CPUS=1',
    'PHATI_LIMITE_BANCO_MEM_MB=5993',
    'PHATI_LIMITE_NPROC=4',
  ]) {
    assert.ok(texto.split('\n').includes(nome), `falta ${nome}`);
  }
});

test('limitesDoHost lê o host real; a CLI imprime atribuições com rc 0', () => {
  const real = limitesDoHost({});
  assert.ok(real.cpus >= 1 && real.cpus <= real.nproc);
  assert.ok(real.memoriaMb < real.memTotalMb);
  const r = spawnSync('node', [LIMITES], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^PHATI_LIMITE_CPUS=\d+$/m);
});

test('CLI com sobrescrita inválida sai com rc 1 e mensagem', () => {
  const r = spawnSync('node', [LIMITES], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, PHATI_TESTES_CPUS: 'x' },
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /PHATI_TESTES_CPUS aceita só inteiro positivo/);
});

// --- limpeza por label, reaper, grupo e watchdog (lib.sh), com docker, systemctl e processos falsos ---

// Tabela de contêineres: uma linha por contêiner, "id|rótulo|criado" (rótulo "-" = sem a label phati.teste).
// O docker falso entende só o que a lib usa: `ps -aq --filter label=...`, `inspect -f {{.Created}}` e `rm -f`.
function fingirDocker(pasta, contêineres) {
  const tabela = path.join(pasta, 'tabela');
  fs.writeFileSync(tabela, contêineres.map((c) => `${c.id}|${c.rotulo}|${c.criado}`).join('\n') + '\n');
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
    while IFS='|' read -r id rotulo criado; do
      [[ -n "$id" ]] || continue
      if [[ "$filtro" == *=* ]]; then [[ "$rotulo" == "$filtro" ]] || continue
      else [[ "$rotulo" == "$filtro="* ]] || continue; fi
      echo "$id"
    done <"$FAKE_TABELA"
    ;;
  inspect)
    while IFS='|' read -r id rotulo criado; do [[ "$id" == "$4" ]] && echo "$criado"; done <"$FAKE_TABELA"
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

const AGORA = new Date().toISOString();
const ANTIGO = '2020-01-01T00:00:00.000000000Z';

function comPasta(fn) {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-limpeza-'));
  try {
    return fn(pasta);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
}

test('remover_por_label remove só a label da corrida; contêiner sem a label (phati-app) fica', () => {
  comPasta((pasta) => {
    const { log } = fingirDocker(pasta, [
      { id: 'a1', rotulo: 'phati.teste=77', criado: AGORA },
      { id: 'a2', rotulo: 'phati.teste=77', criado: AGORA },
      { id: 'b1', rotulo: 'phati.teste=88', criado: AGORA },
      { id: 'c1', rotulo: '-', criado: ANTIGO },
    ]);
    const r = spawnSync('bash', ['-c', 'source "$1"; remover_por_label 77; echo CONTINUOU', 'bash', LIB], {
      encoding: 'utf8',
      env: ambienteFalso(pasta),
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /CONTINUOU/);
    assert.deepEqual(lerLog(log), ['docker rm a1', 'docker rm a2']);
  });
});

test('remover_por_label sem contêiner da corrida não remove nada e não derruba o script', () => {
  comPasta((pasta) => {
    const { log } = fingirDocker(pasta, [{ id: 'b1', rotulo: 'phati.teste=88', criado: AGORA }]);
    const r = spawnSync('bash', ['-c', 'set -euo pipefail; source "$1"; remover_por_label 99; echo CONTINUOU', 'bash', LIB], {
      encoding: 'utf8',
      env: ambienteFalso(pasta),
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /CONTINUOU/);
    assert.deepEqual(lerLog(log), []);
  });
});

test('reaper remove só os contêineres com a label mais velhos que o limite', () => {
  comPasta((pasta) => {
    const { log } = fingirDocker(pasta, [
      { id: 'velho', rotulo: 'phati.teste=10', criado: ANTIGO },
      { id: 'novo', rotulo: 'phati.teste=11', criado: AGORA },
      { id: 'sem_label', rotulo: '-', criado: ANTIGO },
    ]);
    const r = spawnSync('bash', ['-c', 'set -euo pipefail; source "$1"; reaper_contineres 3600; echo CONTINUOU', 'bash', LIB], {
      encoding: 'utf8',
      env: ambienteFalso(pasta),
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /CONTINUOU/);
    assert.deepEqual(lerLog(log), ['docker rm velho']);
  });
});

test('encerrar_grupo mata só o grupo dado; o grupo do próprio shell é recusado', async () => {
  const alheio = spawn('sleep', ['60']);
  const grupo = spawn('setsid', ['sleep', '60']);
  try {
    comPasta((pasta) => {
      const r = spawnSync('bash', ['-c', 'source "$1"; encerrar_grupo "$2"; encerrar_grupo "$(ps -o pgid= -p $$ | tr -d " ")"; echo SOBREVIVI', 'bash', LIB, String(grupo.pid)], {
        encoding: 'utf8',
        env: ambienteFalso(pasta),
      });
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

test('encerrar_grupo ignora PGID inválido (vazio, zero, texto)', () => {
  comPasta((pasta) => {
    for (const valor of ['', '0', '1', 'abc']) {
      const r = spawnSync('bash', ['-c', 'source "$1"; encerrar_grupo "$2"; echo CONTINUOU', 'bash', LIB, valor], {
        encoding: 'utf8',
        env: ambienteFalso(pasta),
      });
      assert.equal(r.status, 0, `valor ${JSON.stringify(valor)}: ${r.stderr}`);
      assert.match(r.stdout, /CONTINUOU/);
    }
  });
});

test('watchdog: pai vivo não dispara; pai morto por KILL para a unidade e remove a label da corrida', async () => {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-watchdog-'));
  try {
    const { log } = fingirDocker(pasta, [
      { id: 'da_corrida', rotulo: 'phati.teste=555', criado: AGORA },
      { id: 'de_outra', rotulo: 'phati.teste=666', criado: AGORA },
      { id: 'sem_label', rotulo: '-', criado: AGORA },
    ]);
    const systemctl = path.join(pasta, 'systemctl');
    fs.writeFileSync(systemctl, `#!/usr/bin/env bash\necho "systemctl $*" >>"$FAKE_LOG"\nexit 0\n`);
    fs.chmodSync(systemctl, 0o755);
    const pai = spawn('bash', ['-c', 'sleep 600'], { stdio: 'ignore' });
    const vigia = spawn('bash', ['-c', 'source "$1"; vigiar_pai "$2" phati-testes-python-555 555', 'bash', LIB, String(pai.pid)], {
      env: ambienteFalso(pasta),
      stdio: 'ignore',
    });
    try {
      await dormir(3000);
      assert.deepEqual(lerLog(log), [], 'watchdog disparou com o pai vivo');
      pai.kill('SIGKILL');
      const saiu = await esperar(() => vigia.exitCode !== null, 15000);
      assert.ok(saiu, 'watchdog não saiu depois do KILL do pai');
      assert.deepEqual(lerLog(log), ['systemctl --user stop phati-testes-python-555', 'docker rm da_corrida']);
    } finally {
      pai.kill('SIGKILL');
      vigia.kill('SIGKILL');
    }
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

// --- responsividade (função pura) ---

const amostra = (t, extra = {}) => ({ t, emPytest: true, latenciaMs: 5, cpu: 0.9, load: 1.0, ...extra });

test('responsividade: amostras saudáveis passam', () => {
  const am = [amostra(0), amostra(2000), amostra(4000)];
  assert.deepEqual(avaliarResponsividade(am, 3), []);
});

test('responsividade: sonda de 1 s ou mais reprova', () => {
  const erros = avaliarResponsividade([amostra(0, { latenciaMs: 1000 })], 3);
  assert.match(erros.join(' '), /sonda demorou 1000 ms/);
});

test('responsividade: CPU do pytest acima de 1,1 núcleo reprova', () => {
  const erros = avaliarResponsividade([amostra(0, { cpu: 1.2 })], 3);
  assert.match(erros.join(' '), /CPU do pytest 1\.2 núcleos/);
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

// --- cache da imagem por hash do conteúdo (lib.sh) ---

function executarLib(script, args, env) {
  return spawnSync('bash', ['-c', `source "$1"; ${script}`, 'bash', LIB, ...args], { encoding: 'utf8', env });
}

test('hash do contexto muda com o conteúdo e ignora o que o .dockerignore exclui', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-hash-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.py'), 'x = 1\n');
    fs.mkdirSync(path.join(dir, '__pycache__'));
    fs.writeFileSync(path.join(dir, '__pycache__', 'marcador.txt'), 'v1');
    const h1 = executarLib('hash_do_contexto "$2"', [dir], process.env).stdout.trim();
    assert.match(h1, /^[0-9a-f]{16}$/);
    fs.writeFileSync(path.join(dir, '__pycache__', 'marcador.txt'), 'v2');
    assert.equal(executarLib('hash_do_contexto "$2"', [dir], process.env).stdout.trim(), h1, 'bytecode não deveria mudar o hash');
    fs.writeFileSync(path.join(dir, 'a.py'), 'x = 2\n');
    assert.notEqual(executarLib('hash_do_contexto "$2"', [dir], process.env).stdout.trim(), h1, 'conteúdo mudou e o hash não');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('garantir_imagem: tag em cache não builda; tag ausente builda com --cpu-quota', () => {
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
    const emCache = executarLib('garantir_imagem "$2" "$3"', ['imagem:em_cache', pasta], env);
    assert.equal(emCache.status, 0, emCache.stderr);
    assert.match(emCache.stderr, /imagem em cache, sem build/);
    assert.deepEqual(lerLog(log), [], 'buildou apesar do cache');
    const ausente = executarLib('garantir_imagem "$2" "$3"', ['imagem:nova', pasta], env);
    assert.equal(ausente.status, 0, ausente.stderr);
    assert.match(ausente.stderr, /AVISO: construindo imagem imagem:nova/);
    assert.match(lerLog(log).join('\n'), /build .*--cpu-quota=50000 .*--tag imagem:nova/);
  });
});

test('garantir_imagem: falha de build sai com rc diferente de 0 e não fica com heartbeat vivo', () => {
  comPasta((pasta) => {
    const docker = path.join(pasta, 'docker');
    fs.writeFileSync(docker, '#!/usr/bin/env bash\ncase "$1" in image) exit 1 ;; build) exit 7 ;; esac\n');
    fs.chmodSync(docker, 0o755);
    const r = executarLib('garantir_imagem "$2" "$3"; echo CONTINUOU', ['imagem:quebrada', pasta], ambienteFalso(pasta));
    assert.notEqual(r.status, 0, 'falha de build passou como sucesso');
    assert.doesNotMatch(r.stdout, /CONTINUOU/);
  });
});

// --- runner real (integração: systemd-run, docker e banco descartável; lento) ---

function contêineresDaCorrida() {
  const r = spawnSync('docker', ['ps', '-a', '--filter', 'label=phati.teste', '--format', '{{.Names}}'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.split('\n').filter(Boolean).sort();
}

function unidadesDoRunner() {
  const r = spawnSync('systemctl', ['--user', 'list-units', '--all', '--plain', '--no-legend', '--type=scope', 'phati-testes-python-*'], {
    encoding: 'utf8',
  });
  return r.stdout.split('\n').map((l) => l.trim().split(/\s+/)[0]).filter(Boolean);
}

function processosPor(padrao) {
  // `pgrep -f` não casa o próprio processo; o padrão é o nome do arquivo sintético do teste.
  const r = spawnSync('pgrep', ['-f', padrao], { encoding: 'utf8' });
  return r.stdout.split('\n').filter(Boolean);
}

// CPU (em núcleos) de um contêiner do pytest, por uma leitura do `docker stats --no-stream`.
function cpuDoPytest() {
  const r = spawnSync('docker', ['stats', '--no-stream', '--format', '{{.Name}} {{.CPUPerc}}'], { encoding: 'utf8' });
  const linha = r.stdout.split('\n').find((l) => l.includes('phati-teste-turbo-pytest-runner-'));
  if (!linha) return null;
  return Number(linha.split(' ')[1].replace('%', '')) / 100;
}

function executar(args, env) {
  const filho = spawn('bash', [RUNNER, ...args], { cwd: RAIZ, env: { ...process.env, ...env } });
  let stdout = '';
  let stderr = '';
  filho.stdout.on('data', (d) => (stdout += d));
  filho.stderr.on('data', (d) => (stderr += d));
  const promessa = new Promise((resolve) => filho.on('close', (rc) => resolve({ rc, stdout, stderr })));
  return { filho, promessa };
}

const dormir = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function esperar(condicao, limiteMs) {
  const fim = Date.now() + limiteMs;
  while (Date.now() < fim) {
    if (condicao()) return true;
    await dormir(1000);
  }
  return false;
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
  try {
    await aguardarCargaBaixa();
    const antes = contêineresDaCorrida();
    const { promessa } = executar([arquivo], { PHATI_TESTES_LOCAL: '1' });
    const r = await promessa;
    assert.equal(r.rc, 0, `rc ${r.rc}\n${r.stdout}\n${r.stderr}`);
    assert.match(r.stdout, /\[testes-python\] limites: núcleos=\d+ de \d+/);
    assert.match(r.stdout, /\[testes-python\] mecanismo: (systemd-run --user|docker --cpus\/--memory)/);
    assert.match(r.stdout, /1 passed/);
    assert.deepEqual(contêineresDaCorrida(), antes, 'sobrou contêiner com a label da corrida');
    assert.deepEqual(unidadesDoRunner(), [], 'sobrou unidade systemd');
  } finally {
    fs.rmSync(PASTA, { recursive: true, force: true });
  }
});

test('carga: laço de CPU limitado a 1 núcleo, host responde e o timeout aborta com rc 124 sem órfão', async () => {
  fs.mkdirSync(PASTA, { recursive: true });
  const arquivo = path.join(PASTA, 'test_gasta_cpu.py');
  fs.writeFileSync(arquivo, LACO);
  try {
    await aguardarCargaBaixa();
    const antes = contêineresDaCorrida();
    const { promessa } = executar([arquivo], { PHATI_TESTES_LOCAL: '1', PHATI_TESTES_CPUS: '1', PHATI_TESTES_TIMEOUT_SEG: '15' });
    const amostras = [];
    const inicio = Date.now();
    let terminou = false;
    promessa.then(() => (terminou = true));
    while (!terminou) {
      // Amostra a cada 2 s; só a fase do pytest (contêiner da corrida) entra na avaliação. O build fica de fora.
      const emPytest = contêineresDaCorrida().some((n) => n.includes('pytest-runner'));
      const t0 = Date.now();
      const sonda = spawnSync('timeout', ['5', 'true']);
      const latenciaMs = Date.now() - t0;
      assert.equal(sonda.status, 0, 'sonda concorrente falhou');
      amostras.push({ t: Date.now() - inicio, emPytest, latenciaMs, cpu: emPytest ? cpuDoPytest() : null, load: os.loadavg()[0] });
      await dormir(2000);
    }
    const r = await promessa;
    const naFase = amostras.filter((a) => a.emPytest);
    const pico = Math.max(0, ...naFase.map((a) => a.cpu ?? 0));
    const piorLatencia = Math.max(0, ...naFase.map((a) => a.latenciaMs));
    const picoLoad = Math.max(0, ...naFase.map((a) => a.load));
    console.log(`medição carga: amostras na fase do pytest=${naFase.length}; pico CPU do pytest=${pico} núcleo(s); pior latência da sonda=${piorLatencia} ms; pico load 1 min na fase=${picoLoad}`);
    assert.equal(r.rc, 124, `rc ${r.rc}\n${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /ABORTADO: timeout de 15s estourado/);
    assert.ok(naFase.length > 0, 'nenhuma amostra na fase do pytest (o contêiner não apareceu)');
    assert.ok(pico > 0, 'não mediu CPU do contêiner (docker stats)');
    assert.deepEqual(avaliarResponsividade(amostras, os.availableParallelism()), [], 'responsividade reprovada na fase do pytest');
    assert.deepEqual(unidadesDoRunner(), [], 'sobrou unidade systemd após timeout');
    assert.deepEqual(contêineresDaCorrida(), antes, 'sobrou contêiner com a label da corrida após timeout');
    assert.deepEqual(processosPor('test_gasta_cpu'), [], 'sobrou laço de CPU após timeout');
  } finally {
    fs.rmSync(PASTA, { recursive: true, force: true });
  }
});

test('pai do runner morto por KILL no meio do teste: nada sobra (unidade, grupo, contêiner pela label)', async () => {
  fs.mkdirSync(PASTA, { recursive: true });
  const arquivo = path.join(PASTA, 'test_dorme.py');
  fs.writeFileSync(arquivo, DORME);
  try {
    await aguardarCargaBaixa();
    const antes = contêineresDaCorrida();
    const { filho, promessa } = executar([arquivo], { PHATI_TESTES_LOCAL: '1', PHATI_TESTES_CPUS: '1', PHATI_TESTES_TIMEOUT_SEG: '120' });
    // Só conta como subido quando o contêiner da corrida existe (o pai sozinho não prova que o pytest começou).
    const subiu = await esperar(() => contêineresDaCorrida().length > antes.length, 240000);
    assert.ok(subiu, 'o teste que dorme não subiu antes do KILL');
    filho.kill('SIGKILL');
    await promessa;
    const limpo = await esperar(
      () => unidadesDoRunner().length === 0 && processosPor('test_dorme').length === 0 && contêineresDaCorrida().length === antes.length,
      60000,
    );
    assert.ok(limpo, `órfãos após KILL: unidades=${unidadesDoRunner()} processos=${processosPor('test_dorme')} contêineres=${contêineresDaCorrida()}`);
  } finally {
    fs.rmSync(PASTA, { recursive: true, force: true });
  }
});

test('timeout inválido recusa antes de subir o banco', async () => {
  const { promessa } = executar(['--'], { PHATI_TESTES_TIMEOUT_SEG: 'nao' });
  const r = await promessa;
  assert.notEqual(r.rc, 0);
  assert.match(r.stderr, /PHATI_TESTES_TIMEOUT_SEG aceita só inteiro positivo/);
});
