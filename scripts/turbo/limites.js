// Limites de recursos dos testes Python (scripts/turbo/lib.sh e testes-python.sh). Calculados do host, nunca fixos.
// Base de CPU = menor entre os núcleos (nproc) e a cota do cgroup do usuário (cpu.max do user.slice). Os testes usam
// FRACAO_CPU (padrão 0,80) dessa base; o paralelismo do pytest (xdist) é o piso da cota.
// Memória: orçamento de testes = 80% do total (reserva de 20% fica fora); dividido pelas vagas, cada corrida recebe a
// sua parte. Dentro da parte, o banco descartável recebe 25% e o pytest o resto; banco + pytest nunca passa da parte.
// Sobrescrita pelo mantenedor com PHATI_TESTES_FRACAO_CPU, PHATI_TESTES_MEM_MB e PHATI_TESTES_TIMEOUT_SEG; valor inválido
// recusa, não cai no padrão. Uso: `node scripts/turbo/limites.js` imprime atribuições de shell (lidas pelo lib.sh com eval).
const fs = require('node:fs');
const os = require('node:os');

const TIMEOUT_PADRAO_SEG = 1800;
const FRACAO_CPU_PADRAO = '0.80';
const FRACAO_ORCAMENTO_MEM = 0.8;
const FRACAO_BANCO_NO_ORCAMENTO = 0.25;
// Vagas: corridas simultâneas. A cota total (fração da base) é dividida pelas vagas; o semáforo fica no lib.sh (flock).
const VAGAS_PADRAO = 2;
// Piso medido: uma corrida usa ~0,5 GB (monitor); abaixo de 2 GiB por corrida o runner recusa em vez de reduzir em silêncio.
const PISO_MEM_POR_CORRIDA_MB = 2048;
const ESPERA_PADRAO_SEG = 1800;
// Prioridade, não recurso: a unidade e os contêineres ficam abaixo do sistema e do SSH sob contenção (cpu.weight 20 de 100).
const PESO_CPU = 20;
const CPU_SHARES = 128;
const CPU_MAX_USER_SLICE = '/sys/fs/cgroup/user.slice/cpu.max';

// Teto de 1e9 (cerca de 31 anos em segundos): acima disso o prazo e o RuntimeMaxSec do systemd (em microssegundos) não cabem
// com folga. Número acima de Number.MAX_SAFE_INTEGER também não entra: sairia arredondado em silêncio.
const TETO_INTEIRO = 1_000_000_000;
function inteiroPositivo(nome, valor) {
  const numero = Number(valor);
  if (!/^[1-9]\d*$/.test(valor) || !Number.isSafeInteger(numero) || numero > TETO_INTEIRO) {
    throw new Error(`${nome} aceita só inteiro positivo: valor recusado (${JSON.stringify(valor)})`);
  }
  return numero;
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

// Orçamento de memória por corrida: 80% do host (reserva de 20% fora) ÷ vagas. Decisão do agente (regra zero-c, passo 4):
// Decisão: orçamento total ÷ vagas, piso de 2 GiB por corrida · fonte: medição do monitor (~0,5 GB por corrida, pico 4,1 GB
// do sistema) · escalável: mesmo molde para 1 ou N vagas · robusto: soma das corridas ≤ orçamento total, com caso negativo ·
// dinâmico: vem do host medido e de PHATI_TESTES_VAGAS, não de valor fixo.
function orcamentoDeMemoria(memTotalMb, vagas) {
  const orcamentoTotalMb = Math.floor(memTotalMb * FRACAO_ORCAMENTO_MEM);
  const orcamentoMb = Math.floor(orcamentoTotalMb / vagas);
  if (orcamentoMb < PISO_MEM_POR_CORRIDA_MB) {
    throw new Error(`orçamento de memória por corrida ${orcamentoMb} MB (${orcamentoTotalMb} MB de 80% do host ÷ ${vagas} vagas) abaixo do piso de ${PISO_MEM_POR_CORRIDA_MB} MB: recusado; reduza PHATI_TESTES_VAGAS ou use host com mais memória`);
  }
  const bancoMb = Math.floor(orcamentoMb * FRACAO_BANCO_NO_ORCAMENTO);
  return { orcamentoTotalMb, orcamentoMb, bancoMb, pytestPadraoMb: orcamentoMb - bancoMb };
}

// Memória do pytest por corrida: o padrão é o que sobra da parte depois do banco; a sobrescrita é validada contra a parte.
function memoriaDoPytest(env, memTotalMb, { orcamentoMb, bancoMb, pytestPadraoMb }) {
  if (env.PHATI_TESTES_MEM_MB === undefined) return pytestPadraoMb;
  const memoriaMb = inteiroPositivo('PHATI_TESTES_MEM_MB', env.PHATI_TESTES_MEM_MB);
  if (memoriaMb > memTotalMb) throw new Error(`PHATI_TESTES_MEM_MB=${memoriaMb} passa da memória do host (${memTotalMb} MB): recusado`);
  if (memoriaMb + bancoMb > orcamentoMb) {
    throw new Error(`PHATI_TESTES_MEM_MB=${memoriaMb} + banco ${bancoMb} MB passa do orçamento de memória por corrida ${orcamentoMb} MB: recusado`);
  }
  return memoriaMb;
}

// Cota de CPU: fração da base arredondada a centésimo de núcleo (cotaPct inteiro). Recusa o que o arredondamento zera
// ou muda em mais de 5%: fração pequena demais para representar, que não pode crescer em silêncio.
function cotaDeCpu(base, fracao) {
  const bruto = base * fracao;
  const cpus = Math.round(bruto * 100) / 100;
  const cotaPct = Math.round(cpus * 100);
  if (Number.isNaN(cotaPct) || cotaPct < 1 || Math.abs(cpus - bruto) > bruto * 0.05) {
    throw new Error(`PHATI_TESTES_FRACAO_CPU=${fracao} dá cota de ${bruto.toFixed(4)} núcleos, não representável em centésimos (mínimo 0,01): recusado`);
  }
  return { cpus, cotaPct };
}

function timeoutDoEnv(env) {
  if (env.PHATI_TESTES_TIMEOUT_SEG === undefined) return TIMEOUT_PADRAO_SEG;
  return inteiroPositivo('PHATI_TESTES_TIMEOUT_SEG', env.PHATI_TESTES_TIMEOUT_SEG);
}

// Cota por corrida = cota total em centésimos ÷ vagas, com Math.floor: a soma das corridas simultâneas nunca passa da cota
// total (arredondar para cima passaria: 2,56 ÷ 6 daria 0,43 × 6 = 2,58). Fonte: systemd.resource-control(5), CPUQuota por
// unidade; contêineres ficam fora do scope (medido: cgroup /phati.slice/...).
function cotaPorCorrida(cotaPct, vagas) {
  const cotaPctPorCorrida = Math.floor(cotaPct / vagas);
  if (Number.isNaN(cotaPctPorCorrida) || cotaPctPorCorrida < 1) {
    throw new Error(`PHATI_TESTES_VAGAS=${vagas} divide a cota de ${cotaPct / 100} núcleos em cota menor que 0,01 por corrida: recusado`);
  }
  return { cpus: cotaPctPorCorrida / 100, cotaPct: cotaPctPorCorrida };
}

function vagasDoEnv(env) {
  if (env.PHATI_TESTES_VAGAS === undefined) return VAGAS_PADRAO;
  return inteiroPositivo('PHATI_TESTES_VAGAS', env.PHATI_TESTES_VAGAS);
}

function esperaDoEnv(env) {
  if (env.PHATI_TESTES_ESPERA_SEG === undefined) return ESPERA_PADRAO_SEG;
  return inteiroPositivo('PHATI_TESTES_ESPERA_SEG', env.PHATI_TESTES_ESPERA_SEG);
}

function calcularLimites(host, env = {}) {
  validarHost(host);
  const nproc = host.nproc;
  const memTotalMb = host.memTotalMb;
  const base = baseDeCpu(nproc, host.cpuMaxCores);
  const fracao = fracaoValida(env.PHATI_TESTES_FRACAO_CPU ?? FRACAO_CPU_PADRAO);
  const { cpus, cotaPct } = cotaDeCpu(base, fracao);
  const vagas = vagasDoEnv(env);
  const porCorrida = cotaPorCorrida(cotaPct, vagas);
  const orcamento = orcamentoDeMemoria(memTotalMb, vagas);
  const memoriaMb = memoriaDoPytest(env, memTotalMb, orcamento);
  if (memoriaMb + orcamento.bancoMb > orcamento.orcamentoMb) {
    throw new Error('banco + pytest passam do orçamento de memória: limites inconsistentes');
  }

  return {
    nproc,
    cpuBase: base,
    fracao,
    cpus,
    cotaPct,
    vagas,
    esperaSeg: esperaDoEnv(env),
    cpusPorCorrida: porCorrida.cpus,
    cotaPctPorCorrida: porCorrida.cotaPct,
    xdist: Math.max(1, Math.floor(porCorrida.cpus)),
    pesoCpu: PESO_CPU,
    cpuShares: CPU_SHARES,
    memTotalMb,
    // Memória por corrida: a parte de cada corrida do orçamento total (que fica em orcamentoTotalMb).
    orcamentoTotalMb: orcamento.orcamentoTotalMb,
    orcamentoMemoriaMb: orcamento.orcamentoMb,
    folgaMemMb: memTotalMb - orcamento.orcamentoTotalMb,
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
  // NaN (texto que não é número) não passa: cai em null, como antes da troca de `!(x > 0)` por `isNaN(x) || x <= 0`.
  const cota = Number(quota);
  const duracao = Number(periodo);
  if (quota === 'max' || Number.isNaN(cota) || cota <= 0 || Number.isNaN(duracao) || duracao <= 0) return null;
  return cota / duracao;
}

// nproc injetável: o teste fixa os núcleos sem depender da máquina que roda.
function limitesDoHost(env = process.env, caminhoCpuMax = CPU_MAX_USER_SLICE, nproc = os.availableParallelism()) {
  return calcularLimites(
    { nproc, memTotalMb: memoriaDoHost(), cpuMaxCores: cpuMaxDoUserSlice(caminhoCpuMax) },
    env,
  );
}

const CAMPOS_SHELL = [
  ['PHATI_LIMITE_NPROC', 'nproc'],
  ['PHATI_LIMITE_CPU_BASE', 'cpuBase'],
  ['PHATI_LIMITE_FRACAO_CPU', 'fracao'],
  ['PHATI_LIMITE_CPUS_TOTAL', 'cpus'],
  ['PHATI_LIMITE_CPU_QUOTA_TOTAL_PCT', 'cotaPct'],
  ['PHATI_LIMITE_VAGAS', 'vagas'],
  ['PHATI_LIMITE_ESPERA_SEG', 'esperaSeg'],
  // Por corrida: o que cada contêiner (--cpus) e cada scope (CPUQuota) recebem.
  ['PHATI_LIMITE_CPUS', 'cpusPorCorrida'],
  ['PHATI_LIMITE_CPU_QUOTA_PCT', 'cotaPctPorCorrida'],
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

// Os testes do runner fixam a carga com PHATI_CARGA_LOAD1 (sem ela, leem a carga real da VM e ficam instáveis). Valor
// inválido vira NaN e recusa (fecha por padrão), não cai na carga real.
function cargaDoHost(env = process.env) {
  if (env.PHATI_CARGA_LOAD1 !== undefined) return cargaFixada(env.PHATI_CARGA_LOAD1);
  return Number(fs.readFileSync('/proc/loadavg', 'utf8').split(' ')[0]);
}

// Carga fixada pelo ambiente: vazia, não finita ou negativa vira NaN (recusa); "0" é válida.
function cargaFixada(texto) {
  if (texto.trim() === '') return Number.NaN;
  const valor = Number(texto);
  return Number.isFinite(valor) && valor >= 0 ? valor : Number.NaN;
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
    const msg = recusaCarga(cargaDoHost(process.env), os.availableParallelism());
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
