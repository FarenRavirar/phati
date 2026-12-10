// Limites de recursos dos testes Python (scripts/turbo/lib.sh e testes-python.sh). Calculados do host, nunca fixos:
// a folga do sistema e do SSH é 25% dos núcleos (mínimo 1) e 25% da memória. Sobrescrita pelo mantenedor com
// PHATI_TESTES_CPUS, PHATI_TESTES_MEM_MB e PHATI_TESTES_TIMEOUT_SEG, validadas aqui (valor inválido recusa, não cai no padrão).
// Uso: `node scripts/turbo/limites.js` imprime atribuições de shell (lidas pelo lib.sh com eval).
const fs = require('node:fs');
const os = require('node:os');

const TIMEOUT_PADRAO_SEG = 1800;

function inteiroPositivo(nome, valor) {
  if (!/^[1-9][0-9]*$/.test(valor)) {
    throw new Error(`${nome} aceita só inteiro positivo: valor recusado (${JSON.stringify(valor)})`);
  }
  return Number(valor);
}

function calcularLimites(host, env = {}) {
  const nproc = host.nproc;
  const memTotalMb = host.memTotalMb;
  if (!(Number.isInteger(nproc) && nproc >= 1) || !(Number.isInteger(memTotalMb) && memTotalMb >= 1)) {
    throw new Error('host sem núcleos ou memória medidos: limites não calculados');
  }
  const folgaCpus = Math.max(1, Math.ceil(nproc * 0.25));
  const cotaCpus = Math.max(1, nproc - folgaCpus);
  const memMaxMb = Math.floor(memTotalMb * 0.75);
  const folgaMemMb = memTotalMb - memMaxMb;

  let cpus = cotaCpus;
  if (env.PHATI_TESTES_CPUS !== undefined) {
    cpus = inteiroPositivo('PHATI_TESTES_CPUS', env.PHATI_TESTES_CPUS);
    if (cpus > nproc) throw new Error(`PHATI_TESTES_CPUS=${cpus} passa do host (${nproc} núcleos): recusado`);
  }
  let memoriaMb = memMaxMb;
  if (env.PHATI_TESTES_MEM_MB !== undefined) {
    memoriaMb = inteiroPositivo('PHATI_TESTES_MEM_MB', env.PHATI_TESTES_MEM_MB);
    if (memoriaMb > memTotalMb) throw new Error(`PHATI_TESTES_MEM_MB=${memoriaMb} passa da memória do host (${memTotalMb} MB): recusado`);
  }
  let timeoutSeg = TIMEOUT_PADRAO_SEG;
  if (env.PHATI_TESTES_TIMEOUT_SEG !== undefined) {
    timeoutSeg = inteiroPositivo('PHATI_TESTES_TIMEOUT_SEG', env.PHATI_TESTES_TIMEOUT_SEG);
  }

  return {
    nproc,
    folgaCpus,
    cpus,
    memTotalMb,
    folgaMemMb,
    memoriaMb,
    timeoutSeg,
    // Banco descartável: leve na maior parte do tempo, então recebe a folga (não a cota) de CPU e memória.
    bancoCpus: folgaCpus,
    bancoMemoriaMb: folgaMemMb,
  };
}

function memoriaDoHost() {
  try {
    const linha = fs.readFileSync('/proc/meminfo', 'utf8').split('\n').find((l) => l.startsWith('MemTotal:'));
    const kb = Number(linha.split(/\s+/)[1]);
    if (Number.isInteger(kb) && kb > 0) return Math.floor(kb / 1024);
  } catch {
    // Sem /proc (outro SO): cai no total informado pelo Node, abaixo.
  }
  return Math.floor(os.totalmem() / (1024 * 1024));
}

function limitesDoHost(env = process.env) {
  return calcularLimites({ nproc: os.availableParallelism(), memTotalMb: memoriaDoHost() }, env);
}

function paraShell(l) {
  return [
    `PHATI_LIMITE_NPROC=${l.nproc}`,
    `PHATI_LIMITE_FOLGA_CPUS=${l.folgaCpus}`,
    `PHATI_LIMITE_CPUS=${l.cpus}`,
    `PHATI_LIMITE_MEM_TOTAL_MB=${l.memTotalMb}`,
    `PHATI_LIMITE_FOLGA_MEM_MB=${l.folgaMemMb}`,
    `PHATI_LIMITE_MEM_MB=${l.memoriaMb}`,
    `PHATI_LIMITE_TIMEOUT_SEG=${l.timeoutSeg}`,
    `PHATI_LIMITE_BANCO_CPUS=${l.bancoCpus}`,
    `PHATI_LIMITE_BANCO_MEM_MB=${l.bancoMemoriaMb}`,
  ].join('\n');
}

// Guarda antes de iniciar: com carga de 1 min acima de 70% dos núcleos, o runner recusa (decisão do mantenedor, após
// a VM travar com testes pesados). Devolve a mensagem, ou null se pode iniciar.
function recusaCarga(load1, nproc) {
  const limite = nproc * 0.7;
  if (!(load1 > limite)) return null;
  return `carga de 1 min ${load1.toFixed(2)} acima de 70% dos ${nproc} núcleos (limite ${limite.toFixed(2)}): testes recusados para preservar o SSH; espere a carga cair`;
}

function cargaDoHost() {
  return Number(fs.readFileSync('/proc/loadavg', 'utf8').split(' ')[0]);
}

// Responsividade durante a fase do pytest (a fase de build não entra). Amostras: { t (ms), emPytest, latenciaMs, cpu
// (núcleos ou null), load (1 min) }. Reprova: sonda de 1 s ou mais; CPU do pytest acima de 1,1 núcleo; load 1 min acima
// de nproc por mais de `janelaMs` seguidos dentro da fase do pytest. Devolve a lista de problemas (vazia = passou).
function avaliarResponsividade(amostras, nproc, janelaMs = 10000) {
  const erros = [];
  let inicioExcesso = null;
  for (const a of amostras) {
    if (!a.emPytest) {
      inicioExcesso = null;
      continue;
    }
    if (a.latenciaMs >= 1000) erros.push(`sonda demorou ${a.latenciaMs} ms em t=${a.t}`);
    if (a.cpu !== null && a.cpu > 1.1) erros.push(`CPU do pytest ${a.cpu} núcleos em t=${a.t}`);
    if (a.load > nproc) {
      if (inicioExcesso === null) inicioExcesso = a.t;
      if (a.t - inicioExcesso > janelaMs) erros.push(`load ${a.load} acima de nproc ${nproc} por mais de ${janelaMs} ms (desde t=${inicioExcesso})`);
    } else {
      inicioExcesso = null;
    }
  }
  return erros;
}

module.exports = { calcularLimites, limitesDoHost, paraShell, recusaCarga, avaliarResponsividade, TIMEOUT_PADRAO_SEG };

if (require.main === module) {
  try {
    if (process.argv.includes('--guarda')) {
      const msg = recusaCarga(cargaDoHost(), os.availableParallelism());
      if (msg) {
        process.stderr.write(`[testes-python] RECUSADO: ${msg}\n`);
        process.exit(3);
      }
      process.stdout.write('guarda: carga dentro do limite\n');
    } else {
      process.stdout.write(`${paraShell(limitesDoHost())}\n`);
    }
  } catch (erro) {
    process.stderr.write(`${erro.message}\n`);
    process.exit(1);
  }
}
