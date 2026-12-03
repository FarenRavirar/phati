#!/usr/bin/env node
'use strict';
// Barreira de pré-commit das migrações (spec 009 R4 e R5; AGENTS.md §Código).
//
// Pega as migrações adicionadas ou modificadas no índice e roda `python3 -m comum.compat_migracao` sobre o conteúdo do
// índice (o blob), não sobre o disco. O verificador lê as migrações anteriores da pasta (a troca de unicidade depende
// delas), então o hook copia para um diretório temporário todas as migrações `.py` das pastas envolvidas, como estão no
// índice. rc 1 e 2 bloqueiam; rc 3 passa com aviso (marcador de caminho antigo: exige parada do site e aprovação do
// mantenedor). python3 ausente bloqueia (falha fechada). Sem migração no commit, sai 0 sem chamar o python.

const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MIGRACAO = /^servidor\/[^/]+\/migrations\/[0-9][^/]*\.py$/;
const TAMANHO_MAXIMO_SAIDA = 256 * 1024 * 1024;

function ehMigracao(caminho) {
  return MIGRACAO.test(caminho.replace(/\\/g, '/'));
}

// Decide pelo rc do verificador. `erro` é o código do spawn (ENOENT quando o python não existe).
function decidir({ status, erro, saida = '' }) {
  if (erro) {
    return { bloqueia: true, mensagem: `python3 ausente ou não executável (${erro}): as migrações não podem ser verificadas.` };
  }
  if (status === 0) return { bloqueia: false, mensagem: '' };
  if (status === 3) {
    return {
      bloqueia: false,
      mensagem: `AVISO: migração marcada com "# bluegreen: incompativel-por-design" exige parada do site e aprovação do mantenedor.\n${saida}`,
    };
  }
  return { bloqueia: true, mensagem: saida || `o verificador saiu com rc ${status}` };
}

function git(argumentos, cwd, codificacao) {
  return execFileSync('git', argumentos, { cwd, encoding: codificacao, maxBuffer: TAMANHO_MAXIMO_SAIDA });
}

function listar(cwd, argumentos) {
  return git(argumentos, cwd, 'utf8').split('\0').filter(Boolean);
}

// Copia para um diretório temporário as migrações do índice das pastas envolvidas e roda o verificador sobre `alvos`.
function verificarNoIndice(raiz, alvos, python) {
  const pastas = [...new Set(alvos.map((caminho) => path.posix.dirname(caminho)))];
  const contexto = new Set();
  for (const pasta of pastas) {
    for (const arquivo of listar(raiz, ['ls-files', '-z', '--', pasta])) {
      if (arquivo.endsWith('.py')) contexto.add(arquivo);
    }
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-migracoes-'));
  try {
    for (const arquivo of contexto) {
      const destino = path.join(dir, arquivo);
      fs.mkdirSync(path.dirname(destino), { recursive: true });
      fs.writeFileSync(destino, git(['show', `:${arquivo}`], raiz, 'buffer'));
    }
    const resultado = spawnSync(python, ['-m', 'comum.compat_migracao', ...alvos], {
      cwd: dir,
      env: { ...process.env, PYTHONPATH: path.join(raiz, 'servidor'), PYTHONIOENCODING: 'utf-8' },
      encoding: 'utf8',
    });
    return decidir({
      status: resultado.status,
      erro: resultado.error && resultado.error.code,
      saida: `${resultado.stdout || ''}${resultado.stderr || ''}`,
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function principal(python = 'python3') {
  const raiz = git(['rev-parse', '--show-toplevel'], process.cwd(), 'utf8').trim();
  const migracoes = listar(raiz, ['diff', '--cached', '--name-only', '--diff-filter=AM', '-z']).filter(ehMigracao);
  if (migracoes.length === 0) return 0;
  const decisao = verificarNoIndice(raiz, migracoes, python);
  if (!decisao.bloqueia) {
    if (decisao.mensagem) process.stderr.write(`${decisao.mensagem}\n`);
    return 0;
  }
  process.stderr.write('COMMIT BLOQUEADO: migração incompatível com a versão no ar (spec 009 R4 e R5). Torne a migração aditiva: coluna nula ou com db_default, sem remover, renomear nem estreitar na mesma entrega.\n');
  process.stderr.write(`${decisao.mensagem}\n`);
  return 1;
}

if (require.main === module) {
  try {
    process.exit(principal());
  } catch (erro) {
    process.stderr.write(`COMMIT BLOQUEADO: a verificação de migrações falhou (${erro.message}).\n`);
    process.exit(1);
  }
}

module.exports = { ehMigracao, decidir, principal };
