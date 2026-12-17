#!/usr/bin/env node
// aprendizado-vira-barreira — PostToolUse(Edit|Write): cobra que todo erro novo ou alterado em `.specify/memory/errors.md`
// traga a linha `Barreira:` com a barreira executável que o impede (AGENTS.md §Erros conhecidos).
//
// Formato medido em errors.md (2026-12-02): uma linha por entrada, `- \`E###\` — sintoma · causa · solução`, com ` · `
// separando os campos. A barreira entra na mesma linha, como `Barreira: <caminho>` (arquivo que existe no repositório
// phati-dev: teste, pré-commit, hook ou verificação) ou `Barreira: nenhuma` seguido do motivo medido.
// Entrada que já estava no HEAD do arquivo não é cobrada; só as linhas novas ou alteradas.
//
// Decisão: hook PostToolUse com decision "block" (o agente completa a entrada) · fonte:
// https://code.claude.com/docs/en/hooks (PostToolUse: decision "block" com reason) · escalável: a mesma checagem de
// existência de caminho para todo erro · robusto: a comparação é com o HEAD do git, não com o disco antes da edição;
// falha aberta quando o git não responde · dinâmico: o caminho é conferido no disco, sem lista de barreiras.
//
// Raiz do repositório phati-dev por `__dirname`. O arquivo pode estar no symlink `.specify` (phati-dev) ou no
// repositório privado phati-specs: o hook lê o caminho real e compara com o HEAD desse repositório.

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { lerPayload } = require(path.join(__dirname, 'ler-payload.js'));

const RAIZ = path.resolve(__dirname, '..', '..');
const ERROS = /(^|\/)\.specify\/memory\/errors\.md$/;
const ENTRADA = /^- `E\d{3}`/;
const BARREIRA = /Barreira:\s*(.*)$/;

// Linhas de entrada (`- \`E###\``) de um texto.
function entradas(texto) {
  return String(texto).split('\n').filter((linha) => ENTRADA.test(linha));
}

// Devolve o problema da linha, ou null quando a barreira é válida.
function problemaDeBarreira(linha, raiz = RAIZ) {
  const casamento = BARREIRA.exec(linha);
  if (!casamento) return 'falta o campo `Barreira:` na linha';
  const alvo = casamento[1].trim();
  if (alvo === '') return 'o campo `Barreira:` está vazio';
  if (/^nenhuma\b/i.test(alvo)) {
    const motivo = alvo.replace(/^nenhuma\b/i, '').replace(/^[\s—\-:.,·]+/, '');
    return motivo.length >= 3 ? null : '`Barreira: nenhuma` precisa do motivo medido depois da palavra';
  }
  const caminho = alvo.split(/\s+/)[0].replace(/[`.,;)]+$/, '');
  if (!caminho) return 'o campo `Barreira:` não tem caminho';
  if (!fs.existsSync(path.join(raiz, caminho))) return `a barreira aponta para ${caminho}, que não existe no repositório`;
  return null;
}

// Conteúdo do arquivo no HEAD do seu repositório; vazio quando o arquivo é novo ou o git não responde.
function conteudoNoHead(arquivoReal) {
  try {
    const dir = path.dirname(arquivoReal);
    const topo = execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
    const relativo = path.relative(topo, arquivoReal).split(path.sep).join('/');
    return execFileSync('git', ['-C', topo, 'show', `HEAD:${relativo}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return '';
  }
}

// Núcleo: devolve o `reason` do bloqueio, ou null. `atual` é o texto do arquivo depois da edição; `base` é o HEAD.
function analisar(atual, base) {
  const jaExistia = new Set(entradas(base));
  const novas = entradas(atual).filter((linha) => !jaExistia.has(linha));
  const problemas = [];
  for (const linha of novas) {
    const problema = problemaDeBarreira(linha);
    if (problema) problemas.push(`${linha.slice(0, 60)}… — ${problema}`);
  }
  if (problemas.length === 0) return null;
  return 'Entrada nova ou alterada em errors.md sem barreira executável (AGENTS.md §Erros conhecidos). Complete a linha '
    + '`Barreira:` com o arquivo que impede o erro (teste, pré-commit, hook ou restrição no banco), ou `Barreira: nenhuma` '
    + 'com o motivo medido:\n' + problemas.map((p) => `- ${p}`).join('\n');
}

// Varredura completa (`--todos`): devolve os problemas de todas as entradas do arquivo, inclusive as antigas.
function problemasDeTodas(texto, raiz = RAIZ) {
  const problemas = [];
  for (const linha of entradas(texto)) {
    const problema = problemaDeBarreira(linha, raiz);
    if (problema) problemas.push(`${linha.slice(0, 60)}… — ${problema}`);
  }
  return problemas;
}

function contar(texto, raiz = RAIZ) {
  const linhas = entradas(texto);
  let comBarreira = 0;
  let nenhuma = 0;
  let semCampo = 0;
  for (const linha of linhas) {
    if (!BARREIRA.test(linha)) { semCampo += 1; continue; }
    comBarreira += 1;
    if (/Barreira:\s*nenhuma\b/i.test(linha)) nenhuma += 1;
  }
  return { total: linhas.length, comBarreira, nenhuma, semCampo, problemas: problemasDeTodas(texto, raiz).length };
}

function decidir(entrada) {
  const alvo = entrada?.tool_input?.file_path;
  if (typeof alvo !== 'string' || !ERROS.test(alvo.replace(/\\/g, '/'))) return null;
  let atual;
  let arquivoReal;
  try {
    arquivoReal = fs.realpathSync(alvo);
    atual = fs.readFileSync(arquivoReal, 'utf8');
  } catch {
    return null;
  }
  const motivo = analisar(atual, conteudoNoHead(arquivoReal));
  return motivo ? { decision: 'block', reason: motivo } : null;
}

module.exports = { analisar, problemaDeBarreira, problemasDeTodas, contar, entradas, decidir, RAIZ };

if (require.main === module) {
  if (process.argv.includes('--todos')) {
    const i = process.argv.indexOf('--todos');
    const arg = process.argv[i + 1];
    const alvo = arg && !arg.startsWith('--') ? arg : path.join(RAIZ, '.specify', 'memory', 'errors.md');
    try {
      const real = fs.realpathSync(alvo);
      const texto = fs.readFileSync(real, 'utf8');
      const c = contar(texto);
      const problemas = problemasDeTodas(texto);
      process.stdout.write(`errors: ${c.total} entradas, ${c.comBarreira} com Barreira, ${c.nenhuma} nenhuma, ${c.semCampo} sem Barreira\n`);
      for (const p of problemas) process.stdout.write(`- ${p}\n`);
      process.exit(problemas.length === 0 ? 0 : 1);
    } catch (erro) {
      process.stderr.write(`aprendizado-vira-barreira --todos: ${erro.message}\n`);
      process.exit(1);
    }
  }
  lerPayload((raw) => {
    let entrada;
    try { entrada = JSON.parse(raw); } catch { process.exit(0); }
    if (!entrada || typeof entrada !== 'object') process.exit(0);
    try {
      const resultado = decidir(entrada);
      if (resultado) process.stdout.write(`${JSON.stringify(resultado)}\n`);
    } catch { /* falha aberta: a cobrança nunca quebra a edição */ }
    process.exit(0);
  });
}
