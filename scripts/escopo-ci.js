// Escopo do CI em PR (.github/workflows/ci.yml e codeql.yml, job `escopo`): diz quais jobs e linguagens rodam pelos arquivos alterados.
// Falha fechada: erro do git, lista vazia, base inválida ou arquivo não classificado => tudo roda.
// Push e demais eventos rodam tudo: a promoção para main depende do CI completo no SHA.
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const JOBS = ['python', 'node', 'docker', 'navegador'];
const LINGUAGENS = {
  codeql_python: /\.py$/,
  codeql_javascript_typescript: /\.(m?js|cjs|jsx|ts|tsx|html?)$/,
  codeql_actions: /^\.github\//,
};
// `rust` é escopo próprio (job rust, spec 019 T1.11): não entra em JOBS, que é o que `decidir` devolve.
const CHAVES = [...JOBS, 'rust', ...Object.keys(LINGUAGENS)];
const BASE_VALIDA = /^[A-Za-z0-9._/-]+$/;

// Primeira regra que casa vence. Lista = chaves que o arquivo aciona (jobs e `rust`).
const REGRAS = [
  // ci.yml muda o job rust além dos jobs de sempre (o próprio job rust é a checagem dele).
  [/^\.github\/workflows\/ci\.yml$/, [...JOBS, 'rust']],
  [/^\.github\//, JOBS],
  // Cadeia e código Rust: só o job rust; sem Python, navegador nem docker.
  // ferramentas-rust.toml também liga node: ci-rust.test.js confere a versão dela contra o ci.yml, e roda no node.
  [/^ferramentas-rust\.toml$/, ['rust', 'node']],
  // Manifests de dependência (Cargo.toml raiz e crates/*/Cargo.toml, Cargo.lock) também ligam node: ci-rust.test.js
  // confere a pinagem (T0A.11, checksum no lock) e roda no testes:node, que só o escopo node executa.
  [/^(Cargo\.(toml|lock)$|crates\/[^/]+\/Cargo\.toml$)/, ['rust', 'node']],
  [/^(crates\/|\.cargo\/|rust-toolchain\.toml$|clippy\.toml$|rustfmt\.toml$|deny\.toml$)/, ['rust']],
  // Banco e PgBouncer entram na pilha Rust (imagens do compose de infra/rust): o job rust sobe e migra com eles. Os jobs
  // de hoje da pasta seguem; o rust soma. Vem antes das regras de servidor/, que casam antes do rust.
  [/^servidor\/(banco|pgbouncer)\//, ['python', 'node', 'docker', 'navegador', 'rust']],
  [/^servidor\/.*\.md$/, ['python', 'docker']],
  [/^servidor\/.*\.py$/, ['python', 'docker']],
  // JS de static é lido por pytest (test_paginas, test_pmtiles_terceiros) e por node (mapa.test.js e cia.).
  [/^servidor\/.*\/static\/.*\.js$/, ['python', 'node', 'docker', 'navegador']],
  // Outros arquivos do servidor (compose, nginx, Dockerfile, css, json, html, pmtiles de referência) são lidos por pytest e por testes Node.
  [/^servidor\//, ['python', 'node', 'docker', 'navegador']],
  [/^(navegador\/|playwright\.config\.|package(-lock)?\.json$)/, ['node', 'navegador']],
  // Front SvelteKit (web/): só as extensões de código e config; qualquer outro arquivo cai no fim e roda tudo.
  [/^web\/(.*\.(svelte|ts|js|json)|(svelte|vite)\.config\.(js|ts|mjs|cjs|json))$/, ['node', 'navegador']],
  // O turbo.json define as tarefas de pytest (python), node/flock e navegador, e os inputs de cada uma.
  [/^turbo\.jsonc?$/, ['python', 'node', 'navegador']],
  // Scripts do Turborepo: o de pytest aciona python; o de navegador e o override do compose acionam navegador.
  // Os dois scripts que o job rust usa (cobertura e tipos do Rust) também acionam rust.
  [/^scripts\/turbo\/(cobertura-rust|tipos-rust)\.sh$/, ['python', 'node', 'navegador', 'rust']],
  // Shell dos passos cargo do job rust e a imagem que ele usa (infra/rust/Dockerfile): o job rust e os testes node que leem os dois.
  [/^scripts\/ci-rust-imagem\.sh$/, ['rust', 'node']],
  [/^infra\/rust\/Dockerfile$/, ['rust', 'node']],
  // Restauração que o ensaio da pilha Rust roda (spec 020 T8.2a): o restaurar.sh também serve à Django, então o escopo
  // rust entra junto ao node; o ensaio sobe a pilha Rust, então muda o job rust.
  [/^scripts\/(restaurar|ensaio-restauracao)\.sh$/, ['rust', 'node']],
  [/^scripts\/turbo\//, ['python', 'node', 'navegador']],
  [/^(scripts|\.githooks|\.claude)\//, ['node']],
  [/^\.agents\//, []],
  [/\.md$/, []],
];

// null = arquivo não classificado (roda tudo).
function jobsDoArquivo(caminho) {
  for (const [padrao, jobs] of REGRAS) {
    if (padrao.test(caminho)) return jobs;
  }
  return null;
}

function tudo() {
  return Object.fromEntries(CHAVES.map((k) => [k, true]));
}

function classificar({ evento, baseRef, listar }) {
  const nada = () => Object.fromEntries(CHAVES.map((k) => [k, false]));
  if (evento !== 'pull_request') return { ...tudo() };
  if (!baseRef || !BASE_VALIDA.test(baseRef)) return { ...tudo() };
  let arquivos;
  try {
    arquivos = listar(baseRef);
  } catch (error_) {
    process.stderr.write(`escopo-ci: git falhou, rodando tudo: ${error_.message}\n`);
    return { ...tudo() };
  }
  if (arquivos.length === 0) return { ...tudo() };
  const decisao = nada();
  for (const caminho of arquivos) {
    const jobs = jobsDoArquivo(caminho);
    if (jobs === null) return { ...tudo() };
    for (const job of jobs) decisao[job] = true;
    for (const [chave, padrao] of Object.entries(LINGUAGENS)) {
      if (padrao.test(caminho)) decisao[chave] = true;
    }
  }
  return decisao;
}

function decidir(args) {
  return Object.fromEntries(JOBS.map((k) => [k, classificar(args)[k]]));
}

function decidirCodeql(args) {
  const r = classificar(args);
  return Object.fromEntries(Object.keys(LINGUAGENS).map((k) => [k, r[k]]));
}

// Jobs de `decidir` mais `rust`: o quadro completo do que um arquivo aciona.
function decidirRust(args) {
  const r = classificar(args);
  return Object.fromEntries([...JOBS, 'rust'].map((k) => [k, r[k]]));
}

// `-z` e `--no-renames`: nome com espaço ou quebra de linha sai inteiro, e renomeado conta nos dois lados.
// Caminho fixo: um `git` na frente do PATH não pode ser executado (SonarCloud S4036).
const GIT = '/usr/bin/git';
function listarPadrao(baseRef) {
  const saida = execFileSync(GIT, ['diff', '--name-only', '-z', '--no-renames', `origin/${baseRef}...HEAD`], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return saida.split('\0').filter(Boolean);
}

function principal() {
  const decisao = classificar({
    evento: process.env.GITHUB_EVENT_NAME ?? '',
    baseRef: process.env.GITHUB_BASE_REF ?? '',
    listar: listarPadrao,
  });
  const linhas = CHAVES.map((k) => `${k}=${decisao[k]}\n`).join('');
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, linhas);
  else process.stdout.write(linhas);
}

if (require.main === module) principal();

module.exports = { decidir, decidirCodeql, decidirRust, jobsDoArquivo, listarPadrao };
