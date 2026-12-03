#!/usr/bin/env node
'use strict';
// Barreira de pré-commit das migrações (spec 009 R4 e R5; AGENTS.md §Código).
//
// Pega as migrações adicionadas ou modificadas no índice e roda `python3 -m comum.compat_migracao` sobre o conteúdo do
// índice (o blob), não sobre o disco. Copia para um diretório temporário só essas migrações, como estão no índice e com o
// mesmo caminho relativo: o verificador não lê as migrações vizinhas. `--no-renames` faz a migração renomeada aparecer como
// adição (AM), senão um rename alterado sairia como R e escaparia da checagem. rc 1 e 2 bloqueiam; rc 3 passa com aviso
// (marcador de caminho antigo: exige parada do site e aprovação do mantenedor). python3 ausente bloqueia (falha fechada).
// Sem migração no commit, sai 0 sem chamar o python.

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

// Copia para um diretório temporário só as migrações `alvos`, como estão no índice, e roda o verificador sobre elas.
function verificarNoIndice(raiz, alvos, python) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-migracoes-'));
  try {
    for (const arquivo of alvos) {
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
  const migracoes = listar(raiz, ['diff', '--cached', '--name-only', '--no-renames', '--diff-filter=AM', '-z']).filter(ehMigracao);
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
