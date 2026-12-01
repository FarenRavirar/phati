#!/usr/bin/env node
// executor-padrao-gate — impõe o executor padrão (ou pedido da tarefa) do chat.
//
// Por que existe: o orquestrador não pode depender da memória para escolher o
// executor. Este hook grava o padrão do chat em disco (UserPromptSubmit) e nega
// (PreToolUse) a chamada que contraria esse padrão.
//
// Estado: ${HOME}/.claude/state/executor-padrao/<session_id>.json
//   { "padrao": "deepseek"|"haiku"|"codex"|null, "pedido_tarefa": ...|null }
// Executor efetivo = pedido_tarefa || padrao. Sem nenhum, o hook permite tudo.
//
// session_id ausente ou fora de [A-Za-z0-9_-]: não grava e não bloqueia (o id
// vira nome de arquivo, então o filtro também barra travessia de caminho).
//
// Payload inválido ou JSON quebrado: permite, sem exceção — hook nunca pode
// travar a sessão.

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { lerPayload } = require(path.join(__dirname, 'ler-payload.js'));

const VALIDOS = new Set(['deepseek', 'haiku', 'codex']);
const ALIAS = { deepseek: 'deepseek', haiku: 'haiku', codex: 'codex', luna: 'codex', gpt: 'codex' };
const EXEC = '(deepseek|haiku|codex|luna|gpt)';

const WRAPPER_DEEPSEEK = 'phati-executor-deepseek';
const WRAPPER_CODEX = 'phati-executor-codex';

// "use X como padrão", "defina X como padrão".
const PADRAO_VERBO = new RegExp(
  `\\b(?:use|usar|utilize|usa|defina|define|definir|escolha|configure|selecione)\\s+${EXEC}\\s+como\\s+(?:o\\s+)?padr[ãa]o\\b`,
  'i',
);
// "X como padrão (deste chat)".
const PADRAO_COMO = new RegExp(`\\b${EXEC}\\s+como\\s+(?:o\\s+)?padr[ãa]o\\b`, 'i');
// "a partir do próximo use X", "a partir de agora use X".
const PADRAO_PARTIR = new RegExp(`\\ba\\s+partir\\s+(?:de|do|da|deste|desta|dos|das)\\b[^.\\n]{0,40}?\\b${EXEC}\\b`, 'i');
// "use X" (sem padrão/a partir) = pedido só desta tarefa.
const PEDIDO = new RegExp(`\\b(?:use|usa|usar|utilize)\\s+(?:o\\s+|a\\s+)?${EXEC}\\b`, 'i');
const MENCIONA = new RegExp(`\\b${EXEC}\\b`, 'i');
const DESFAZER = /\b(?:desfa[çc]a|desfaz|desfazer|remova|remover|tire|tirar|apague|apagar)\b[^.\n]{0,40}?\bpadr[ãa]o\b/i;
const SEM_PADRAO = /\bsem\s+padr[ãa]o\b/i;

const OPERADORES = new Set([';', '&&', '||', '|', '&', '(', ')', '{', '}', '#']);

function normalizarExecutor(token) {
  if (typeof token !== 'string') return null;
  return ALIAS[token.toLowerCase()] || null;
}

function sessaoValida(id) {
  return typeof id === 'string' && id.length > 0 && /^[A-Za-z0-9_-]+$/.test(id);
}

function caminhoEstado(home, sessionId) {
  return path.join(home, '.claude', 'state', 'executor-padrao', `${sessionId}.json`);
}

function lerEstado(caminho) {
  try {
    const dados = JSON.parse(fs.readFileSync(caminho, 'utf8'));
    return {
      padrao: VALIDOS.has(dados && dados.padrao) ? dados.padrao : null,
      pedido_tarefa: VALIDOS.has(dados && dados.pedido_tarefa) ? dados.pedido_tarefa : null,
    };
  } catch {
    return { padrao: null, pedido_tarefa: null };
  }
}

function salvarEstado(caminho, estado) {
  try {
    fs.mkdirSync(path.dirname(caminho), { recursive: true });
    fs.writeFileSync(caminho, JSON.stringify({
      padrao: estado.padrao ?? null,
      pedido_tarefa: estado.pedido_tarefa ?? null,
    }));
  } catch {
    // falha de escrita não pode derrubar a sessão
  }
}

function atualizarEstado(estado, delta) {
  const novo = {
    padrao: estado.padrao ?? null,
    pedido_tarefa: estado.pedido_tarefa ?? null,
  };
  if (Object.prototype.hasOwnProperty.call(delta, 'padrao')) novo.padrao = delta.padrao;
  if (Object.prototype.hasOwnProperty.call(delta, 'pedido_tarefa')) novo.pedido_tarefa = delta.pedido_tarefa;
  return novo;
}

// Traduz o prompt em mudanças de estado. Cada chave presente no delta é uma
// escrita; a ausência de chave significa "não mexe".
function interpretarPrompt(prompt) {
  if (typeof prompt !== 'string') return { mudou: false };

  if (DESFAZER.test(prompt) || SEM_PADRAO.test(prompt)) {
    return { mudou: true, padrao: null };
  }

  for (const re of [PADRAO_VERBO, PADRAO_COMO, PADRAO_PARTIR]) {
    const m = re.exec(prompt);
    if (m) {
      const executor = normalizarExecutor(m[1]);
      // Definir padrão descarta o pedido avulso para o padrão valer já.
      if (executor) return { mudou: true, padrao: executor, pedido_tarefa: null };
    }
  }

  const pedido = PEDIDO.exec(prompt);
  if (pedido) {
    const executor = normalizarExecutor(pedido[1]);
    if (executor) return { mudou: true, pedido_tarefa: executor };
  }

  if (!MENCIONA.test(prompt)) {
    return { mudou: true, pedido_tarefa: null };
  }

  return { mudou: false };
}

function processarPrompt(entrada, home) {
  if (!sessaoValida(entrada.session_id)) return;
  if (typeof entrada.prompt !== 'string') return;
  const delta = interpretarPrompt(entrada.prompt);
  if (!delta.mudou) return;
  const caminho = caminhoEstado(home, entrada.session_id);
  const novo = atualizarEstado(lerEstado(caminho), delta);
  salvarEstado(caminho, novo);
}

// Divide a linha de comando imitando o shell: respeita aspas simples/duplas e
// barra de escape, para que "tarefa com espaço" continue um argumento só.
function tokenizar(comando) {
  const tokens = [];
  let atual = '';
  let temConteudo = false;
  let aspa = null;
  for (let i = 0; i < comando.length; i += 1) {
    const c = comando[i];
    if (aspa) {
      if (c === '\\' && aspa === '"' && i + 1 < comando.length) {
        atual += comando[i += 1];
      } else if (c === aspa) {
        aspa = null;
      } else {
        atual += c;
      }
    } else if (c === '"' || c === "'") {
      aspa = c;
      temConteudo = true;
    } else if (c === '\\' && i + 1 < comando.length) {
      atual += comando[i += 1];
      temConteudo = true;
    } else if (/\s/.test(c)) {
      if (temConteudo) {
        tokens.push(atual);
        atual = '';
        temConteudo = false;
      }
    } else {
      atual += c;
      temConteudo = true;
    }
  }
  if (temConteudo) tokens.push(atual);
  return tokens;
}

// Separa os argumentos de um wrapper. `--aprovado` consome o valor seguinte;
// as demais flags (--deploy-phati-dev, --simular-indisponivel, ...) não.
function separarArgs(args) {
  const posicionais = [];
  let i = 0;
  while (i < args.length) {
    const t = args[i];
    if (OPERADORES.has(t) || t.startsWith('>') || t.startsWith('<')) break;
    if (t === '--aprovado') { i += 2; continue; }
    if (t.startsWith('--aprovado=')) { i += 1; continue; }
    if (t.startsWith('-')) { i += 1; continue; }
    posicionais.push(t);
    i += 1;
  }
  return posicionais;
}

// Uma invocação por wrapper encontrado. O diretório é o primeiro posicional; um
// posicional puramente numérico logo depois dele é a forma antiga com timeout.
function analisarInvocacoes(comando) {
  if (typeof comando !== 'string' || comando === '') return [];
  const tokens = tokenizar(comando);
  const invocacoes = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const wrapper = path.basename(tokens[i]);
    if (wrapper !== WRAPPER_DEEPSEEK && wrapper !== WRAPPER_CODEX) continue;
    const posicionais = separarArgs(tokens.slice(i + 1));
    const temTimeout = posicionais.length >= 2 && /^[0-9]+$/.test(posicionais[1]);
    invocacoes.push({ wrapper, posicionais, temTimeout });
  }
  return invocacoes;
}

function motivoExecutor(executor) {
  return `Executor padrão/pedido do chat: ${executor}. `
    + `Chame phati-executor-${executor} pelo Bash; não troque de executor por conta própria.`;
}

function motivoHaiku(wrapperChamado) {
  return 'Executor padrão/pedido do chat: haiku. '
    + 'Chame o Agent subagent_type=executor (Haiku); '
    + `não use ${wrapperChamado} nem troque de executor por conta própria.`;
}

function decidirBash(comando, efetivo) {
  const invocacoes = analisarInvocacoes(comando);
  if (invocacoes.length === 0) return null;

  for (const inv of invocacoes) {
    if (inv.temTimeout) {
      return `uso: ${inv.wrapper} [--aprovado <cmd>]... <diretorio> <tarefa> (sem timeout)`;
    }
  }

  const permitidos = efetivo === 'deepseek' ? new Set([WRAPPER_DEEPSEEK])
    : efetivo === 'codex' ? new Set([WRAPPER_CODEX])
      : new Set();

  for (const inv of invocacoes) {
    if (!permitidos.has(inv.wrapper)) {
      return efetivo === 'haiku' ? motivoHaiku(inv.wrapper) : motivoExecutor(efetivo);
    }
  }
  return null;
}

function coletarTexto(valor, acc) {
  if (typeof valor === 'string') acc.push(valor);
  else if (Array.isArray(valor)) valor.forEach((v) => coletarTexto(v, acc));
  else if (valor && typeof valor === 'object') Object.values(valor).forEach((v) => coletarTexto(v, acc));
}

// Uma pergunta só pede autorização do DeepSeek quando "deepseek" está perto
// (~40 caracteres) de "autoriz" ou de um verbo de uso, na mesma frase. Pergunta
// de commit/merge/push/PR nunca é sobre o executor, mesmo citando o wrapper.
const JANELA_DEEPSEEK = 40;
const VERBO_USO_DEEPSEEK = 'usar|use|usa|chamar|chamo|chame|executar|executa|executo|acionar|aciona|invocar|invoca|utilizar|utiliza|rodar|roda';
const PEDIDO_AUTORIZACAO = 'autoriz|posso|pode|podemos|poderia|permiss[ãa]o|libera|aprova';
const AUTORIZACAO_OUTRA = 'commit|merge|push|\\bpr\\b|pull\\s*request';

function proximo(a, b, janela) {
  return new RegExp(
    `(?:${a})[\\s\\S]{0,${janela}}?(?:${b})|(?:${b})[\\s\\S]{0,${janela}}?(?:${a})`,
    'i',
  );
}

const DEEPSEEK_PERTO_AUTORIZ = proximo('deepseek', 'autoriz', JANELA_DEEPSEEK);
const DEEPSEEK_PERTO_VERBO = proximo('deepseek', VERBO_USO_DEEPSEEK, JANELA_DEEPSEEK);
const PEDIDO_AUTORIZACAO_RE = new RegExp(`(?:${PEDIDO_AUTORIZACAO})`, 'i');
const AUTORIZACAO_OUTRA_RE = new RegExp(`(?:${AUTORIZACAO_OUTRA})`, 'i');

function sentencaPedeAutorizacaoDeepSeek(sentenca) {
  if (!sentenca.includes('deepseek')) return false;
  if (AUTORIZACAO_OUTRA_RE.test(sentenca)) return false;
  if (DEEPSEEK_PERTO_AUTORIZ.test(sentenca)) return true;
  return PEDIDO_AUTORIZACAO_RE.test(sentenca) && DEEPSEEK_PERTO_VERBO.test(sentenca);
}

function decidirAskUserQuestion(input, efetivo) {
  if (efetivo !== 'deepseek') return null;
  const partes = [];
  coletarTexto(input, partes);
  const texto = partes.join(' ').toLowerCase();
  const pede = texto.split(/[.!?\n;]+/).some(sentencaPedeAutorizacaoDeepSeek);
  if (pede) {
    return 'DeepSeek é o executor do chat; não pedir autorização por tarefa.';
  }
  return null;
}

function decidirPreToolUse(entrada, estado) {
  if (!entrada || typeof entrada !== 'object') return null;
  const efetivo = (estado && (estado.pedido_tarefa || estado.padrao)) || null;
  if (!efetivo) return null;

  const input = entrada.tool_input && typeof entrada.tool_input === 'object' ? entrada.tool_input : {};

  if (entrada.tool_name === 'Agent') {
    const sub = input.subagent_type;
    if ((sub === 'executor' || sub === 'ajudante-haiku') && (efetivo === 'deepseek' || efetivo === 'codex')) {
      return motivoExecutor(efetivo);
    }
    return null;
  }

  if (entrada.tool_name === 'Bash') {
    return decidirBash(input.command, efetivo);
  }

  if (entrada.tool_name === 'AskUserQuestion') {
    return decidirAskUserQuestion(input, efetivo);
  }

  return null;
}

function processarPreToolUse(entrada, home) {
  if (!sessaoValida(entrada.session_id)) return null;
  const estado = lerEstado(caminhoEstado(home, entrada.session_id));
  const motivo = decidirPreToolUse(entrada, estado);
  if (!motivo) return null;
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: motivo,
    },
  };
}

function executar(entrada) {
  if (!entrada || typeof entrada !== 'object' || Array.isArray(entrada)) return;
  const home = process.env.HOME || os.homedir();
  const evento = entrada.hook_event_name
    || (typeof entrada.prompt === 'string' ? 'UserPromptSubmit' : (entrada.tool_name ? 'PreToolUse' : null));

  if (evento === 'PreToolUse') {
    const saida = processarPreToolUse(entrada, home);
    if (saida) process.stdout.write(JSON.stringify(saida));
  } else if (evento === 'UserPromptSubmit') {
    processarPrompt(entrada, home);
  }
}

module.exports = {
  interpretarPrompt,
  decidirPreToolUse,
  decidirBash,
  analisarInvocacoes,
  processarPrompt,
  processarPreToolUse,
  sessaoValida,
  caminhoEstado,
  lerEstado,
  salvarEstado,
};

if (require.main === module) {
  lerPayload((raw) => {
    let entrada;
    try {
      entrada = JSON.parse(raw);
    } catch {
      return; // payload malformado não derruba o turno
    }
    executar(entrada);
  });
}
