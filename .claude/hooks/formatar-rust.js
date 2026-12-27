#!/usr/bin/env node
// formatar-rust — PostToolUse(Edit|Write): formata só o arquivo .rs que a edição tocou, com o rustfmt e a edição do projeto.
//
// Regra: o `cargo fmt --check` do CI reprova .rs sem formatação; o hook corrige no turno, antes do commit.
// Escopo: arquivo .rs que existe dentro do repositório ou de um worktree dele (mesmo git common dir). Fora disso, em
// `target/` ou com outra extensão, nada é escrito. Só o arquivo: o conteúdo vai ao rustfmt pela entrada padrão e o
// resultado volta ao mesmo arquivo, então `mod filho;` não leva os filhos junto (medido em 2026-12-27 com rustfmt 1.11.0:
// `--emit stdout` pela entrada padrão não alterou o filho.rs).
// Falha (rustfmt ausente, erro de sintaxe, git fora do ar) vira aviso em additionalContext e não bloqueia: a edição já foi feita.
// O caminho entra como argumento de processo, nunca como texto de shell.
//
// Decisão: PostToolUse que reescreve só o arquivo editado · fonte: https://code.claude.com/docs/en/hooks.md (PostToolUse,
// additionalContext) e medição local do rustfmt (acima) · escalável: um molde para todo .rs do repositório e de worktree,
// sem lista de pastas · robusto: falha aberta, sem shell, escrita só no arquivo editado · dinâmico: a edição e o
// rustfmt.toml vêm do próprio projeto, não de código.

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { lerPayload } = require(path.join(__dirname, 'ler-payload.js'));

const RAIZ = path.resolve(__dirname, '..', '..');
const RUSTFMT_PADRAO = path.join(os.homedir(), '.cargo', 'bin', 'rustfmt');
const TIMEOUT_RUSTFMT_MS = 20000;

function git(cwd, argumentos) {
  const resultado = spawnSync('git', ['-C', cwd, ...argumentos], {
    encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (resultado.error || resultado.status !== 0) return null;
  return String(resultado.stdout).trim();
}

// Git common dir: igual no repositório principal e em cada worktree; null fora de git.
function commonDe(cwd) {
  const saida = git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  return saida ? path.resolve(saida) : null;
}

// Raiz do repositório ou worktree que contém o arquivo, só se for o mesmo repositório do projeto; senão null.
function raizDoProjetoDe(arquivo, raiz) {
  const topo = git(path.dirname(arquivo), ['rev-parse', '--show-toplevel']);
  if (!topo) return null;
  const top = path.resolve(topo);
  const commonProjeto = commonDe(raiz);
  if (!commonProjeto || commonDe(top) !== commonProjeto) return null;
  const relativo = path.relative(top, arquivo).split(path.sep);
  if (relativo.includes('..') || relativo.includes('target')) return null;
  return top;
}

// Argumentos do rustfmt que vêm do projeto: rustfmt.toml da raiz e a edição dele.
function argumentosDoProjeto(top) {
  const cfg = path.join(top, 'rustfmt.toml');
  let conteudo = null;
  try { conteudo = fs.readFileSync(cfg, 'utf8'); } catch { return []; }
  const edicao = /^\s*edition\s*=\s*"(\d{4})"/m.exec(conteudo);
  return ['--config-path', cfg, ...(edicao ? ['--edition', edicao[1]] : [])];
}

function primeirasLinhas(texto, n = 3) {
  return String(texto || '').trim().split('\n').slice(0, n).join(' | ');
}

// Formata o arquivo. Devolve { status: 'formatado' | 'ja_formatado' | 'ignorado' | 'aviso', mensagem? }.
function formatar(arquivo, deps = {}) {
  const raiz = deps.raiz || RAIZ;
  const rustfmt = deps.rustfmt || (fs.existsSync(RUSTFMT_PADRAO) ? RUSTFMT_PADRAO : 'rustfmt');
  const alvo = path.resolve(arquivo);
  if (path.extname(alvo) !== '.rs') return { status: 'ignorado' };
  let eArquivo = false;
  try { eArquivo = fs.statSync(alvo).isFile(); } catch { return { status: 'ignorado' }; }
  if (!eArquivo) return { status: 'ignorado' };
  const top = raizDoProjetoDe(alvo, raiz);
  if (!top) return { status: 'ignorado' };
  const rel = path.relative(top, alvo).split(path.sep).join('/');
  const original = fs.readFileSync(alvo, 'utf8');
  const resultado = spawnSync(rustfmt, ['--emit', 'stdout', ...argumentosDoProjeto(top)], {
    cwd: top, input: original, encoding: 'utf8', timeout: TIMEOUT_RUSTFMT_MS, stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (resultado.error) {
    return { status: 'aviso', mensagem: `rustfmt não rodou em ${rel} (${resultado.error.code || resultado.error.message}); arquivo não formatado.` };
  }
  if (resultado.status !== 0) {
    return { status: 'aviso', mensagem: `rustfmt recusou ${rel} (rc ${resultado.status}); arquivo intacto. ${primeirasLinhas(resultado.stderr)}` };
  }
  if (resultado.stdout === original) return { status: 'ja_formatado' };
  fs.writeFileSync(alvo, resultado.stdout, 'utf8');
  return { status: 'formatado' };
}

function analisar(entrada, deps = {}) {
  if (!entrada || typeof entrada !== 'object') return null;
  if (entrada.tool_name !== 'Edit' && entrada.tool_name !== 'Write') return null;
  const alvo = entrada.tool_input && entrada.tool_input.file_path;
  if (typeof alvo !== 'string' || alvo === '') return null;
  return formatar(alvo, deps);
}

module.exports = { analisar, formatar, argumentosDoProjeto, raizDoProjetoDe };

if (require.main === module) {
  lerPayload((raw) => {
    let entrada;
    try { entrada = JSON.parse(raw); } catch { process.exit(0); }
    try {
      const resultado = analisar(entrada);
      if (resultado && resultado.status === 'aviso') {
        process.stdout.write(`${JSON.stringify({
          hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: `[formatar-rust] ${resultado.mensagem}` },
        })}\n`);
      }
    } catch { /* falha aberta: a formatação nunca quebra a edição */ }
    process.exit(0);
  });
}
