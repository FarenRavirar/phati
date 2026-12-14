#!/usr/bin/env node
// revisao-pedida-gate — nega a rotina de revisão da PR sem pedido do mantenedor no prompt do chat.
//
// Regra do mantenedor (2026-12-14): a Skill `rotina-revisao-pr` e os comentários `@codex review` /
// `@coderabbitai full review` (`gh pr comment`) só rodam quando ELE pede no chat; abrir ou atualizar
// PR nunca dispara. O estado vem do UserPromptSubmit (fala do mantenedor), nunca de texto do agente.
// Vale também para o executor: o estado do repositório cobre a sessão sem prompt próprio (adaptadores
// externos só rodam PreToolUse). Sem estado legível = nega (fail-closed).
//
// Decisão: hook UserPromptSubmit + PreToolUse(Skill|Bash) com deny · fonte:
// https://code.claude.com/docs/en/hooks (UserPromptSubmit, PreToolUse/permissionDecision; conferido em
// 2026-12-14) · escalável: um hook, dois eventos, mesmo ler-payload · robusto: teste feliz e negativo
// em revisao-pedida-gate.test.js · dinâmico: estado vem do prompt, por session_id e git common dir.
// Comando: o shell-analise (o mesmo dos gates de git) decide se `gh pr comment` está em posição de
// comando; texto citado em heredoc, rg, git commit -m ou gh pr create --body passa.
// shortcut: `gh api` POST de comentário não é interceptado; upgrade se virar contorno.

'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { lerPayload } = require(path.join(__dirname, 'ler-payload.js'));
const { ehFalaDoMantenedor, semAcento } = require(path.join(__dirname, 'executor-padrao-gate.js'));
const { percorrer } = require(path.join(__dirname, 'shell-analise.js'));

const SKILL_ALVO = 'rotina-revisao-pr';
const MOTIVO = '[revisao-pedida-gate] regra do mantenedor 2026-12-14: a rotina de revisão (skill rotina-revisao-pr, @codex review, @coderabbitai full review) só roda quando o mantenedor pede no prompt do chat.';
// Pedido imperativo na mesma frase: verbo + alvo. Pergunta, negação, pré-commit e menção sozinha não contam.
// Verbo, depois artigo opcional ou "a rotina de", e só então o alvo (ex.: "Rode os testes e ..." não casa).
const PEDIDO = /\b(?:rode|roda|rodar|faca|execute|executar|dispare|dispara|disparar|chame|chama|chamar|acione|acionar|peca|comente|comentar)\s+(?:(?:o|a|os|as|um|uma)\s+|a\s+rotina\s+de\s+)?(?:rotina de revisao|revisao da pr|revisores|@codex\s+review|@coderabbitai\s+full\s+review)/;
const NEGACAO = /\b(nao|nunca|jamais|sem|pare|parar|bloque\w*|hook|evit\w*|proib\w*|errad[oa]\w*)\b/;
const PRE_COMMIT = /pre-?commit/;
const RESPOSTA_CURTA = /^(sim|continue|continua|ok|isso|segue|pode seguir)[.!]?$/;
const MENCAO_BOT = /@(?:codex|coderabbitai)\b/i;
const GH_PR_COMMENT = /\bgh\s+pr\s+comment\b/i;

// Frases do prompt; pergunta (terminada em ?) nunca conta.
function pediuRevisao(prompt) {
  return semAcento(prompt).toLowerCase().split(/(?<=[.!?\n])/).some((frase) => {
    const t = frase.trim();
    if (!t || t.endsWith('?')) return false;
    return PEDIDO.test(t) && !NEGACAO.test(t) && !PRE_COMMIT.test(t);
  });
}

function dirEstado(home) {
  return process.env.PHATI_ESTADO_REVISAO_DIR || path.join(home, '.claude', 'state', 'revisao-pedida');
}

function sessaoValida(id) {
  return typeof id === 'string' && id.length > 0 && /^[A-Za-z0-9_-]+$/.test(id);
}

function hash(texto) {
  return crypto.createHash('sha1').update(texto).digest('hex');
}

// Chave do repositório: git common dir, igual em todos os worktrees (main chat e executor).
function chaveProjeto(cwd) {
  let dir = path.resolve(cwd);
  for (;;) {
    const g = path.join(dir, '.git');
    let st;
    try { st = fs.statSync(g); } catch { st = null; }
    if (st && st.isDirectory()) return g;
    if (st && st.isFile()) {
      try {
        const m = fs.readFileSync(g, 'utf8').match(/^gitdir:\s*(.+)$/m);
        if (m) {
          const gitdir = path.resolve(dir, m[1].trim());
          try {
            const comum = fs.readFileSync(path.join(gitdir, 'commondir'), 'utf8').trim();
            if (comum) return path.resolve(gitdir, comum);
          } catch { /* sem commondir: usa o próprio gitdir */ }
          return gitdir;
        }
      } catch { /* .git ilegível: cai no caminho do diretório */ }
    }
    const pai = path.dirname(dir);
    if (pai === dir) return path.resolve(cwd);
    dir = pai;
  }
}

function arquivoSessao(home, sessionId) {
  return path.join(dirEstado(home), `sessao-${sessionId}.json`);
}

function arquivoProjeto(home, cwd) {
  return path.join(dirEstado(home), `projeto-${hash(chaveProjeto(cwd))}.json`);
}

function gravar(arquivo, pedido) {
  try {
    fs.mkdirSync(path.dirname(arquivo), { recursive: true });
    const tmp = `${arquivo}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ pedido }));
    fs.renameSync(tmp, arquivo);
  } catch { /* falha de escrita não derruba o hook */ }
}

function ler(arquivo) {
  try {
    const dados = JSON.parse(fs.readFileSync(arquivo, 'utf8'));
    return dados && typeof dados === 'object' && !Array.isArray(dados) && typeof dados.pedido === 'boolean'
      ? dados.pedido
      : null;
  } catch {
    return null;
  }
}

function revisaoPedida(entrada, home) {
  if (sessaoValida(entrada.session_id)) {
    const s = ler(arquivoSessao(home, entrada.session_id));
    if (s !== null) return s;
  }
  if (typeof entrada.cwd === 'string' && entrada.cwd) {
    const p = ler(arquivoProjeto(home, entrada.cwd));
    if (p !== null) return p;
  }
  return false;
}

// `gh pr comment` em posição de comando. Corpo vindo de $(...), heredoc, stdin ou variável não é
// resolvido pelo analisador: a menção é procurada no comando inteiro (fail-closed, shortcut no cabeçalho).
// Heredoc só citado (rg, cat) não tem `gh pr comment` em posição de comando, então passa.
function ehComentarioDeBot(cmd) {
  let comando = false;
  try {
    percorrer(cmd, [null], (c) => {
      if (comando || c.nome !== 'gh') return;
      const v = c.palavras.map((p) => p.v);
      const i = v.indexOf('pr');
      comando = i >= 0 && v[i + 1] === 'comment';
    });
  } catch {
    comando = GH_PR_COMMENT.test(cmd);
  }
  return comando && MENCAO_BOT.test(cmd);
}

function ehAcaoDeRevisao(entrada) {
  if (!entrada || typeof entrada !== 'object') return false;
  if (entrada.tool_name === 'Skill') {
    const i = entrada.tool_input && typeof entrada.tool_input === 'object' ? entrada.tool_input : {};
    const nome = i.skill ?? i.skill_name ?? i.name ?? i.command ?? '';
    return String(nome).trim() === SKILL_ALVO;
  }
  if (entrada.tool_name === 'Bash') {
    const cmd = entrada.tool_input && typeof entrada.tool_input.command === 'string' ? entrada.tool_input.command : '';
    return ehComentarioDeBot(cmd);
  }
  return false;
}

function processarPrompt(entrada, home) {
  if (!entrada || typeof entrada.prompt !== 'string') return;
  if (!ehFalaDoMantenedor(entrada.prompt)) return;
  // Resposta curta ("sim", "continue") confirma o pedido anterior; não o apaga.
  if (RESPOSTA_CURTA.test(semAcento(entrada.prompt).toLowerCase().trim())) return;
  const pedido = pediuRevisao(entrada.prompt);
  if (sessaoValida(entrada.session_id)) gravar(arquivoSessao(home, entrada.session_id), pedido);
  if (typeof entrada.cwd === 'string' && entrada.cwd) gravar(arquivoProjeto(home, entrada.cwd), pedido);
}

function decidir(entrada, home = os.homedir()) {
  if (!ehAcaoDeRevisao(entrada)) return null;
  if (revisaoPedida(entrada, home)) return null;
  return { motivo: MOTIVO };
}

module.exports = { pediuRevisao, ehAcaoDeRevisao, revisaoPedida, decidir, chaveProjeto, processarPrompt };

if (require.main === module) {
  lerPayload((raw) => {
    let entrada;
    try { entrada = JSON.parse(raw); } catch { process.exit(0); }
    if (!entrada || typeof entrada !== 'object' || Array.isArray(entrada)) process.exit(0);
    const home = process.env.HOME || os.homedir();
    if (typeof entrada.prompt === 'string') {
      processarPrompt(entrada, home);
      process.exit(0);
    }
    if (entrada.tool_name) {
      const resultado = decidir(entrada, home);
      if (resultado) {
        console.log(JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: resultado.motivo,
          },
        }));
      }
      process.exit(0);
    }
    process.exit(0);
  });
}
