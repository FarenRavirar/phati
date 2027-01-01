#!/usr/bin/env node
// revisao-pedida-gate — nega a rotina de revisão da PR sem pedido do mantenedor no prompt do chat.
//
// Regra do mantenedor (2026-12-14): a Skill `rotina-revisao-pr` e os comentários `@codex review` /
// `@coderabbitai full review` (`gh pr comment`) só rodam quando ELE pede no chat; abrir ou atualizar
// PR nunca dispara. O estado vem da fala do mantenedor, nunca de texto do agente: UserPromptSubmit
// (prompt digitado) e PostToolUse de AskUserQuestion (resposta escolhida ou digitada na pergunta).
// Na resposta conta só o valor de `tool_response.answers`; pergunta, descrição de opção e chave não contam.
// Decisão do mantenedor (2026-12-25, pedido no chat): o pedido também vale quando vem por AskUserQuestion,
// e a regra é tolerante: a frase que cita o alvo (ALVO_PEDIDO) conta, sem exigir verbo nem ordem fixa.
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
const { chaveProjeto } = require(path.join(__dirname, 'escopo-projeto.js'));
const { spawnSync } = require('node:child_process');

const SKILL_ALVO = 'rotina-revisao-pr';
const MOTIVO = '[revisao-pedida-gate] regra do mantenedor 2026-12-14: a rotina de revisão (skill rotina-revisao-pr, @codex review, @coderabbitai full review) só roda quando o mantenedor pede no prompt do chat.';
// Regra tolerante (decisão do mantenedor, 2026-12-25): a fala do mantenedor pede a revisão quando cita o alvo
// (codex, coderabbit/coderabbitai, revisores, rotina de revisão, revisão de PR, rotina-revisao-pr), em qualquer
// ordem de palavras, com ou sem verbo, com ou sem pergunta. Falso positivo libera um comentário por 1 h;
// falso negativo custa o tempo do mantenedor.
const ALVO_PEDIDO = /codex|coderabbit\w*|revisores|\bbots\b|rotina de revisao|revisao\s+(?:de|da|do)\s+pr\b|rotina-revisao-pr/;
// Frase que não é pedido mesmo citando o alvo: codex como executor ou ferramenta de trabalho. "executor" e
// "fallback" só vetam quando a frase não cita um alvo explícito de revisão de PR: "Rode a rotina de revisão da PR
// pelo executor" é pedido (Greptile, 2026-12-26); "Não use o Codex como executor" não revoga o pedido.
const FORA_DO_PEDIDO = /\b(fallback|executor|executores|wrapper|padrao)\b/;
const TESTE_COM_CODEX = /\bteste\w*\s+com\s+o\s+codex\b/;
const ALVO_EXPLICITO = /coderabbit\w*|revisores|\bbots\b|rotina de revisao|revisao\s+(?:de|da|do)\s+pr\b|rotina-revisao-pr/;
const NEGACAO = /\b(nao|nunca|jamais|sem|pare|parar|cancele|bloque\w*|hook|evit\w*|proib\w*|errad[oa]\w*)\b/;
// Alvo de revisão para a negação explícita que revoga o pedido.
const ALVO_REVISAO = /revis\w*|rotina-revisao-pr|codex|coderabbit|\bbots\b/;
// Pedido de revisão não expira por tempo; vale até revogação ou fechamento explícito da PR.
const PEDIDO_TTL_MS = Infinity; // Compatibilidade de export; pedido agora depende do estado da PR.
const PRE_COMMIT = /pre-?commit/;
const RESPOSTA_CURTA = /^(sim|continue|continua|ok|isso|segue|pode seguir)[.!]?$/;
const MENCAO_BOT = /@(?:codex|coderabbitai)\b/i;
const GH_PR_COMMENT = /\bgh\s+pr\s+comment\b/i;
const COM_VALOR_COMENTARIO = new Set(['--body', '-b', '--body-file', '-F', '--editor', '-e']);

// Índice de `pr comment` nos argumentos do gh, aceitando opções globais (--repo/-R) antes de `pr`.
function indicePrComment(v) {
  for (let i = 0; i < v.length; i++) {
    const t = v[i];
    if (t === '--repo' || t === '-R' || COM_VALOR_COMENTARIO.has(t)) { i++; continue; }
    if (t === 'pr' && v[i + 1] === 'comment') return i;
  }
  return -1;
}

// Menção ao executor ou ao teste com codex que não cita alvo explícito de revisão: não é pedido nem revogação.
function foraDoPedido(t) {
  return TESTE_COM_CODEX.test(t) || (FORA_DO_PEDIDO.test(t) && !ALVO_EXPLICITO.test(t));
}

// Frase do mantenedor que pede a revisão: cita o alvo, sem negação, sem pré-commit, sem executor solto.
function pedeFrase(t) {
  return ALVO_PEDIDO.test(t) && !NEGACAO.test(t) && !PRE_COMMIT.test(t) && !foraDoPedido(t);
}

// Texto do prompt ou da resposta de AskUserQuestion, frase a frase.
function pediuRevisao(texto) {
  return semAcento(texto).toLowerCase().split(/(?<=[.!?\n])/).some((frase) => {
    const t = frase.trim();
    return t !== '' && !t.endsWith('?') && !/[\"'`“”‘’]/.test(t) && pedeFrase(t);
  });
}

function numeroPR(texto) {
  const m = semAcento(texto).match(/\bpr\s*#?\s*(\d+)\b/i);
  return m ? Number(m[1]) : null;
}

// Identidade completa da PR (host/owner/repo e número) pela URL do gh pr view.
function identidadeDeUrl(url) {
  const m = String(url || '').match(/^https?:\/\/([^/]+)\/([^/]+\/[^/]+)\/pull\/(\d+)(?:$|[?#/])/);
  return m ? { repo: `${m[1].toLowerCase()}/${m[2]}`, repoGh: m[2], numero: Number(m[3]) } : null;
}

// Alvo de `gh pr comment ...`: número/URL explícito, repositório (`--repo`/`-R`) ou nada (implícito da branch).
// Devolve também os diretórios efetivos do comando (`cwds`), para consultar a PR implícita no lugar certo.
function alvoDoComentario(cmd, cwd) {
  let alvo = null;
  const base = typeof cwd === 'string' && cwd ? cwd : null;
  try {
    percorrer(cmd, [base], (c) => {
      if (alvo !== null || c.nome !== 'gh') return;
      const v = c.palavras.map((p) => p.v);
      const i = indicePrComment(v);
      if (i < 0) return;
      const achado = { numero: null, repo: null, cwds: c.cwds };
      for (let k = 0; k < v.length; k++) {
        const t = v[k];
        if (COM_VALOR_COMENTARIO.has(t)) { k++; continue; }
        if (t === '--repo' || t === '-R') { achado.repo = v[k + 1] || null; k++; continue; }
        if (t.startsWith('--repo=')) { achado.repo = t.slice('--repo='.length) || null; continue; }
        if (t.startsWith('-R=')) { achado.repo = t.slice(3) || null; continue; }
      }
      for (let k = i + 2; k < v.length; k++) {
        const t = v[k];
        if (COM_VALOR_COMENTARIO.has(t)) { k++; continue; }
        if (t.startsWith('-')) continue;
        const url = identidadeDeUrl(t);
        if (url) { achado.repo = url.repo; achado.numero = url.numero; continue; }
        if (/^\d+$/.test(t) && achado.numero === null) achado.numero = Number(t);
      }
      alvo = achado;
    });
  } catch {
    const trecho = semAcento(cmd).match(/\bgh\b([^\n]*?)\bpr\s+comment\b([^\n]*)/i);
    if (trecho) {
      const repoAntes = trecho[1].match(/(?:--repo|-R)\s+(\S+)/);
      const repoDepois = trecho[2].match(/--repo=(\S+)|(?:--repo|-R)\s+(\S+)/);
      const url = trecho[2].match(/https?:\/\/[^\s'"]+\/pull\/\d+/);
      const ident = url ? identidadeDeUrl(url[0]) : null;
      const numero = trecho[2].match(/(?:^|\s)(\d+)(?=\s|$)/);
      alvo = {
        numero: ident ? ident.numero : (numero ? Number(numero[1]) : null),
        repo: ident ? ident.repo : ((repoDepois && (repoDepois[1] || repoDepois[2])) || (repoAntes && repoAntes[1]) || null),
        cwds: null,
      };
    }
  }
  return alvo;
}

function consultarPR(alvo, cwd) {
  const numero = alvo && typeof alvo === 'object' ? alvo.numero : alvo;
  const repo = alvo && typeof alvo === 'object' ? alvo.repo : null;
  const args = ['pr', 'view', ...(numero ? [String(numero)] : []), ...(repo ? ['--repo', repo] : []), '--json', 'state,number,url'];
  const r = spawnSync('gh', args, { encoding: 'utf8', timeout: 10000, ...(cwd ? { cwd } : {}) });
  if (r.error || r.status !== 0) return { erro: `Não foi possível consultar a PR${numero ? ` #${numero}` : ''} com gh pr view; revisão bloqueada (${r.error?.message || `rc ${r.status}`}).` };
  try {
    const d = JSON.parse(r.stdout);
    if (!['OPEN', 'CLOSED', 'MERGED'].includes(d.state) || !Number.isInteger(d.number)) throw new Error('resposta inválida');
    const identidade = identidadeDeUrl(d.url);
    if (!identidade || identidade.numero !== d.number) throw new Error('resposta inválida');
    return { numero: d.number, state: d.state, repo: identidade.repo };
  } catch { return { erro: 'Resposta inválida de gh pr view; revisão bloqueada.' }; }
}

// Frase de negação explícita da revisão (não pergunta, não pré-commit): revoga o pedido anterior.
function negaRevisao(prompt) {
  return semAcento(prompt).toLowerCase().split(/(?<=[.!?\n])/).some((frase) => {
    const t = frase.trim();
    if (!t || t.endsWith('?')) return false;
    return NEGACAO.test(t) && ALVO_REVISAO.test(t) && !PRE_COMMIT.test(t) && !foraDoPedido(t);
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

function arquivoSessao(home, sessionId) {
  return path.join(dirEstado(home), `sessao-${sessionId}.json`);
}

function arquivoProjeto(home, cwd) {
  return path.join(dirEstado(home), `projeto-${hash(chaveProjeto(cwd))}.json`);
}

function gravar(arquivo, estado) {
  try {
    fs.mkdirSync(path.dirname(arquivo), { recursive: true });
    const tmp = `${arquivo}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(estado));
    fs.renameSync(tmp, arquivo);
  } catch { /* falha de escrita não derruba o hook */ }
}

// Estado gravado: {pedido: boolean, em?: epoch ms}. Arquivo sem o formato vira null (fail-closed).
function ler(arquivo) {
  try {
    const dados = JSON.parse(fs.readFileSync(arquivo, 'utf8'));
    return dados && typeof dados === 'object' && !Array.isArray(dados) && typeof dados.pedido === 'boolean'
      ? dados
      : null;
  } catch {
    return null;
  }
}

// Pedido true só vale com `em` numérico dentro do TTL; arquivo antigo sem `em` já está expirado.
function pedidoValido(dados) {
  return dados.pedido === true && (dados.pr == null || Number.isInteger(dados.pr));
}

function revisaoPedida(entrada, home) {
  if (sessaoValida(entrada.session_id)) {
    const s = ler(arquivoSessao(home, entrada.session_id));
    if (s !== null) return pedidoValido(s);
  }
  if (typeof entrada.cwd === 'string' && entrada.cwd) {
    const p = ler(arquivoProjeto(home, entrada.cwd));
    if (p !== null) return pedidoValido(p);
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
      comando = indicePrComment(v) >= 0;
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

// Prompt neutro não toca no estado: o pedido persiste até revogação ou fechamento da PR.
// Negação vence pedido no mesmo prompt (fail-closed).
function processarPrompt(entrada, home, agora = Date.now()) {
  if (!entrada || typeof entrada.prompt !== 'string') return;
  if (!ehFalaDoMantenedor(entrada.prompt)) return;
  // Resposta curta ("sim", "continue") confirma o pedido anterior; não o apaga.
  if (RESPOSTA_CURTA.test(semAcento(entrada.prompt).toLowerCase().trim())) return;
  let estado;
  if (negaRevisao(entrada.prompt)) estado = { pedido: false };
  else if (pediuRevisao(entrada.prompt)) estado = { pedido: true, pr: numeroPR(entrada.prompt) };
  else return;
  gravarEstado(entrada, home, estado);
}

function gravarEstado(entrada, home, estado) {
  if (sessaoValida(entrada.session_id)) gravar(arquivoSessao(home, entrada.session_id), estado);
  if (typeof entrada.cwd === 'string' && entrada.cwd) gravar(arquivoProjeto(home, entrada.cwd), estado);
}

// PostToolUse de AskUserQuestion: a resposta do mantenedor vale como o prompt. Só os valores de
// tool_response.answers contam (texto escolhido ou digitado); chaves, perguntas e descrições não.
// Resposta ausente ou malformada não grava. Negação revoga, igual ao prompt.
function processarRespostaPergunta(entrada, home, agora = Date.now()) {
  if (!entrada || typeof entrada !== 'object' || entrada.tool_name !== 'AskUserQuestion') return;
  const resposta = entrada.tool_response;
  if (!resposta || typeof resposta !== 'object' || Array.isArray(resposta)) return;
  const answers = resposta.answers;
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return;
  const textos = [];
  for (const valor of Object.values(answers)) {
    if (typeof valor === 'string') textos.push(valor);
    else if (Array.isArray(valor)) textos.push(...valor.filter((v) => typeof v === 'string'));
  }
  const juntos = textos.join('\n');
  let estado;
  if (negaRevisao(juntos)) estado = { pedido: false };
  else if (pediuRevisao(juntos)) estado = { pedido: true, pr: numeroPR(juntos) };
  else return;
  gravarEstado(entrada, home, estado);
}

function decidir(entrada, home = os.homedir()) {
  if (!ehAcaoDeRevisao(entrada)) return null;
  const estado = sessaoValida(entrada.session_id) ? ler(arquivoSessao(home, entrada.session_id)) : null;
  const repo = typeof entrada.cwd === 'string' && entrada.cwd ? ler(arquivoProjeto(home, entrada.cwd)) : null;
  const pedido = estado !== null
    ? (pedidoValido(estado) ? estado : null)
    : (repo !== null && pedidoValido(repo) ? repo : null);
  if (!pedido) return { motivo: MOTIVO };
  const cwd = typeof entrada.cwd === 'string' && entrada.cwd ? entrada.cwd : undefined;
  const ehBash = entrada.tool_name === 'Bash';
  const comando = ehBash && entrada.tool_input && typeof entrada.tool_input.command === 'string' ? entrada.tool_input.command : '';
  const alvoComando = ehBash ? alvoDoComentario(comando, cwd) : null;
  let cwdConsulta = cwd;
  if (ehBash) {
    const dirs = alvoComando?.cwds;
    if (!Array.isArray(dirs) || dirs.length !== 1 || typeof dirs[0] !== 'string' || !dirs[0]) {
      return { motivo: '[revisao-pedida-gate] diretório do comando gh indeterminável; revisão bloqueada.' };
    }
    cwdConsulta = dirs[0];
  }
  // Alvo real da ação: no comentário, número/URL/repo explícitos ou a PR da branch atual; na skill, a PR ligada.
  const alvo = ehBash
    ? { numero: alvoComando?.numero ?? null, repo: alvoComando?.repo ?? null }
    : { numero: pedido.pr ?? null, repo: null };
  const consulta = consultarPR(alvo, cwdConsulta);
  if (consulta.erro) return { motivo: `[revisao-pedida-gate] ${consulta.erro}` };
  if (consulta.state !== 'OPEN') return { motivo: `[revisao-pedida-gate] PR #${consulta.numero} está ${consulta.state}; pedido invalidado.` };
  let pedidoNumero = pedido.pr ?? null;
  let pedidoRepo = pedido.repo ?? null;
  if (pedidoNumero && !pedidoRepo) {
    const propria = consultarPR({ numero: pedidoNumero }, cwdConsulta);
    if (propria.erro) return { motivo: `[revisao-pedida-gate] ${propria.erro}` };
    if (propria.state !== 'OPEN') return { motivo: `[revisao-pedida-gate] PR #${propria.numero} está ${propria.state}; pedido invalidado.` };
    pedidoNumero = propria.numero;
    pedidoRepo = propria.repo;
    gravarEstado(entrada, home, { ...pedido, pr: pedidoNumero, repo: pedidoRepo });
  }
  if (!pedidoNumero) {
    gravarEstado(entrada, home, { ...pedido, pr: consulta.numero, repo: consulta.repo });
    return null;
  }
  if (consulta.numero !== pedidoNumero) {
    return { motivo: `[revisao-pedida-gate] pedido vinculado à PR #${pedidoNumero}; ação em PR #${consulta.numero} bloqueada.` };
  }
  if (pedidoRepo && consulta.repo !== pedidoRepo) {
    return { motivo: `[revisao-pedida-gate] pedido vinculado ao repositório ${pedidoRepo}; ação no repositório ${consulta.repo} bloqueada.` };
  }
  return null;
}

module.exports = { pediuRevisao, negaRevisao, pedidoValido, PEDIDO_TTL_MS, ehAcaoDeRevisao, revisaoPedida, decidir, chaveProjeto, processarPrompt, processarRespostaPergunta };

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
    if (entrada.tool_name === 'AskUserQuestion') {
      processarRespostaPergunta(entrada, home);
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
