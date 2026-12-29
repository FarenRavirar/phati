#!/usr/bin/env node
// segredos-gate — PreToolUse(Read|Grep|Glob|Edit|Write|Bash): nega ler ou alterar segredo
// (~/.secrets, auth.json do OpenCode, .env). Vale para a sessão principal e para o executor
// externo: o adaptador-executor roda os PreToolUse de settings.json também no processo do
// OpenCode. Limite: o gate só enxerga o que aparece no caminho ou no comando; leitura por
// interpretador (`python -c open(...)`) não é coberta e segue dependendo do isolamento do
// wrapper (PHATI_SKIP_SYSTEMD_RUN=0), medido por teste, não garantido pelo hook.

'use strict';

const path = require('node:path');
const { lerPayload } = require(path.join(__dirname, 'ler-payload.js'));

const LEITORES_DE_ARQUIVO = new Set(['cat', 'head', 'tail', 'less', 'more', 'grep', 'rg', 'sed', 'awk', 'xxd', 'od', 'strings', 'base64', 'cp', 'tee', 'source', 'python', 'python3', 'node', 'jq', 'bat', 'ls', 'find']);
// Git e gh recebem texto livre (mensagem de commit, corpo de PR): só caminho com barra ou til conta.
const TEXTO_LIVRE = new Set(['git', 'gh']);

// Chave SSH (~/.ssh/*), certificado e chave privada (*.pem, *.key) são segredo. A base sem
// ponto inicial deixa de fora o token `\.key` de um regex, que não é arquivo.
function ehSegredo(alvo) {
  if (typeof alvo !== 'string' || alvo === '') return false;
  const partes = alvo.split(/[\\/]/);
  const base = partes[partes.length - 1];
  if (partes.includes('.secrets') || partes.includes('.ssh')) return true;
  if (/^[^.].*\.(pem|key)$/.test(base)) return true;
  if (base === 'auth.json') return true;
  if (base === '.env') return true;
  return base.startsWith('.env.') && !base.startsWith('.env.example');
}

function verbo(tokens) {
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_]\w*=/.test(tokens[i])) i += 1;
  if (tokens[i] === 'rtk') i += tokens[i + 1] === 'bypass' ? 2 : 1;
  return tokens[i];
}

function comandoSecreto(comando) {
  const tokens = comando.split(/[\s'"`;&|()<>=]+/).filter(Boolean);
  const nome = path.basename(verbo(tokens) || '');
  const textoLivre = TEXTO_LIVRE.has(nome);
  return tokens.some((t) => ehSegredo(t) && (!textoLivre || /[\\/~]/.test(t)));
}

// Incidente (2026-12-27): `docker inspect` sem filtro imprimiu POSTGRES_PASSWORD e PHATI_BANCO_APP_SENHA
// do contêiner de homologação. Barreira: docker inspect só com --format/-f que não toque Config/Env nem o
// objeto inteiro; docker compose config e docker exec com env/printenv são negados. Separadores e aspas
// são lidos como o shell lê (`;`, `&&`, `|`, `(`, quebra de linha), e palavra com espaço entre aspas é
// reanalisada como comando (ssh/sh -c). git, gh, echo e printf não entram (texto livre).
// shortcut: docker com opção global antes do subcomando (`docker -H x compose config`) não é visto.
const SEPARADORES_SHELL = new Set([';', '&', '|', '\n', '(', ')']);
const TEXTO_SEM_COMANDO = new Set(['git', 'gh', 'echo', 'printf']);
const FLAGS_COMPOSE_COM_VALOR = new Set(['-f', '--file', '-p', '--project-name', '--env-file', '--profile', '--project-directory', '--parallel', '--ansi']);

function segmentosDoComando(cmd) {
  const segs = [];
  let seg = [];
  let palavra = null;
  let aspa = null;
  const fechaPalavra = () => { if (palavra !== null) { seg.push(palavra); palavra = null; } };
  const fechaSegmento = () => { fechaPalavra(); if (seg.length) segs.push(seg); seg = []; };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (aspa) {
      if (c === aspa) aspa = null;
      else if (c === '\\' && aspa === '"' && i + 1 < cmd.length) palavra += cmd[++i];
      else palavra += c;
      continue;
    }
    if (c === '"' || c === "'") { aspa = c; palavra = palavra ?? ''; continue; }
    if (c === '\\' && i + 1 < cmd.length) { palavra = (palavra ?? '') + cmd[++i]; continue; }
    if (/\s/.test(c) && c !== '\n') { fechaPalavra(); continue; }
    if (SEPARADORES_SHELL.has(c)) { fechaSegmento(); continue; }
    palavra = (palavra ?? '') + c;
  }
  fechaSegmento();
  return segs;
}

function verboDoSegmento(palavras) {
  let i = 0;
  while (i < palavras.length && /^[A-Za-z_]\w*=/.test(palavras[i])) i += 1;
  if (palavras[i] === 'rtk') i += palavras[i + 1] === 'bypass' ? 2 : 1;
  return path.basename(palavras[i] ?? '');
}

function motivoCompose(args) {
  for (let i = 0; i < args.length; i += 1) {
    const w = args[i];
    if (w.startsWith('-')) { if (FLAGS_COMPOSE_COM_VALOR.has(w)) i += 1; continue; }
    return w === 'config' ? 'docker compose config imprime o arquivo com as senhas' : null;
  }
  return null;
}

function motivoInspect(args) {
  let valor;
  for (let i = 0; i < args.length && valor === undefined; i += 1) {
    const w = args[i];
    if (w === '--format' || w === '-f') valor = args[i + 1] ?? null;
    else if (w.startsWith('--format=')) valor = w.slice('--format='.length);
    else if (/^-f./.test(w)) valor = w.slice(2);
  }
  if (valor === undefined || valor === null) return 'docker inspect sem --format/-f imprime Config.Env com as senhas';
  if (/\.Config\b|\.Env\b|json\s+\.|\{\{\s*\.\s*(\}\}|\|)|[$`]/.test(valor)) {
    return 'docker inspect com formato que alcança Config/Env ou o objeto inteiro';
  }
  return null;
}

function motivoDocker(nome, args) {
  if (nome === 'docker-compose') return motivoCompose(args);
  const sub = args[0];
  if (sub === 'compose') return motivoCompose(args.slice(1));
  if (sub === 'exec') {
    return args.some((w) => ['env', 'printenv'].includes(path.basename(w)))
      ? 'docker exec com env/printenv imprime as variáveis do contêiner' : null;
  }
  if (sub === 'inspect') return motivoInspect(args.slice(1));
  if (['container', 'image', 'network', 'volume'].includes(sub) && args[1] === 'inspect') return motivoInspect(args.slice(2));
  return null;
}

function comandoExpoeSegredo(cmd, profundidade = 0) {
  for (const palavras of segmentosDoComando(cmd)) {
    if (TEXTO_SEM_COMANDO.has(verboDoSegmento(palavras))) continue;
    for (let k = 0; k < palavras.length; k += 1) {
      const nome = path.basename(palavras[k]);
      if (nome !== 'docker' && nome !== 'docker-compose') continue;
      const motivo = motivoDocker(nome, palavras.slice(k + 1));
      if (motivo) return motivo;
    }
    if (profundidade < 3) {
      for (const w of palavras) {
        if (!/\s/.test(w)) continue;
        const motivo = comandoExpoeSegredo(w, profundidade + 1);
        if (motivo) return motivo;
      }
    }
  }
  return null;
}

function decidir(entrada) {
  if (!entrada || typeof entrada !== 'object') return null;
  const input = entrada.tool_input && typeof entrada.tool_input === 'object' ? entrada.tool_input : {};
  const ferramenta = entrada.tool_name;
  if (ferramenta === 'Bash') {
    if (typeof input.command === 'string' && comandoSecreto(input.command)) {
      return '[segredos-gate] comando toca segredo (~/.secrets, auth.json ou .env); negado. Peça ao mantenedor se for preciso.';
    }
    const expoe = typeof input.command === 'string' ? comandoExpoeSegredo(input.command) : null;
    if (expoe) return `[segredos-gate] ${expoe}; negado. Use docker inspect --format com campo sem Config/Env.`;
    return null;
  }
  if (['Read', 'Grep', 'Glob', 'Edit', 'Write'].includes(ferramenta)) {
    const alvo = input.file_path ?? input.notebook_path ?? input.path;
    if (ehSegredo(alvo)) {
      return `[segredos-gate] ${ferramenta} em segredo (${String(alvo).split(path.sep).join('/')}); negado.`;
    }
  }
  return null;
}

module.exports = { decidir, ehSegredo, comandoSecreto };

if (require.main === module) {
  lerPayload((raw) => {
    let entrada;
    try {
      entrada = JSON.parse(raw);
    } catch {
      process.exit(0); // payload malformado não derruba o turno
    }
    const motivo = decidir(entrada);
    if (motivo) {
      console.log(JSON.stringify({
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: motivo },
      }));
    }
    process.exit(0);
  });
}
