#!/usr/bin/env node
'use strict';
// Barreira de pré-commit do par arquivo–teste (AGENTS.md §Testes).
//
// Arquivo de código em stage precisa de teste irmão, já existente ou no mesmo commit:
// - Python em `servidor/`: `servidor/<app>/<modulo>.py` ↔ `servidor/<app>/testes/test_<modulo>.py`
//   (módulo aninhado usa o nome do arquivo: o par fica em `servidor/<app>/testes/`);
// - JS/TS: `<nome>.test.<ext>` ao lado.
// Isentos: `static/projeto/terceiros/maplibre/` e `terceiros/pmtiles/` (código embutido, coberto pelo teste de hash), os scripts de terceiro do pstack vendorizados em `.agents/skills/` (origem em `.agents/skills/pstack-origem.md`),
// a lista fixa do AGENTS.md (`__init__.py`, `migrations/`, `manage.py`, `apps.py`, `wsgi.py`, `asgi.py`) e os próprios testes. `conftest.py` exige par (achado do Codex no PR #1).
// Arquivo na raiz de `servidor/` tem o par em `servidor/projeto/testes/`.
// O inverso também vale: apagar ou renomear um teste que ainda é o par de um módulo rastreado bloqueia
// (achado do Codex no PR #1: a exclusão isolada passava).
// O par existir não prova o teste: cobertura e mutação manual continuam valendo.
// Falha ao ler o git bloqueia o commit (falha fechada).
// Com um argumento (`<base>`), confere `<base>...HEAD` em vez do stage: é o uso do CI, que não tem stage.

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ISENTOS_PY = new Set(['__init__.py', 'manage.py', 'apps.py', 'wsgi.py', 'asgi.py']);
const EXTENSOES_JS = /\.(js|jsx|ts|tsx|mjs|cjs)$/;
// Código de terceiro vendorizado do pstack (origem e commit em `.agents/skills/pstack-origem.md`): scripts instalados sem teste irmão.
// Além de `.agents/` (ferramenta de agente, isento por decisão do mantenedor de 2026-12-18), só as pastas listadas na origem;
// `.ts` novo no projeto (fora de `.agents/`) continua exigindo par.
// `.agents/` é ferramenta de agente, não código do projeto: isento por decisão do mantenedor (2026-12-18).
const PASTAS_TERCEIROS_PSTACK = [
  '.agents/skills/poteto-mode/scripts/',
  '.agents/skills/statechart/scripts/',
  '.agents/',
];

// Devolve o caminho do par esperado, ou null quando o arquivo não exige par.
function parEsperado(caminho) {
  const c = caminho.replace(/\\/g, '/');
  const partes = c.split('/');
  const nome = partes[partes.length - 1];
  if (/^servidor\/[^/]+\/.+\.py$/.test(c)) {
    if (ISENTOS_PY.has(nome) || partes.includes('migrations') || partes.includes('testes')) return null;
    return `servidor/${partes[1]}/testes/test_${nome}`;
  }
  // Arquivo na raiz de `servidor/` (ex.: conftest.py) não tem app: o par fica no pacote do projeto.
  if (/^servidor\/[^/]+\.py$/.test(c)) {
    return ISENTOS_PY.has(nome) ? null : `servidor/projeto/testes/test_${nome}`;
  }
  // Specs do Playwright (`navegador/*.spec.js`) são o próprio teste (spec 002, T5.0). Auxiliares em `navegador/`
  // (`axe.js`, `apoio.js`) e `playwright.config.js` seguem exigindo o `.test.js` irmão (Codex e Sourcery, PR #22).
  if (/^navegador\/[^/]+\.spec\.js$/.test(c)) return null;
  // Código de terceiros embutido (MapLibre, spec 004 T1.3) não tem teste irmão: `test_maplibre_terceiros.py` fixa o hash de cada arquivo.
  // Só `terceiros/maplibre/`: biblioteca nova em outra pasta precisa do próprio par ou do próprio teste de hash.
  if (/^servidor\/projeto\/static\/projeto\/terceiros\/(maplibre|pmtiles)\//.test(c)) return null;
  if (PASTAS_TERCEIROS_PSTACK.some((pasta) => c.startsWith(pasta))) return null;
  // Plugin do OpenCode: o OpenCode carrega qualquer `.js` de `.opencode/plugins/` como plugin, então o teste
  // não pode ficar ao lado. A exigência de teste permanece; o par vai em `.opencode/tests/<nome>.test.js`.
  if (/^\.opencode\/plugins\/[^/]+\.js$/.test(c) && !/\.test\.js$/.test(nome)) {
    return c.replace(/^\.opencode\/plugins\/(.+)\.js$/, '.opencode/tests/$1.test.js');
  }
  // Front SvelteKit (web/, T5.9.13): componente `.svelte` tem o par `<nome>.test.ts` ao lado (vitest); `.ts` cai na regra de JS abaixo.
  // Spec do Playwright em web/tests/ é o próprio teste.
  if (/^web\/.+\.svelte$/.test(c)) return c.replace(/\.svelte$/, '.test.ts');
  if (/^web\/tests\/.+\.spec\.ts$/.test(c)) return null;
  if (EXTENSOES_JS.test(nome) && !/\.test\.[^.]+$/.test(nome) && !nome.endsWith('.d.ts')) {
    return c.replace(EXTENSOES_JS, (ext) => `.test${ext}`);
  }
  return null;
}

// Rust em crates/ (spec 019 T1.10): o par não é um arquivo com nome fixo. Vale o teste no próprio arquivo (`#[cfg(test)]`)
// ou o crate com `tests/` no índice. Um `.rs` dentro de `tests/` já é o teste, então não exige par.
const RUST_DE_CRATE = /^crates\/[^/]+\/.+\.rs$/;
function ehRustQueExigePar(caminho) {
  return RUST_DE_CRATE.test(caminho) && !/^crates\/[^/]+\/tests\//.test(caminho);
}

// Texto do Rust sem comentários, strings, literais de char e raw strings, para `#[cfg(test)]` citado neles não contar.
function semComentariosRust(texto) {
  let saida = '';
  let i = 0;
  const fimCharLiteral = (inicio) => {
    let fim = inicio + 1;
    if (texto[fim] === '\\') fim += 2;
    else if (texto[fim] && texto[fim] !== '\n' && texto[fim] !== '\r' && texto[fim] !== "'") fim += 1;
    else return null;
    return texto[fim] === "'" ? fim + 1 : null;
  };
  const copiaEspacos = (fim) => {
    saida += texto.slice(i, fim).replace(/[^\n]/g, ' ');
    i = fim;
  };
  while (i < texto.length) {
    if (texto.startsWith('//', i)) {
      const fim = texto.indexOf('\n', i);
      copiaEspacos(fim === -1 ? texto.length : fim);
    } else if (texto.startsWith('/*', i)) {
      let profundidade = 1;
      let fim = i + 2;
      while (fim < texto.length && profundidade > 0) {
        if (texto.startsWith('/*', fim)) { profundidade += 1; fim += 2; }
        else if (texto.startsWith('*/', fim)) { profundidade -= 1; fim += 2; }
        else fim += 1;
      }
      copiaEspacos(fim);
    } else {
      const cru = /^(?:br|r|cr)(#+)?"/.exec(texto.slice(i));
      if (cru) {
        const fimMarcador = `"${cru[1] || ''}`;
        const fim = texto.indexOf(fimMarcador, i + cru[0].length);
        copiaEspacos(fim === -1 ? texto.length : fim + fimMarcador.length);
      } else if (texto[i] === '"' || texto[i] === "'") {
        const fim = texto[i] === "'" ? fimCharLiteral(i) : null;
        if (texto[i] === '"' || fim !== null) {
          const aspas = texto[i];
          let j = fim || i + 1;
          if (fim === null) {
            while (j < texto.length) {
              if (texto[j] === '\\') j += 2;
              else if (texto[j] === aspas) { j += 1; break; }
              else j += 1;
            }
          }
          copiaEspacos(j);
        } else {
          saida += texto[i];
          i += 1;
        }
      } else {
        saida += texto[i];
        i += 1;
      }
    }
  }
  return saida;
}

// `tests/` do crate só conta se tem arquivo `.rs` no índice: um LEIAME.md ou pasta vazia não é o teste.
function temTesteRust(caminho, indice, conteudo) {
  const crate = caminho.split('/').slice(0, 2).join('/');
  const temAtributoTeste = (texto) => /#\s*\[\s*(?:[A-Za-z_][\w]*::)?test(?:\s*\([^\n]*\))?\s*\]/.test(semComentariosRust(texto));
  if (semComentariosRust(conteudo(caminho)).includes('#[cfg(test)]')) return true;
  return [...indice]
    .filter((c) => c.startsWith(`${crate}/tests/`) && c.endsWith('.rs'))
    .some((c) => temAtributoTeste(conteudo(c)));
}

// Núcleo puro. `rastreados` é o índice do git depois do commit (nunca o disco: arquivo untracked e
// fora do stage não vai para o commit); `caminhos` são os adicionados/alterados e `removidos` os apagados
// (renomeação conta o nome antigo como removido). `conteudo(caminho)` devolve o texto que vai para o commit.
function verificar({ caminhos, removidos = [], rastreados, conteudo = () => '' }) {
  const indice = new Set(rastreados.map((c) => c.replace(/\\/g, '/')));
  const achados = [];
  for (const caminho of caminhos) {
    if (ehRustQueExigePar(caminho)) {
      if (!temTesteRust(caminho, indice, conteudo)) {
        const crate = caminho.split('/').slice(0, 2).join('/');
        achados.push({ arquivo: caminho, par: `#[cfg(test)] no arquivo ou tests/ em ${crate}` });
      }
      continue;
    }
    const par = parEsperado(caminho);
    if (par && !indice.has(par)) achados.push({ arquivo: caminho, par });
  }
  const apagados = new Set(removidos.map((c) => c.replace(/\\/g, '/')));
  for (const modulo of indice) {
    const par = parEsperado(modulo);
    if (par && apagados.has(par) && !indice.has(par)) achados.push({ arquivo: modulo, par });
  }
  for (const removido of apagados) {
    const partes = removido.split('/');
    if (partes[0] !== 'crates' || partes.length < 4 || partes[2] !== 'tests' || !removido.endsWith('.rs')) continue;
    const crate = partes.slice(0, 2).join('/');
    const aindaTemTeste = [...indice]
      .filter((c) => c.startsWith(`${crate}/`) && c.endsWith('.rs') && !c.includes('/tests/'))
      .some((c) => temTesteRust(c, indice, conteudo))
      || [...indice]
        .filter((c) => c.startsWith(`${crate}/tests/`) && c.endsWith('.rs'))
        .some((c) => /#\s*\[\s*(?:[A-Za-z_][\w]*::)?test(?:\s*\([^\n]*\))?\s*\]/.test(semComentariosRust(conteudo(c))));
    if (!aindaTemTeste) {
      for (const modulo of indice) {
        if (modulo.startsWith(`${crate}/`) && modulo.endsWith('.rs') && !modulo.includes('/tests/')) {
          achados.push({ arquivo: modulo, par: `teste Rust restante em ${crate}` });
        }
      }
    }
  }
  return achados;
}

function git(argumentos, opcoes = {}) {
  return execFileSync('git', argumentos, { maxBuffer: 256 * 1024 * 1024, ...opcoes });
}

function listar(raiz, argumentos) {
  return git(argumentos, { cwd: raiz, encoding: 'utf8' }).split('\0').filter(Boolean);
}

function principal() {
  const raiz = git(['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const alvo = process.argv[2] ? [`${process.argv[2]}...HEAD`] : ['--cached'];
  const caminhos = listar(raiz, ['diff', ...alvo, '--name-only', '--diff-filter=ACMR', '-z']);
  const removidos = listar(raiz, ['diff', ...alvo, '--name-only', '--diff-filter=D', '--no-renames', '-z']);
  // `git add -N` põe o arquivo no índice vazio, mas ele não entra no commit. `--ita-invisible-in-index` o mostra
  // como "A" no diff do disco contra o índice em qualquer versão do git (achado do CodeRabbit, PR #1).
  // Com `<base>`, o que vale é a árvore de HEAD: o stage do CI não conta (achado do CodeRabbit, PR #2).
  // `--no-renames`: sem ele, teste renomeado com `add -N` vira R (medido: R100) e sai deste conjunto, contando como rastreado.
  const soIntencao = new Set(listar(raiz, ['diff', '--ita-invisible-in-index', '--name-only', '--no-renames', '--diff-filter=A', '-z']));
  const rastreados = process.argv[2]
    ? listar(raiz, ['ls-tree', '-r', '-z', '--name-only', 'HEAD'])
    : listar(raiz, ['ls-files', '-z']).filter((c) => !soIntencao.has(c));
  // Conteúdo do que vai para o commit: o índice (stage) ou a árvore de HEAD (com <base>, no CI).
  const prefixo = process.argv[2] ? 'HEAD:' : ':';
  const conteudo = (caminho) => git(['show', `${prefixo}${caminho}`], { cwd: raiz, encoding: 'utf8' });
  const achados = verificar({ caminhos, removidos, rastreados, conteudo });
  if (achados.length === 0) return 0;
  process.stderr.write('COMMIT BLOQUEADO: arquivo de código sem teste irmão (AGENTS.md §Testes).\n');
  for (const a of achados) process.stderr.write(`  ${a.arquivo} — falta ${a.par}\n`);
  return 1;
}

// `.rs` de `crates/<c>/tests/` no disco, como caminhos relativos à raiz (o CLI lê o disco, não o índice).
function rsDeTestesNoDisco(crate) {
  const pasta = path.join(crate, 'tests');
  if (!fs.existsSync(pasta)) return [];
  return fs.readdirSync(pasta, { recursive: true }).map((nome) => `${crate}/tests/${String(nome).split(path.sep).join('/')}`);
}

// `--rs-tem-par <arquivo.rs>` (uso do testes-afetados.sh, na raiz do repositório): mesmo critério do pré-commit.
// rc 0 tem par, 1 não tem, 2 não consegue ler o arquivo.
function cliRsTemPar(arquivo) {
  if (!arquivo) {
    process.stderr.write('uso: verificar-par-teste.js --rs-tem-par <arquivo.rs>\n');
    return 2;
  }
  const caminho = arquivo.replace(/\\/g, '/');
  let texto;
  try {
    texto = fs.readFileSync(arquivo, 'utf8');
  } catch (erro) {
    process.stderr.write(`--rs-tem-par: não lê ${arquivo} (${erro.code || erro.message})\n`);
    return 2;
  }
  const crate = caminho.split('/').slice(0, 2).join('/');
  if (temTesteRust(caminho, rsDeTestesNoDisco(crate), (arquivo) => {
    try { return fs.readFileSync(arquivo, 'utf8'); } catch (_) { return texto; }
  })) return 0;
  process.stderr.write(`${caminho}: sem #[cfg(test)] fora de comentário nem arquivo .rs em ${crate}/tests/\n`);
  return 1;
}

if (require.main === module) {
  if (process.argv[2] === '--rs-tem-par') process.exit(cliRsTemPar(process.argv[3]));
  try {
    process.exit(principal());
  } catch (erro) {
    process.stderr.write(`COMMIT BLOQUEADO: a verificação falhou (${erro.message}).\n`);
    process.exit(1);
  }
}

module.exports = { verificar, parEsperado, temTesteRust };
