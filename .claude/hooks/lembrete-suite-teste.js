#!/usr/bin/env node
// lembrete-suite-teste — PreToolUse(Bash): lembra a regra de teste sem nunca negar
// nem perguntar.
//
// Regra do mantenedor (2026-12-09, substitui a de 2026-12-02): local roda só o teste do
// arquivo alterado, do caso ou do afetado; a suíte completa roda no CI da PR, em partes;
// na dúvida, perguntar a ele. A negação da suíte completa local é do suite-completa-gate;
// este hook segue só lembrete (ordem do mantenedor, 2026-12-05: sem ask e sem deny):
//   - restrito (arquivo, caso, afetado): passa sem nada;
//   - claramente completo: additionalContext lembrando a regra;
//   - duvidoso (pasta, glob parcial, filtro por pacote): additionalContext mandando
//     perguntar ao mantenedor se houver dúvida.
//
// Decisão: hook PreToolUse só com additionalContext, sem ask e sem deny · fonte:
// https://code.claude.com/docs/en/hooks (PreToolUse additionalContext) · escalável:
// um classificador sobre o shell-analise que já entende rtk, rtk bypass, bash/sh -c
// e cd encadeado · robusto: falha aberta e nenhum caminho devolve ask ou deny ·
// dinâmico: a forma do comando decide, sem lista de arquivos nem de pacotes.
//
// Limites conhecidos, de propósito:
//   - `node --test` com `*.test.js`/`**/*.test.js` conta como completo; glob com
//     prefixo de pasta é duvidoso.
//   - alvo depois de `--` (npm e turbo) por arquivo é restrito; `.`, `./`, `..` ou `../`
//     é suíte completa, e o mesmo classificador decide para os dois.
//   - CI não passa por hook de Claude Code; a regra vale para o agente local.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { lerPayload } = require(path.join(__dirname, 'ler-payload.js'));
const { percorrer } = require(path.join(__dirname, 'shell-analise.js'));

const MENSAGEM_COMPLETA = 'Regra do projeto (AGENTS.md §Testes; decisão do mantenedor, 2026-12-09): local, só o teste do arquivo alterado '
  + '(ou caso/afetado); a suíte completa roda no CI da PR, em partes. Este comando parece rodar a suíte completa ({motivo}). '
  + 'Rode só o teste do arquivo alterado.';
const MENSAGEM_DUVIDA = 'Regra do projeto (AGENTS.md §Testes; decisão do mantenedor, 2026-12-09): local, só o teste do arquivo alterado '
  + '(ou caso/afetado); a suíte completa roda no CI da PR, em partes. Este comando ({motivo}) pode ser parcial ou completo; '
  + 'em caso de dúvida, a decisão é do mantenedor.';

// Flags que consomem o token seguinte. Sem isso, o valor de `--cov X` passaria por alvo.
const PYTEST_VAL = new Set([
  '-k', '-m', '-c', '-p', '-o', '-n', '-W', '--maxfail', '--rootdir', '--cov', '--cov-report',
  '--cov-config', '--cov-fail-under', '--junitxml', '--junit-xml', '--deselect', '--ignore',
  '--ignore-glob', '--confcutdir', '--basetemp', '--tb', '--capture', '--log-level', '--log-file',
  '--log-date-format', '--log-cli-level', '--log-cli-format', '--timeout', '--dist', '--numprocesses',
  '--import-mode', '--override-ini', '--pythonwarnings', '--color', '--code-highlight',
  '--verbosity', '--durations', '--durations-min', '--rsyncdir', '--result-log',
]);
const NODE_TEST_VAL = new Set([
  '--test-reporter', '--test-reporter-destination', '--test-name-pattern', '--test-concurrency',
  '--test-timeout', '--test-force-exit', '-r', '--require', '--import', '--loader',
  '--experimental-loader', '--env-file', '--env-file-if-exists', '-e', '--eval', '--input-type',
]);
const PLAYWRIGHT_VAL = new Set([
  '--config', '-c', '--grep', '-g', '--grep-invert', '--project', '--workers', '-j', '--shard',
  '--reporter', '--output', '--timeout', '--retries', '--max-failures', '--repeat-each',
  '--trace', '--only-changed', '--test-list', '--test-list-invert', '--update-snapshots',
]);
const TURBO_VAL = new Set([
  '--cwd', '--color', '--concurrency', '--cache-dir', '--output-logs', '--log-order', '--log-prefix',
  '--env-mode', '--remote-cache-timeout', '--token', '--filter', '-F', '--global-deps', '--since',
  '--until', '--affected',
]);
const NPM_VAL = new Set([
  '--prefix', '--workspace', '-w', '--workspaces', '--loglevel', '--registry', '--cache',
  '--userconfig', '--globalconfig', '--omit', '--include', '--install-strategy', '--tag', '--before',
  '--otp', '--script-shell', '--dir', '-C', '--filter', '-F', '--reporter', '--stream',
  '--aggregate-output', '--network-timeout', '--modules-folder', '--mutex', '--cache-folder',
]);
const GLOB_AMPLO = new Set([
  '*.test.js', '*.test.mjs', '*.test.cjs', '*.test.ts', '**/*.test.js', '**/*.test.mjs',
  '**/*.test.cjs', '**/*.test.ts', '*.spec.js', '*.spec.mjs', '*.spec.cjs', '*.spec.ts',
  '**/*.spec.js', '**/*.spec.mjs', '**/*.spec.cjs', '**/*.spec.ts',
]);

function temGlob(v) {
  return typeof v === 'string' && /[*?[\]]/.test(v);
}

function ehArquivo(v, cwds) {
  if (!v || v.startsWith('-') || temGlob(v)) return false;
  for (const c of cwds) {
    if (!c) continue;
    try {
      const alvo = path.resolve(c, v);
      if (fs.statSync(alvo).isFile()) return true;
    } catch { /* segue: alvo relativo pode não existir no cwd do hook */ }
  }
  return false;
}

function ehDiretorio(v, cwds) {
  if (!v || v.startsWith('-') || temGlob(v)) return false;
  for (const c of cwds) {
    if (!c) continue;
    try {
      if (fs.statSync(path.resolve(c, v)).isDirectory()) return true;
    } catch { /* segue */ }
  }
  return false;
}

// Separa palavras em posicionais, flags (nome antes de `=`) e o que vem depois de `--`.
function separar(palavras, flagsComValor) {
  const posicionais = [];
  const flags = new Set();
  const depois = [];
  let k = 0;
  let bare = false;
  while (k < palavras.length) {
    const p = palavras[k];
    const t = typeof p?.v === 'string' ? p.v : '';
    if (bare) { depois.push(p); posicionais.push(p); k += 1; continue; }
    if (!p.din && t === '--') { bare = true; k += 1; continue; }
    if (!p.din && t.startsWith('-')) {
      const nome = t.includes('=') ? t.slice(0, t.indexOf('=')) : t;
      flags.add(nome);
      k += !t.includes('=') && flagsComValor.has(t) ? 2 : 1;
      continue;
    }
    posicionais.push(p);
    k += 1;
  }
  return { posicionais, flags, depois };
}

function filtroDeCaso(flags) {
  return ['-k', '-m', '--deselect', '--ignore', '--ignore-glob', '--lf', '--ff', '--last-failed', '--failed-first',
    '--grep', '-g', '--grep-invert', '--test-name-pattern']
    .some((f) => flags.has(f));
}

function filtroDePacote(flags, depois) {
  const nomes = ['--filter', '-F', '--since', '--until', '--affected', '--workspace', '-w', '--project', '--shard'];
  if (nomes.some((f) => flags.has(f))) return true;
  return depois.some((p) => !p.din && (nomes.includes(p.v) || nomes.some((f) => p.v.startsWith(`${f}=`))));
}

// Alvos depois de `--` que executam a suíte inteira: o próprio repositório.
const ALVOS_SUITE_INTEIRA = new Set(['.', './', '..', '../']);

// Um só classificador do que vem depois de `--`, usado por turbo e npm: alvo de raiz
// (`.`, `./`, `..`, `../`) é suíte completa; qualquer outro alvo é restrito; nada é completo.
function classificarAlvoDepois(depois, rotulo, motivoSemFiltro) {
  if (depois.some((p) => p.din)) return { decisao: 'duvida', motivo: 'alvo depende de variável' };
  const alvos = depois.filter((p) => !p.din && !p.v.startsWith('-') && p.v !== '--');
  if (alvos.some((p) => ALVOS_SUITE_INTEIRA.has(p.v))) {
    return { decisao: 'completa', motivo: `${rotulo} com alvo de raiz depois de --` };
  }
  if (alvos.length > 0) return { decisao: 'restrito', motivo: `${rotulo} com alvo depois de --` };
  return { decisao: 'completa', motivo: motivoSemFiltro };
}

function classificarPytest(args, cwds) {
  const { posicionais, flags } = separar(args, PYTEST_VAL);
  if (filtroDeCaso(flags)) return { decisao: 'restrito', motivo: 'filtro de caso' };
  if (posicionais.some((p) => p.din)) return { decisao: 'duvida', motivo: 'alvo depende de variável' };
  if (posicionais.length === 0) return { decisao: 'completa', motivo: 'pytest sem alvo' };
  const todosArquivos = posicionais.every((p) => p.v.includes('::') || /\.py$/i.test(p.v) || ehArquivo(p.v, cwds));
  if (todosArquivos) return { decisao: 'restrito', motivo: 'pytest por arquivo/caso' };
  return { decisao: 'duvida', motivo: 'pytest com pasta/glob' };
}

// `negar: true` marca o que o suite-completa-gate nega mesmo sendo dúvida (pasta ou glob).
// O lembrete só lembra; o gate lê o campo. Sem o campo, a decisão é a de antes.
function classificarNode(args, cwds) {
  if (!args.some((p) => !p.din && p.v === '--test')) return null;
  const { posicionais, flags } = separar(args, NODE_TEST_VAL);
  if (filtroDeCaso(flags)) return { decisao: 'restrito', motivo: 'filtro de caso no node --test' };
  if (posicionais.some((p) => p.din)) return { decisao: 'duvida', motivo: 'alvo depende de variável' };
  if (posicionais.length === 0) return { decisao: 'completa', motivo: 'node --test sem alvo' };
  if (posicionais.some((p) => GLOB_AMPLO.has(p.v))) return { decisao: 'completa', motivo: 'node --test com todos os globs' };
  if (posicionais.every((p) => ehArquivo(p.v, cwds) || (!temGlob(p.v) && /\.(?:js|mjs|cjs|ts|mts|cts)$/i.test(p.v)))) {
    return { decisao: 'restrito', motivo: 'node --test por arquivo' };
  }
  return { decisao: 'duvida', motivo: 'node --test com pasta/glob', negar: true };
}

function classificarCargo(args) {
  const subcomando = args[0]?.v;
  if (!['test', 'nextest'].includes(subcomando)) return null;
  const alvo = new Set(['-p', '--package', '--test', '--bin', '--example', '--bench', '--lib', '--doc']);
  const temAlvo = args.slice(1).some((p) => {
    if (p.din) return true;
    return alvo.has(p.v) || [...alvo].some((flag) => p.v.startsWith(`${flag}=`));
  });
  return temAlvo
    ? { decisao: 'restrito', motivo: `cargo ${subcomando} com alvo explícito` }
    : { decisao: 'completa', motivo: `cargo ${subcomando} sem alvo explícito` };
}

function classificarPlaywright(args, cwds) {
  const { posicionais, flags } = separar(args, PLAYWRIGHT_VAL);
  if (posicionais[0]?.v !== 'test') return null;
  const alvos = posicionais.slice(1);
  if (filtroDeCaso(flags)) return { decisao: 'restrito', motivo: 'filtro de caso no Playwright' };
  if (filtroDePacote(flags, [])) return { decisao: 'duvida', motivo: 'filtro de projeto no Playwright' };
  if (alvos.some((p) => p.din)) return { decisao: 'duvida', motivo: 'alvo depende de variável' };
  if (alvos.length === 0) return { decisao: 'completa', motivo: 'playwright test sem arquivo' };
  if (alvos.every((p) => ehArquivo(p.v, cwds) || (!temGlob(p.v) && /\.(?:spec|test)\.(?:js|mjs|cjs|ts|tsx|jsx)$/i.test(p.v)))) {
    return { decisao: 'restrito', motivo: 'Playwright por arquivo' };
  }
  return { decisao: 'duvida', motivo: 'Playwright com pasta/glob' };
}

function classificarTurbo(args) {
  const { posicionais, flags, depois } = separar(args, TURBO_VAL);
  const indiceRun = posicionais.findIndex((p) => p.v === 'run');
  const tarefas = (indiceRun >= 0 ? posicionais.slice(indiceRun + 1) : posicionais).map((p) => p.v);
  if (!tarefas.some((t) => /^test/i.test(t))) return null;
  if (filtroDePacote(flags, depois)) return { decisao: 'duvida', motivo: 'turbo com filtro por pacote/afetado' };
  return classificarAlvoDepois(depois, 'turbo', 'turbo run de teste sem filtro');
}

function classificarNpm(args, cwds) {
  const { posicionais, flags, depois } = separar(args, NPM_VAL);
  const primeiro = posicionais[0]?.v;
  if (['exec', 'x', 'dlx'].includes(primeiro)) {
    const alvo = posicionais[1]?.v ?? depois.find((p) => !p.din && !p.v.startsWith('-'))?.v;
    if (!alvo) return null;
    const indice = args.findIndex((p) => !p.din && p.v === alvo);
    return classificarComando(path.basename(alvo), indice >= 0 ? args.slice(indice + 1) : [], cwds);
  }
  if (['playwright', 'turbo', 'node', 'pytest'].includes(primeiro)) {
    const indice = args.findIndex((p) => !p.din && p.v === primeiro);
    return classificarComando(primeiro, indice >= 0 ? args.slice(indice + 1) : [], cwds);
  }
  let script = null;
  if (primeiro === 'test' || primeiro === 't') script = 'test';
  else if (primeiro === 'run' || primeiro === 'run-script') script = posicionais[1]?.v ?? null;
  if (!script || !/^test/i.test(script)) return null;
  if (filtroDePacote(flags, depois)) return { decisao: 'duvida', motivo: `script ${script} com filtro por pacote/afetado` };
  return classificarAlvoDepois(depois, `script ${script}`, `script ${script} sem filtro`);
}

function scriptDeSuiteNoRepo(nome, cwds) {
  if (!/^(?:testes?|test)[\w.-]*\.sh$/i.test(nome)) return false;
  return cwds.some((c) => {
    if (!c) return false;
    try { return fs.statSync(path.join(c, 'scripts', 'turbo', nome)).isFile(); } catch { return false; }
  });
}

// `bash -n <arquivo>` só checa a sintaxe (não executa nada): não é suíte.
function classificarShellComScript(args, cwds) {
  if (args.some((p) => !p.din && p.v === '-n')) return null;
  const alvo = args.find((p) => !p.din && !p.v.startsWith('-'));
  if (!alvo) return null;
  const base = path.basename(alvo.v);
  if (!/^(?:testes?|test)[\w.-]*\.sh$/i.test(base)) return null;
  if (!/(^|\/)scripts\/turbo\//.test(alvo.v)) return null;
  return { decisao: 'completa', motivo: `script de suíte ${base}` };
}

function classificarComando(nome, args, cwds) {
  if (nome === 'pytest' || nome === 'py.test') return classificarPytest(args, cwds);
  if (nome === 'cargo') return classificarCargo(args);
  if (nome === 'python' || nome === 'python3' || nome === 'py') {
    if (args[0]?.v === '-m' && args[1]?.v === 'pytest') return classificarPytest(args.slice(2), cwds);
    return null;
  }
  if (nome === 'node') return classificarNode(args, cwds);
  if (nome === 'playwright') return classificarPlaywright(args, cwds);
  if (nome === 'turbo') return classificarTurbo(args);
  if (['npm', 'pnpm', 'yarn'].includes(nome)) return classificarNpm(args, cwds);
  if (['npx', 'pnpx', 'bunx'].includes(nome)) {
    const indice = args.findIndex((p) => !p.din && !p.v.startsWith('-'));
    if (indice < 0) return null;
    return classificarComando(path.basename(args[indice].v), args.slice(indice + 1), cwds);
  }
  if (['bash', 'sh', 'zsh', 'dash', 'ksh'].includes(nome)) return classificarShellComScript(args, cwds);
  if (scriptDeSuiteNoRepo(nome, cwds)) return { decisao: 'completa', motivo: `script de suíte ${nome}` };
  return null;
}

function mascararCitados(comando) {
  let saida = '';
  let aspas = null;
  for (let i = 0; i < comando.length; i += 1) {
    const c = comando[i];
    if (aspas) {
      if (c === '\\' && aspas === '"') { saida += '  '; i += 1; continue; }
      if (c === aspas) aspas = null;
      saida += ' ';
      continue;
    }
    if (c === "'" || c === '"') { aspas = c; saida += ' '; continue; }
    saida += c;
  }
  return saida;
}

// `bash script.sh` não é visitado pelo percorrer (o shell-analise só entra em `-c`),
// então o script de suíte é detectado à parte, fora de aspas. Restrito a caminho
// `scripts/turbo/testes*.sh`/`test*.sh`, que é a forma conhecida de suíte completa.
function detectarScriptDeSuite(comando) {
  const limpo = mascararCitados(String(comando));
  const nome = '(?:testes(?!-navegador-rust)|test(?!es-navegador-rust))[\\w.-]*\\.sh';
  const caminho = `[^\\s;&|()<>]*scripts/turbo/${nome}`;
  const prefixos = '(?:(?:rtk|bypass|command|exec|sudo(?:\\s+-\\S+)*|env(?:\\s+\\S+=\\S+)*)\\s+)*';
  // `-n` (só checa sintaxe) não conta como execução: o lookahead deixa de casar esse flag.
  const comShell = new RegExp(`(?:^|[;&|(])\\s*${prefixos}(?:bash|sh|zsh|dash|ksh)\\s+(?:-{1,2}(?!n(?:\\s|$))[A-Za-z][\\w-]*\\s+)*(${caminho})`);
  if (comShell.test(limpo)) return true;
  return new RegExp(`(?:^|[;&|(])\\s*${prefixos}(${caminho})`).test(limpo);
}

// O runner Rust aceita somente specs Rust explícitos; sem alvo continua sendo suíte inteira.
function classificarScriptNavegadorRust(comando) {
  const texto = String(comando);
  const encontrado = texto.match(/(?:^|[;&|(])\s*(?:(?:rtk|bypass|command|exec)\s+)*(?:(?:bash|sh|zsh|dash|ksh)\s+)?(?:[^\s;&|()<>]*\/)?scripts\/turbo\/testes-navegador-rust\.sh(?:\s+([^;&|()<>]*))?/);
  if (!encontrado) return null;
  const argumentos = (encontrado[1] ?? '').trim().split(/\s+/).filter(Boolean);
  if (argumentos.length > 0 && argumentos.every((alvo) => !temGlob(alvo) && /^navegador\/rust-[^/\s]+\.spec\.js$/.test(alvo))) {
    return { decisao: 'restrito', motivo: 'testes-navegador-rust.sh com specs Rust explícitos' };
  }
  return { decisao: 'completa', motivo: argumentos.length ? 'testes-navegador-rust.sh sem alvo Rust válido' : 'testes-navegador-rust.sh sem alvo' };
}

// Analisa o comando inteiro pelo shell-analise e devolve a decisão mais forte:
// completa > dúvida > restrito. null = nenhum comando de teste reconhecido.
function analisarComando(comando, cwd) {
  const cwds = [typeof cwd === 'string' && cwd ? cwd : process.cwd()];
  const rust = classificarScriptNavegadorRust(comando);
  let completa = rust?.decisao === 'completa'
    ? rust
    : (detectarScriptDeSuite(comando) ? { decisao: 'completa', motivo: 'script de suíte em scripts/turbo' } : null);
  let duvida = null;
  let negada = null;
  let restrito = rust?.decisao === 'restrito' ? rust : null;
  try {
    percorrer(String(comando), cwds, (info) => {
      if (info.profundidade || info.dado) return;
      const resultado = classificarComando(info.nome, info.palavras, info.cwds ?? cwds);
      if (!resultado) return;
      if (resultado.decisao === 'completa' && !completa) completa = resultado;
      else if (resultado.decisao === 'duvida' && resultado.negar && !negada) negada = resultado;
      else if (resultado.decisao === 'duvida' && !duvida) duvida = resultado;
      else if (resultado.decisao === 'restrito' && !restrito) restrito = resultado;
    });
  } catch {
    return null;
  }
  return completa ?? negada ?? duvida ?? restrito ?? null;
}

function emitir(resultado, comando) {
  if (!resultado) return;
  const trecho = String(comando).replace(/\s+/g, ' ').slice(0, 300);
  if (resultado.decisao === 'completa') {
    console.log(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: `${MENSAGEM_COMPLETA.replace('{motivo}', resultado.motivo)}\n\nComando: ${trecho}`,
      },
    }));
    return;
  }
  if (resultado.decisao === 'duvida') {
    console.log(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: `${MENSAGEM_DUVIDA.replace('{motivo}', resultado.motivo)}\n\nComando: ${trecho}`,
      },
    }));
  }
}

// Guardado por `require.main`: o suite-completa-gate importa `analisarComando`, e a leitura de stdin não pode rodar ao importar.
if (require.main === module) lerPayload((raw) => {
  let entrada;
  try { entrada = JSON.parse(raw); } catch { process.exit(0); }
  if (!entrada || entrada.tool_name !== 'Bash') process.exit(0);
  const comando = entrada.tool_input?.command;
  if (typeof comando !== 'string' || !comando.trim()) process.exit(0);
  try { emitir(analisarComando(comando, entrada.cwd), comando); } catch { /* falha aberta */ }
  process.exit(0);
});

module.exports = { analisarComando, classificarComando, separar };
