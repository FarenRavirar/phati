#!/usr/bin/env node
// analise-antes-gate — PreToolUse(Bash): NEGA delegacao de implementacao antes de ler
// as skills interrogate e blast-radius do .agents/skills/.
//
// Quando o comando chama os wrappers de executor (phati-executor-deepseek,
// phati-executor-codex ou phati-executor-hermes), exige no transcript da sessao a
// leitura dos dois SKILL.md (Read ou `rtk read` unico). Isencoes: comando com
// --aprovado (commit, push, PR) e tarefa que comeca com "Tarefa SOMENTE LEITURA" ou
// "Tarefa somente leitura".
//
// Falha fechada: payload invalido, JSON quebrado, transcript ausente ou ilegivel,
// timeout e erro inesperado negam com a instrucao do que fazer. O hook nunca deve
// deixar passar delegacao sem a analise por causa de um erro de leitura.
//
// Teste em analise-antes-gate.test.js.

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { percorrer } = require(path.join(__dirname, 'shell-analise.js'));

const WRAPPERS = new Set(['phati-executor-deepseek', 'phati-executor-codex', 'phati-executor-hermes']);
const SKILLS = ['interrogate', 'blast-radius'];
const RAIZ_PROJETO = path.resolve(__dirname, '..', '..');
const PRAZO_MS_PADRAO = 2000;
const MSG = '[analise-antes-gate] Leia .agents/skills/interrogate/SKILL.md e .agents/skills/blast-radius/SKILL.md e aplique as duas antes de delegar implementacao.';
const RTK_READ_SKILL = /^rtk read( +-\S+)* +(?:"|')?(\S*\.agents\/skills\/([^/\s"']+)\/SKILL\.md)(?:"|')?$/;
const COMANDO_ENCADEADO = /[;&|`<>\r\n]|\$\(/;

function prazoMs() {
  const n = Number(process.env.PHATI_ANALISE_PRAZO_MS);
  return Number.isInteger(n) && n > 0 && n <= 10000 ? n : PRAZO_MS_PADRAO;
}

function separarArgs(args) {
  const posicionais = [];
  const flags = new Set();
  const comValor = new Set(['--model', '--provider', '--perfil', '--prazo', '--timeout']);
  let i = 0;
  while (i < args.length) {
    const t = args[i];
    if (t === '--aprovado') {
      flags.add('--aprovado');
      i += 2;
      continue;
    }
    if (t.startsWith('--aprovado=')) {
      flags.add('--aprovado');
      i += 1;
      continue;
    }
    if (t.startsWith('-')) {
      flags.add(t);
      i += comValor.has(t) ? 2 : 1;
      continue;
    }
    posicionais.push(t);
    i += 1;
  }
  return { posicionais, flags };
}

function analisarInvocacoes(comando) {
  const invocacoes = [];
  percorrer(comando, [process.cwd()], (cmd) => {
    if (cmd && cmd.profundidade) {
      if (/phati-executor-(?:deepseek|codex|hermes)/.test(cmd.texto || '')) {
        invocacoes.push({ wrapper: 'aninhado', posicionais: [], flags: new Set(), forcada: true });
      }
      return;
    }
    if (!cmd || !WRAPPERS.has(cmd.nome)) return;
    const palavras = cmd.palavras.map((p) => p.v);
    const { posicionais, flags } = separarArgs(palavras);
    invocacoes.push({ wrapper: cmd.nome, posicionais, flags, forcada: false });
  });
  return invocacoes;
}

function tarefaSomenteLeitura(tarefa) {
  return typeof tarefa === 'string'
    && /^\s*Tarefa (?:SOMENTE LEITURA|somente leitura)(?:\b|$)/.test(tarefa);
}

function invocacaoIsenta(inv) {
  if (inv.forcada) return false;
  if (inv.flags.has('--aprovado')) return true;
  const tarefa = inv.posicionais[inv.posicionais.length - 1];
  return tarefaSomenteLeitura(tarefa);
}

function lerSkills(transcriptPath) {
  if (typeof transcriptPath !== 'string' || transcriptPath.trim() === '') {
    return { erro: 'transcript ausente' };
  }
  const caminho = transcriptPath.startsWith('~')
    ? path.join(process.env.HOME || os.homedir(), transcriptPath.slice(1))
    : transcriptPath;
  let conteudo;
  try {
    conteudo = fs.readFileSync(caminho, 'utf8');
  } catch (erro) {
    return { erro: `transcript ausente ou ilegível (${erro.code || erro.message})` };
  }
  const achadas = new Set();
  for (const linha of conteudo.split('\n')) {
    if (linha.trim() === '') continue;
    let obj;
    try {
      obj = JSON.parse(linha);
    } catch {
      return { erro: 'transcript ilegível (JSON quebrado)' };
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      return { erro: 'transcript ilegível (formato inesperado)' };
    }
    const blocos = obj.message && Array.isArray(obj.message.content) ? obj.message.content : [];
    for (const b of blocos) {
      if (!b || b.type !== 'tool_use' || !b.input) continue;
      if (b.name === 'Read' && typeof b.input.file_path === 'string') {
        const m = b.input.file_path.replace(/\\/g, '/').match(/\.agents\/skills\/([^/]+)\/SKILL\.md$/);
        if (m && SKILLS.includes(m[1])) achadas.add(m[1]);
      }
      if (b.name === 'Bash' && typeof b.input.command === 'string') {
        const comando = b.input.command.trim();
        if (!COMANDO_ENCADEADO.test(comando)) {
          const m = comando.match(RTK_READ_SKILL);
          if (m && SKILLS.includes(m[3])) achadas.add(m[3]);
        }
      }
    }
  }
  return { achadas };
}

function skillsFaltando(raiz) {
  return SKILLS.filter((s) => {
    try {
      return !fs.statSync(path.join(raiz, '.agents', 'skills', s, 'SKILL.md')).isFile();
    } catch {
      return true;
    }
  });
}

function decidir(entrada, opcoes = {}) {
  if (!entrada || typeof entrada !== 'object' || Array.isArray(entrada)) {
    return `${MSG} Motivo: payload inválido.`;
  }
  if (typeof entrada.tool_name !== 'string' || entrada.tool_name === '') {
    return `${MSG} Motivo: payload inválido (tool_name).`;
  }
  if (entrada.tool_name !== 'Bash') return null;
  const input = entrada.tool_input;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return `${MSG} Motivo: payload inválido (tool_input).`;
  }
  if (typeof input.command !== 'string' || input.command.trim() === '') {
    return `${MSG} Motivo: payload inválido (command).`;
  }
  const invocacoes = analisarInvocacoes(input.command);
  if (invocacoes.length === 0) return null;
  if (invocacoes.every(invocacaoIsenta)) return null;

  const raiz = opcoes.raiz || process.env.PHATI_ANALISE_RAIZ || process.env.CLAUDE_PROJECT_DIR || RAIZ_PROJETO;
  const ausentes = skillsFaltando(raiz);
  if (ausentes.length) {
    return `${MSG} Motivo: skill ausente em .agents/skills/: ${ausentes.join(' e ')} (falha fechada).`;
  }

  const lidas = lerSkills(entrada.transcript_path);
  if (lidas.erro) return `${MSG} Motivo: ${lidas.erro}.`;
  const faltam = SKILLS.filter((s) => !lidas.achadas.has(s));
  if (faltam.length) return `${MSG} Faltou ler: ${faltam.join(' e ')}.`;
  return null;
}

let emitido = false;
function emitir(motivo) {
  if (emitido) return;
  emitido = true;
  console.log(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: motivo,
    },
  }));
}

if (require.main === module) {
  process.on('uncaughtException', (erro) => {
    emitir(`${MSG} Motivo: erro inesperado (${erro && erro.message ? erro.message : 'desconhecido'}).`);
    process.exit(0);
  });

  let decidido = false;
  let timer;
  const concluir = (raw, erroLeitura) => {
    if (decidido) return;
    decidido = true;
    clearTimeout(timer);
    try {
      if (erroLeitura) {
        emitir(`${MSG} Motivo: ${erroLeitura}.`);
        process.exit(0);
      }
      let entrada;
      try {
        entrada = JSON.parse(raw);
      } catch {
        emitir(`${MSG} Motivo: payload inválido (JSON quebrado).`);
        process.exit(0);
      }
      const motivo = decidir(entrada);
      if (motivo) emitir(motivo);
      process.exit(0);
    } catch (erro) {
      emitir(`${MSG} Motivo: erro inesperado (${erro && erro.message ? erro.message : 'desconhecido'}).`);
      process.exit(0);
    }
  };

  timer = setTimeout(() => concluir('', 'timeout na leitura do payload'), prazoMs());
  if (typeof timer.unref === 'function') timer.unref();
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { raw += chunk; });
  process.stdin.on('end', () => concluir(raw, null));
  process.stdin.on('close', () => concluir(raw, null));
  process.stdin.on('error', () => concluir(raw, 'erro de leitura do payload'));
}

module.exports = { decidir, analisarInvocacoes, lerSkills, tarefaSomenteLeitura, skillsFaltando, SKILLS };
