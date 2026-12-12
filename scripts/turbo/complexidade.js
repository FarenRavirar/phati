#!/usr/bin/env node
'use strict';
// Teto de complexidade cognitiva do Python alterado (AGENTS.md §Testes). Teto 15, o mesmo do S3776 do SonarQube Cloud,
// que segue a definição de Cognitive Complexity de G. Ann Campbell (SonarSource). A ferramenta é o complexipy 9.0.0,
// fixado em servidor/requirements-complexidade.txt, fora da imagem do app (doc: complexipy.com, "implements the
// Cognitive Complexity metric by G. Ann Campbell").
// Como achar o binário: PHATI_COMPLEXIPY (caminho absoluto) vence; depois .venv/bin/complexipy da raiz. Nunca o PATH:
// nome solto resolve por diretório gravável. Para instalar: `pip install --require-hashes --only-binary=:all: -r
// servidor/requirements-complexidade.txt`. Host sem wheel binário (ex.: aarch64 com Python 3.15) aponta PHATI_COMPLEXIPY
// para outro binário. Base: PHATI_BASE, padrão origin/dev.
// `--diff <base>` reprova só função nova ou que subiu contra a base: função antiga acima do teto, sem mudança, não reprova.
// É o "código novo ou alterado" do Sonar. Falha dura: rc diferente de 0 reprova; ferramenta ausente ou base inexistente sai com 2.
// Sem cache no Turborepo (task `complexidade`): o resultado depende da base, que não está nas entradas da tarefa.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const TETO = 15;
const BASE_PADRAO = 'origin/dev';
const RAIZ = path.join(__dirname, '..', '..');
// Pausa do gate pelo mantenedor (reversível): a chave existe só na VM, ignorada pelo git, então o CI nunca a tem.
const ARQUIVO_PAUSA = '.claude/complexidade-pausada';

// Com a chave, devolve a mensagem da pausa (o comando sai 0); sem ela, null e o gate segue como antes.
function pausaDe(raiz) {
  return fs.existsSync(path.join(raiz, ARQUIVO_PAUSA))
    ? `complexidade PAUSADA pelo mantenedor (remova ${ARQUIVO_PAUSA} para retomar)`
    : null;
}

// Só Python de servidor/. Migração entra: função nova em migração também conta (sem lista de isenção).
function arquivosPython(alterados) {
  return alterados.filter((caminho) => /^servidor\/.+\.py$/.test(caminho));
}

function argumentos(base, arquivos) {
  return ['--diff', base, '--max-complexity-allowed', String(TETO), '--plain', ...arquivos];
}

// Binário: PHATI_COMPLEXIPY absoluto vence; depois o venv da raiz (como o tipos). Sem nenhum dos dois, null: sai com 2.
// Sem busca no PATH (S4036): um nome solto resolveria por qualquer diretório do PATH.
function resolverBinario(env, raiz) {
  if (env.PHATI_COMPLEXIPY && path.isAbsolute(env.PHATI_COMPLEXIPY)) return env.PHATI_COMPLEXIPY;
  const noVenv = path.join(raiz, '.venv', 'bin', 'complexipy');
  return fs.existsSync(noVenv) ? noVenv : null;
}

// git em caminho fixo, sem busca no PATH (S4036). Sem nenhum dos candidatos, null: a barreira falha (sai com 2).
const GIT_FIXOS = ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'];
function resolverGit(candidatos = GIT_FIXOS) {
  return candidatos.find((candidato) => fs.existsSync(candidato)) ?? null;
}

// Arquivos alterados contra a base, incluindo o não commitado e o novo ainda sem git add. Apagado sai (não existe no disco).
function alteradosContraBase(raiz, base) {
  const git = resolverGit();
  if (!git) throw new Error('git não achado em caminho fixo');
  const contra = execFileSync(git, ['-C', raiz, 'diff', '--name-only', base], { encoding: 'utf8' });
  const novos = execFileSync(git, ['-C', raiz, 'ls-files', '--others', '--exclude-standard'], { encoding: 'utf8' });
  const lista = `${contra}\n${novos}`.split('\n').filter(Boolean);
  return [...new Set(lista)].filter((caminho) => fs.existsSync(path.join(raiz, caminho)));
}

// Devolve o código de saída: 0 passa, 1 reprova (rc do complexipy), 2 não rodou.
function executar({ raiz, base, binario, arquivos }) {
  if (arquivos.length === 0) {
    console.log(`complexidade: nenhum .py alterado contra ${base}; nada a medir`);
    return 0;
  }
  if (!binario) {
    console.error('complexidade: não rodou: sem binário. Instale servidor/requirements-complexidade.txt em .venv da raiz ou aponte PHATI_COMPLEXIPY (caminho absoluto).');
    return 2;
  }
  const r = spawnSync(binario, argumentos(base, arquivos), { cwd: raiz, stdio: 'inherit' });
  if (r.error) {
    console.error(`complexidade: não rodou (${r.error.code}): ${binario}. Instale servidor/requirements-complexidade.txt ou aponte PHATI_COMPLEXIPY.`);
    return 2;
  }
  if (r.status === 0) return 0;
  console.error(`complexidade: reprovado (teto ${TETO}, base ${base}), rc=${r.status}`);
  return r.status ?? 2;
}

module.exports = { TETO, ARQUIVO_PAUSA, pausaDe, arquivosPython, argumentos, resolverBinario, resolverGit, alteradosContraBase, executar };

if (require.main === module) {
  const pausa = pausaDe(RAIZ);
  if (pausa) {
    console.log(pausa);
    process.exitCode = 0;
    return;
  }
  const base = process.env.PHATI_BASE || BASE_PADRAO;
  let alterados;
  try {
    alterados = alteradosContraBase(RAIZ, base);
  } catch {
    console.error(`complexidade: git não leu as alterações contra ${base}: rode no CI da PR`);
    process.exitCode = 2;
    return;
  }
  process.exitCode = executar({
    raiz: RAIZ,
    base,
    binario: resolverBinario(process.env, RAIZ),
    arquivos: arquivosPython(alterados),
  });
}
