// Limites de recursos dos testes Python (scripts/turbo/lib.sh e testes-python.sh). Calculados do host, nunca fixos.
// Base de CPU = menor entre os núcleos (nproc) e a cota do cgroup do usuário (cpu.max do user.slice). Os testes usam
// FRACAO_CPU (padrão 0,80) dessa base; o paralelismo do pytest (xdist) é o piso da cota.
// Memória: orçamento de testes = 80% do total (reserva de 20% fica fora). Dentro do orçamento, o banco descartável
// recebe 25% e o pytest o resto; a soma banco + pytest nunca passa do orçamento.
// Sobrescrita pelo mantenedor com PHATI_TESTES_FRACAO_CPU, PHATI_TESTES_MEM_MB e PHATI_TESTES_TIMEOUT_SEG; valor inválido
// recusa, não cai no padrão. Uso: `node scripts/turbo/limites.js` imprime atribuições de shell (lidas pelo lib.sh com eval).
const fs = require('node:fs');
const os = require('node:os');

const TIMEOUT_PADRAO_SEG = 1800;
const FRACAO_CPU_PADRAO = '0.80';
const FRACAO_ORCAMENTO_MEM = 0.8;
const FRACAO_BANCO_NO_ORCAMENTO = 0.25;
// Prioridade, não recurso: a unidade e os contêineres ficam abaixo do sistema e do SSH sob contenção (cpu.weight 20 de 100).
const PESO_CPU = 20;
const CPU_SHARES = 128;
const CPU_MAX_USER_SLICE = '/sys/fs/cgroup/user.slice/cpu.max';

function inteiroPositivo(nome, valor) {
  if (!/^[1-9]\d*$/.test(valor)) {
    throw new Error(`${nome} aceita só inteiro positivo: valor recusado (${JSON.stringify(valor)})`);
  }
  return Number(valor);
}

function fracaoValida(valor) {
  if (!/^(0?\.\d+|1(\.0+)?)$/.test(valor) || Number(valor) <= 0) {
    throw new Error(`PHATI_TESTES_FRACAO_CPU aceita fração entre 0 (exclusivo) e 1: valor recusado (${JSON.stringify(valor)})`);
  }
  return Number(valor);
}

// Base de CPU: o menor entre os núcleos e a cota do cgroup (cpu.max "<quota> <periodo>" ou "max" = sem cota).
function baseDeCpu(nproc, cpuMaxCores) {
  if (cpuMaxCores === null || cpuMaxCores === undefined) return nproc;
  return Math.min(nproc, cpuMaxCores);
}

function validarHost(host) {
  const { nproc, memTotalMb } = host;
  if (!(Number.isInteger(nproc) && nproc >= 1) || !(Number.isInteger(memTotalMb) && memTotalMb >= 1)) {
    throw new Error('host sem núcleos ou memória medidos: limites não calculados');
  }
}

// Orçamento de memória: o que os testes podem somar (banco + pytest). A reserva de 20% do host fica fora dele.
function orcamentoDeMemoria(memTotalMb) {
  const orcamentoMb = Math.floor(memTotalMb * FRACAO_ORCAMENTO_MEM);
  const bancoMb = Math.floor(orcamentoMb * FRACAO_BANCO_NO_ORCAMENTO);
  return { orcamentoMb, bancoMb, pytestPadraoMb: orcamentoMb - bancoMb };
}

// Memória do pytest: o padrão é o que sobra do orçamento depois do banco; a sobrescrita é validada contra o orçamento.
function memoriaDoPytest(env, memTotalMb, { orcamentoMb, bancoMb, pytestPadraoMb }) {
  if (env.PHATI_TESTES_MEM_MB === undefined) return pytestPadraoMb;
  const memoriaMb = inteiroPositivo('PHATI_TESTES_MEM_MB', env.PHATI_TESTES_MEM_MB);
  if (memoriaMb > memTotalMb) throw new Error(`PHATI_TESTES_MEM_MB=${memoriaMb} passa da memória do host (${memTotalMb} MB): recusado`);
  if (memoriaMb + bancoMb > orcamentoMb) {
    throw new Error(`PHATI_TESTES_MEM_MB=${memoriaMb} + banco ${bancoMb} MB passa do orçamento de testes ${orcamentoMb} MB (80% do host): recusado`);
  }
  return memoriaMb;
}

function timeoutDoEnv(env) {
  if (env.PHATI_TESTES_TIMEOUT_SEG === undefined) return TIMEOUT_PADRAO_SEG;
  return inteiroPositivo('PHATI_TESTES_TIMEOUT_SEG', env.PHATI_TESTES_TIMEOUT_SEG);
}

function calcularLimites(host, env = {}) {
  validarHost(host);
  const nproc = host.nproc;
  const memTotalMb = host.memTotalMb;
  const base = baseDeCpu(nproc, host.cpuMaxCores);
  const fracao = fracaoValida(env.PHATI_TESTES_FRACAO_CPU ?? FRACAO_CPU_PADRAO);
  const cpus = Math.round(base * fracao * 100) / 100;
  const orcamento = orcamentoDeMemoria(memTotalMb);
  const memoriaMb = memoriaDoPytest(env, memTotalMb, orcamento);
  if (memoriaMb + orcamento.bancoMb > orcamento.orcamentoMb) {
    throw new Error('banco + pytest passam do orçamento de memória: limites inconsistentes');
  }

  return {
    nproc,
    cpuBase: base,
    fracao,
    cpus,
    cotaPct: Math.round(cpus * 100),
    xdist: Math.max(1, Math.floor(cpus)),
    pesoCpu: PESO_CPU,
    cpuShares: CPU_SHARES,
    memTotalMb,
    orcamentoMemoriaMb: orcamento.orcamentoMb,
    folgaMemMb: memTotalMb - orcamento.orcamentoMb,
    memoriaMb,
    timeoutSeg: timeoutDoEnv(env),
    // Banco descartável: leve na maior parte do tempo; ocupa o que sobra do host fora da cota.
    bancoCpus: Math.max(1, Math.floor(nproc - cpus)),
    bancoMemoriaMb: orcamento.bancoMb,
  };
}

function memoriaDoHost() {
  const linha = lerArquivo('/proc/meminfo')?.split('\n').find((l) => l.startsWith('MemTotal:'));
  const kb = linha ? Number(linha.split(/\s+/)[1]) : 0;
  if (Number.isInteger(kb) && kb > 0) return Math.floor(kb / 1024);
  return Math.floor(os.totalmem() / (1024 * 1024));
}

function lerArquivo(caminho) {
  try {
    return fs.readFileSync(caminho, 'utf8');
  } catch (error_) {
    return null;
  }
}

// Lê a cota do cgroup do usuário: "320000 100000" vira 3,2 núcleos; "max ..." ou arquivo ausente vira null (sem cota).
function cpuMaxDoUserSlice(caminho = CPU_MAX_USER_SLICE) {
  const texto = lerArquivo(caminho);
  if (texto === null) return null;
  const [quota, periodo] = texto.trim().split(/\s+/);
  if (quota === 'max' || !(Number(quota) > 0) || !(Number(periodo) > 0)) return null;
  return Number(quota) / Number(periodo);
}

function limitesDoHost(env = process.env, caminhoCpuMax = CPU_MAX_USER_SLICE) {
  return calcularLimites(
    { nproc: os.availableParallelism(), memTotalMb: memoriaDoHost(), cpuMaxCores: cpuMaxDoUserSlice(caminhoCpuMax) },
    env,
  );
}

const CAMPOS_SHELL = [
  ['PHATI_LIMITE_NPROC', 'nproc'],
  ['PHATI_LIMITE_CPU_BASE', 'cpuBase'],
  ['PHATI_LIMITE_FRACAO_CPU', 'fracao'],
  ['PHATI_LIMITE_CPUS', 'cpus'],
  ['PHATI_LIMITE_CPU_QUOTA_PCT', 'cotaPct'],
  ['PHATI_LIMITE_XDIST', 'xdist'],
  ['PHATI_LIMITE_PESO_CPU', 'pesoCpu'],
  ['PHATI_LIMITE_CPU_SHARES', 'cpuShares'],
  ['PHATI_LIMITE_MEM_TOTAL_MB', 'memTotalMb'],
  ['PHATI_LIMITE_ORCAMENTO_MEM_MB', 'orcamentoMemoriaMb'],
  ['PHATI_LIMITE_FOLGA_MEM_MB', 'folgaMemMb'],
  ['PHATI_LIMITE_MEM_MB', 'memoriaMb'],
  ['PHATI_LIMITE_TIMEOUT_SEG', 'timeoutSeg'],
  ['PHATI_LIMITE_BANCO_CPUS', 'bancoCpus'],
  ['PHATI_LIMITE_BANCO_MEM_MB', 'bancoMemoriaMb'],
];

function paraShell(l) {
  return CAMPOS_SHELL.map(([nome, campo]) => `${nome}=${l[campo]}`).join('\n');
}

// Guarda antes de iniciar: com carga de 1 min acima de 70% dos núcleos, o runner recusa (decisão do mantenedor, após
// a VM travar com testes pesados). Devolve a mensagem, ou null se pode iniciar.
function recusaCarga(load1, nproc) {
  const limite = nproc * 0.7;
  if (load1 <= limite) return null;
  return `carga de 1 min ${load1.toFixed(2)} acima de 70% dos ${nproc} núcleos (limite ${limite.toFixed(2)}): testes recusados para preservar o SSH; espere a carga cair`;
}

function cargaDoHost() {
  return Number(fs.readFileSync('/proc/loadavg', 'utf8').split(' ')[0]);
}

// Problemas de uma amostra da fase do pytest: sonda lenta e CPU acima do teto.
function problemasDaAmostra(a, teto) {
  const erros = [];
  if (a.latenciaMs >= 1000) erros.push(`sonda demorou ${a.latenciaMs} ms em t=${a.t}`);
  if (a.cpu !== null && a.cpu > teto) erros.push(`CPU do pytest ${a.cpu} núcleos em t=${a.t} (teto ${teto})`);
  return erros;
}

// Responsividade durante a fase do pytest (a fase de build não entra). Amostras: { t (ms), emPytest, latenciaMs, cpu
// (núcleos ou null), load (1 min) }. Reprova: sonda de 1 s ou mais; CPU do pytest acima de `teto` núcleos; load 1 min
// acima de nproc por mais de `janelaMs` seguidos dentro da fase do pytest. Devolve a lista de problemas (vazia = passou).
function avaliarResponsividade(amostras, nproc, janelaMs = 10000, teto = 1.1) {
  const erros = [];
  let inicioExcesso = null;
  for (const a of amostras) {
    if (!a.emPytest) {
      inicioExcesso = null;
      continue;
    }
    erros.push(...problemasDaAmostra(a, teto));
    if (a.load <= nproc) {
      inicioExcesso = null;
      continue;
    }
    inicioExcesso ??= a.t;
    if (a.t - inicioExcesso > janelaMs) erros.push(`load ${a.load} acima de nproc ${nproc} por mais de ${janelaMs} ms (desde t=${inicioExcesso})`);
  }
  return erros;
}

module.exports = {
  calcularLimites,
  limitesDoHost,
  cpuMaxDoUserSlice,
  paraShell,
  recusaCarga,
  avaliarResponsividade,
  TIMEOUT_PADRAO_SEG,
  FRACAO_CPU_PADRAO,
};

function executarCli(argv) {
  if (argv.includes('--guarda')) {
    const msg = recusaCarga(cargaDoHost(), os.availableParallelism());
    if (msg) {
      process.stderr.write(`[testes-python] RECUSADO: ${msg}\n`);
      return 3;
    }
    process.stdout.write('guarda: carga dentro do limite\n');
    return 0;
  }
  process.stdout.write(`${paraShell(limitesDoHost())}\n`);
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = executarCli(process.argv);
  } catch (error_) {
    process.stderr.write(`${error_.message}\n`);
    process.exitCode = 1;
  }
}
