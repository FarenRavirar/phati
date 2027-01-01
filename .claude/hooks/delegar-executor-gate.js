#!/usr/bin/env node
// delegar-executor-gate — PreToolUse(Edit|Write|NotebookEdit|Bash): na sessão
// principal, nega escrita em qualquer arquivo do repositório e comando fora da
// lista estrita de leitura; o trabalho vai para o executor.
//
// Decisão do mantenedor em 2026-12-03: a sessão principal só planeja, lê pela
// lista fechada e confere a saída. Edição de arquivo do repositório (com o
// scratchpad /tmp/claude-* como única exceção) e Bash fora da lista vão ao
// executor. A barreira é determinística porque regra escrita em contexto é
// esquecida.
//
// Como o subagente é reconhecido: a doc oficial de hooks (code.claude.com/docs/en/hooks,
// consultada em 2026-11-15) diz que o payload de PreToolUse dentro de subagente traz
// `agent_id` (e `agent_type`). Na sessão principal `agent_id` não vem. Por isso o
// veredito usa só `agent_id`, não `agent_type` (que também existe com `--agent`).
// Subagente passa inteiro: `executor`, `phati-executor-*` e afins continuam livres.
//
// O executor externo (DeepSeek/Codex) NÃO é subagente do Claude Code: ele roda
// pelo adaptador, que põe a marca `PHATI_EXECUTOR_ADAPTADOR=1` no ambiente do
// processo do hook. Com a marca, este gate não se aplica: o executor precisa
// editar e commitar (o que fica barrado pelo `autorizacao-gate`). A marca é do
// processo, não do `tool_input`; comando do agente não a forja.
//
// Bash é lista de PERMISSÃO, não de negação:
//   - wrapper do executor (`phati-executor-codex`, `phati-executor-deepseek`,
//     `phati-executor-gemini`, `phati-executor-hermes`) como comando único; o argumento
//     entre aspas é opaco e não é inspecionado;
//   - no Bot B (Hermes sem marca de executor), `/usr/bin/claude -p <texto>` como comando
//     único (caminho absoluto, sem outra opção, sem stdin): é o subagente do bot;
//   - leitura estrita: ls, cat, head, tail, wc, rg, grep, date,
//     git status|diff|log, docker ps — com ou sem `rtk`, e com `cd`.
// Fora disso, nega: redirecionamento, substituição de comando, shell (`bash -c`),
// encadeamento com comando fora da lista.
// Exceção da sessão principal: `git commit`, `git push`, `gh pr comment` e `gh pr merge` passam
// como comando simples único, sem prefixo de variável, sem encadeamento. O revisao-pre-commit,
// a branch e a mensagem de commit seguem nos seus gates; o push proibido segue no autorizacao-gate.
//
// Falha fechada no que pode executar; payload malformado não derruba o turno.

'use strict';

const os = require('node:os');
const path = require('node:path');
const { lerPayload } = require(path.join(__dirname, 'ler-payload.js'));
const {
  sessaoValida, caminhoEstado, lerEstado, chamadaDoExecutor, WRAPPER_GEMINI,
  wrapperDeepseekLiberado,
} = require(path.join(__dirname, 'executor-padrao-gate.js'));
const { MARCA_BOT_B } = require(path.join(__dirname, 'adaptador-executor.js'));
const { percorrer, desmontarGit, segmentos } = require(path.join(__dirname, 'shell-analise.js'));
const { nomeDoSegmento } = require(path.join(__dirname, 'nome-do-segmento.js'));

const FERRAMENTAS_EDICAO = new Set(['Edit', 'Write', 'NotebookEdit']);
// `phati-executor-hermes` é o par do Claude (spec 018, R19): o Claude chama o Hermes como
// executor pelo wrapper, e o Hermes chama o Claude por `claude -p`. O wrapper é opaco aqui,
// como os demais; a aprovação e os hooks continuam no processo do executor.
const WRAPPER_HERMES = 'phati-executor-hermes';
const WRAPPERS = new Set(['phati-executor-codex', 'phati-executor-deepseek', WRAPPER_GEMINI, WRAPPER_HERMES]);
const EXTERNOS = new Set(['luna', 'deepseek', 'gemini-ph', 'gemini-tati']);
const LEITURA = new Set(['ls', 'cat', 'head', 'tail', 'wc', 'rg', 'grep', 'date']);
const GIT_LEITURA = new Set(['status', 'diff', 'log']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'mksh', 'ash', 'fish']);
const SCRATCHPAD = '/tmp/claude-';
const MARCA_EXECUTOR = 'PHATI_EXECUTOR_ADAPTADOR';

// Marca posta pelo adaptador no ambiente do processo do hook. Só o caminho do
// executor a recebe; a sessão principal do Claude Code roda os hooks direto, sem
// ela, e o texto do comando não muda o ambiente do processo do hook.
function vemDoExecutor() {
  return process.env[MARCA_EXECUTOR] === '1';
}

// Executor efetivo do chat (pedido da tarefa ou padrão) quando a mensagem sabe apontar
// o caminho dele: externo (deepseek/luna/gemini) ou haiku (Agent executor). Sem estado,
// estado inválido ou session_id hostil: null, e a mensagem cita os wrappers do Hermes.
function executorDoChat(entrada, home) {
  if (!entrada || !sessaoValida(entrada.session_id)) return null;
  const base = home || process.env.HOME || os.homedir();
  const estado = lerEstado(caminhoEstado(base, entrada.session_id));
  const efetivo = estado.pedido_tarefa || estado.padrao;
  return EXTERNOS.has(efetivo) || efetivo === 'haiku' ? efetivo : null;
}

// Instrução de delegação ao executor do chat, no formato que ele aceita.
function instrucaoDelegar(executor, dir) {
  if (executor === 'haiku') return 'Agent subagent_type=executor (Haiku)';
  if (executor) return `${chamadaDoExecutor(executor)} ${dir} '<tarefa>' (sem timeout)`;
  return `phati-executor-deepseek --luna ${dir} '<tarefa>' (sem timeout) (ou phati-executor-hermes --deepseek ${dir} '<tarefa>' (sem timeout), ou phati-executor-gemini ph|tati ${dir} '<tarefa>' (sem timeout))`;
}

function ehScratchpad(alvo) {
  try {
    return path.resolve(alvo).startsWith(SCRATCHPAD);
  } catch {
    return false;
  }
}

function mensagem(entrada, home, ferramenta, alvo, comando) {
  const dir = (entrada && entrada.cwd) || process.env.CLAUDE_PROJECT_DIR || '/caminho/do/repositorio';
  const instrucao = instrucaoDelegar(executorDoChat(entrada, home), dir);
  const alvoTxt = alvo ? ` (${String(alvo).split(path.sep).join('/')})` : '';
  const cmdTxt = comando ? ` Comando negado: ${comando}` : '';
  return `[delegar-executor-gate] ${ferramenta}${alvoTxt} na sessão principal.${cmdTxt} `
    + `Delegue ao executor do chat: ${instrucao}. `
    + 'A sessão principal só planeja, lê pela lista estrita e confere a saída.';
}

// --- Bash: lista de permissão ------------------------------------------------

// Varre o texto cru respeitando aspas e escape. Devolve o primeiro token, a
// contagem de separadores fora de aspas, se há redirecionamento fora de aspas e
// se há substituição de comando executável (fora de aspas simples).
function varrer(texto) {
  const tokens = [];
  let token = '';
  let aspa = null;
  let separadores = 0;
  let redir = false;
  let sub = false;
  let subForaDeAspas = false;
  const fim = () => {
    if (token !== '') tokens.push(token);
    token = '';
  };
  for (let i = 0; i < texto.length; i++) {
    const c = texto[i];
    if (aspa) {
      if (c === '\\' && aspa === '"' && i + 1 < texto.length) {
        token += texto[++i];
        continue;
      }
      if (c === aspa) {
        aspa = null;
        continue;
      }
      if (aspa === '"' && (c === '`' || (c === '$' && texto[i + 1] === '('))) sub = true;
      token += c;
      continue;
    }
    if (c === '\\' && i + 1 < texto.length) {
      token += texto[++i];
      continue;
    }
    if (c === "'" || c === '"') {
      aspa = c;
      continue;
    }
    if (c === ';' || c === '&' || c === '|' || c === '\n' || c === '(' || c === ')') {
      separadores++;
      fim();
      continue;
    }
    if (c === '<' || c === '>') {
      redir = true;
      fim();
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      fim();
      continue;
    }
    if (c === '`' || (c === '$' && texto[i + 1] === '(')) {
      sub = true;
      subForaDeAspas = true;
    }
    token += c;
  }
  fim();
  return { tokens, separadores, redir, sub, subForaDeAspas, aspaAberta: aspa !== null };
}

// O corte em segmentos vem de shell-analise.js (importado acima), o mesmo usado aqui e no
// executor-padrao-gate: `;`, `&`, `|`, nova linha e parênteses fora de aspas, um parser só.

// O nome do executável de um segmento vem do módulo único nome-do-segmento.js, o
// mesmo lido pelo executor-padrao-gate: pula atribuições e os envoltórios que o shell
// aplica ao comando (`rtk`, `env`, `sudo`, `nice`, `timeout`, `nohup`, `command`,
// `exec`...). Sem segunda lista de envoltórios, um bypass fechado num gate fecha no outro.

function temShell(texto) {
  return segmentos(texto).some((seg) => {
    const nome = nomeDoSegmento(seg);
    return nome === 'DINAMICO' || SHELLS.has(nome);
  });
}

// Comando simples que `shell-analise` entrega ao visitante.
function comandoPermitido(cmd) {
  if (cmd.profundidade) return false;
  const nome = cmd.nome;
  if (LEITURA.has(nome)) return true;
  if (nome === 'git') return GIT_LEITURA.has(desmontarGit(cmd.palavras).sub ?? '');
  if (nome === 'docker') return cmd.palavras[0]?.v === 'ps';
  return false;
}

// Wrapper só passa como comando único. O argumento entre aspas simples é opaco: o
// texto dele pode ser qualquer coisa (inclusive `npm test; sed -i`) e não é
// inspecionado nem negado. Substituição ativa ($( ) ou crase) é negada também dentro de
// aspas duplas: o shell a executa antes do wrapper (`"$(id)"`, medido 2026-12-28).
function ehWrapperUnico(texto, fallbacks = []) {
  const v = varrer(texto);
  if (v.separadores !== 0 || v.redir || v.sub || v.aspaAberta) return false;
  const primeiro = v.tokens[0];
  if (typeof primeiro !== 'string' || !WRAPPERS.has(path.basename(primeiro))) return false;
  const wrapper = path.basename(primeiro);
  if (wrapper === 'phati-executor-codex' && !fallbacks.includes('codex')) return false;
  // `--luna` passa aqui; quem decide se o Luna é o executor efetivo é o executor-padrao-gate.
  if (wrapper === 'phati-executor-deepseek' && v.tokens[1] !== '--luna' && !fallbacks.includes('deepseek')) return false;
  return true;
}

// Bot B (adaptador do Hermes sem marca de executor): `claude -p` é o subagente do bot.
// Só o comando único e literal passa; a marca vem do ambiente do processo do hook, não do
// `tool_input` (o comando do agente não a forja).
function vemDoBotB() {
  return process.env[MARCA_BOT_B] === '1' && process.env[MARCA_EXECUTOR] !== '1';
}

// `claude -p <texto>` só passa como comando único, com exatamente três tokens: o binário
// oficial por caminho absoluto, `-p` e um texto que não começa com `-`. Nome solto (`claude`)
// não vale: o PATH do Bot B tem `~/.local/bin`, gravável pelo mesmo usuário, e um `claude`
// falso ali viraria o subagente. Qualquer outra opção (`--print`, `--bare`, `--settings`,
// `--permission-mode`, `--dangerously-skip-permissions`), sem texto, com stdin, encadeamento,
// redirecionamento ou substituição, segue negado. Medido: `claude --help` lista `--bare` (pula
// os hooks), `--settings` (carrega settings extras) e `--dangerously-skip-permissions`.
const CLAUDE_OFICIAL = '/usr/bin/claude';
// Conferido no texto cru, antes da expansão do shell: aspas duplas sem `$`, crase ou `\`;
// aspas simples sem `'`; ou palavra sem metacaractere (sem `{`, `$`, `\`, aspas, espaço).
// Chaves, `$'…'`, `$IFS` e `$X` ficam de fora, porque o shell os expande antes do claude.
const CLAUDE_P_CRU = /^\/usr\/bin\/claude -p (?:"[^"$`\\\n]+"|'[^'\n]+'|[A-Za-z0-9_][\w.,:/+=@%-]*)$/;
function ehClaudePUnico(texto) {
  if (!CLAUDE_P_CRU.test(texto.trim())) return false;
  const v = varrer(texto);
  if (v.separadores !== 0 || v.redir || v.sub || v.aspaAberta) return false;
  if (v.tokens.length !== 3) return false;
  const [binario, opcao, prompt] = v.tokens;
  if (binario !== CLAUDE_OFICIAL || opcao !== '-p') return false;
  return !prompt.startsWith('-');
}

function bashPermitido(texto, { botB = false, fallbacks = [] } = {}) {
  if (texto.trim() === '') return true;
  if (ehWrapperUnico(texto, fallbacks)) return true;
  if (botB && ehClaudePUnico(texto)) return true;

  const v = varrer(texto);
  if (v.redir || v.sub || v.aspaAberta) return false;
  if (temShell(texto)) return false;

  let permitido = true;
  percorrer(texto, [process.cwd()], (cmd) => {
    if (permitido && !comandoPermitido(cmd)) permitido = false;
  });
  return permitido;
}

// Comandos de git e PR que a sessão principal roda sozinhos (ver cabeçalho). Um comando simples, sem
// prefixo de variável (`VAR=1 git ...` não ganha a exceção), sem encadeamento nem substituição.
const SESSAO_GIT = new Set(['commit', 'push']);
const SESSAO_GH = new Set(['comment', 'merge']);
function ehComandoDeSessao(texto) {
  const v = varrer(texto);
  if (v.separadores !== 0 || v.redir || v.sub || v.aspaAberta) return false;
  const achados = [];
  try {
    percorrer(texto, [process.cwd()], (c) => { achados.push(c); });
  } catch {
    return false;
  }
  if (achados.length !== 1) return false;
  const c = achados[0];
  if (c.profundidade || c.dado || Object.keys(c.prefixo || {}).length > 0) return false;
  if (c.nome === 'git') return SESSAO_GIT.has(desmontarGit(c.palavras).sub ?? '');
  if (c.nome === 'gh') return c.palavras[0]?.v === 'pr' && SESSAO_GH.has(c.palavras[1]?.v);
  return false;
}

// --- Veredito ----------------------------------------------------------------

function decidir(entrada, raiz, home) {
  if (!entrada || typeof entrada !== 'object') return null;
  if (vemDoExecutor()) return null; // executor externo: delegar não se aplica
  if (entrada.agent_id) return null; // subagente: livre

  const ferramenta = entrada.tool_name;

  if (FERRAMENTAS_EDICAO.has(ferramenta)) {
    const input = entrada.tool_input;
    const alvo = input && typeof input === 'object' ? (input.file_path ?? input.notebook_path) : undefined;
    if (typeof alvo === 'string' && alvo !== '' && ehScratchpad(alvo)) return null;
    return mensagem(entrada, home, ferramenta, typeof alvo === 'string' ? alvo : null);
  }

  if (ferramenta === 'Bash') {
    const input = entrada.tool_input;
    const comando = input && typeof input === 'object' ? input.command : undefined;
    if (typeof comando !== 'string' || comando.trim() === '') return null;
    const estado = sessaoValida(entrada.session_id)
      ? lerEstado(caminhoEstado(home || process.env.HOME || os.homedir(), entrada.session_id))
      : {};
    const fallbacks = Array.isArray(estado.fallbacks) ? estado.fallbacks : [];
    // DeepSeek é executor efetivo do chat: o wrapper direto dele passa sem fallback.
    const efetivo = estado.pedido_tarefa || estado.padrao || null;
    const liberados = wrapperDeepseekLiberado(efetivo, fallbacks, estado.falha_luna === true) ? [...fallbacks, 'deepseek'] : fallbacks;
    if (bashPermitido(comando, { botB: vemDoBotB(), fallbacks: liberados }) || ehComandoDeSessao(comando)) return null;
    return mensagem(entrada, home, 'Bash', null, comando);
  }

  return null;
}

module.exports = { decidir, bashPermitido, ehScratchpad, ehWrapperUnico };

if (require.main === module) {
  lerPayload((raw) => {
    let entrada;
    try {
      entrada = JSON.parse(raw);
    } catch {
      process.exit(0); // payload malformado não derruba o turno
    }
    const motivo = decidir(entrada, process.env.CLAUDE_PROJECT_DIR);
    if (motivo) {
      console.log(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: motivo,
        },
      }));
    }
    process.exit(0);
  });
}
