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
// encadeamento com comando fora da lista. `git commit`/`git push` vão ao executor.
//
// Falha fechada no que pode executar; payload malformado não derruba o turno.

'use strict';

const os = require('node:os');
const path = require('node:path');
const { lerPayload } = require(path.join(__dirname, 'ler-payload.js'));
const {
  sessaoValida, caminhoEstado, lerEstado, chamadaDoExecutor, WRAPPER_GEMINI,
} = require(path.join(__dirname, 'executor-padrao-gate.js'));
const { MARCA_BOT_B } = require(path.join(__dirname, 'adaptador-executor.js'));
const { percorrer, desmontarGit } = require(path.join(__dirname, 'shell-analise.js'));

const FERRAMENTAS_EDICAO = new Set(['Edit', 'Write', 'NotebookEdit']);
// `phati-executor-hermes` é o par do Claude (spec 018, R19): o Claude chama o Hermes como
// executor pelo wrapper, e o Hermes chama o Claude por `claude -p`. O wrapper é opaco aqui,
// como os demais; a aprovação e os hooks continuam no processo do executor.
const WRAPPER_HERMES = 'phati-executor-hermes';
const WRAPPERS = new Set(['phati-executor-codex', 'phati-executor-deepseek', WRAPPER_GEMINI, WRAPPER_HERMES]);
const EXTERNOS = new Set(['deepseek', 'codex', 'gemini-ph', 'gemini-tati']);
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

// Executor efetivo do chat (pedido da tarefa ou padrão) quando ele é externo
// (deepseek/codex). Sem estado, estado inválido, session_id hostil ou haiku:
// null, e a mensagem cita os dois wrappers.
function executorDoChat(entrada, home) {
  if (!entrada || !sessaoValida(entrada.session_id)) return null;
  const base = home || process.env.HOME || os.homedir();
  const estado = lerEstado(caminhoEstado(base, entrada.session_id));
  const efetivo = estado.pedido_tarefa || estado.padrao;
  return EXTERNOS.has(efetivo) ? efetivo : null;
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
  const executor = executorDoChat(entrada, home);
  const wrapper = executor
    ? chamadaDoExecutor(executor)
    : 'phati-executor-codex (ou phati-executor-deepseek, ou phati-executor-gemini ph|tati)';
  const alvoTxt = alvo ? ` (${String(alvo).split(path.sep).join('/')})` : '';
  const cmdTxt = comando ? ` Comando negado: ${comando}` : '';
  return `[delegar-executor-gate] ${ferramenta}${alvoTxt} na sessão principal.${cmdTxt} `
    + `Delegue ao executor do chat: ${wrapper} ${dir} '<tarefa>' (sem timeout). `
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

// Segmentos separados por ; & | nova linha ( ) fora de aspas e de escape.
function segmentos(texto) {
  const saida = [];
  let atual = '';
  let aspa = null;
  for (let i = 0; i < texto.length; i++) {
    const c = texto[i];
    if (aspa) {
      atual += c;
      if (c === '\\' && aspa === '"' && i + 1 < texto.length) atual += texto[++i];
      else if (c === aspa) aspa = null;
      continue;
    }
    if (c === '\\' && i + 1 < texto.length) {
      atual += c + texto[++i];
      continue;
    }
    if (c === "'" || c === '"') {
      aspa = c;
      atual += c;
      continue;
    }
    if (c === ';' || c === '&' || c === '|' || c === '\n' || c === '(' || c === ')') {
      saida.push(atual);
      atual = '';
      continue;
    }
    atual += c;
  }
  saida.push(atual);
  return saida;
}

function palavrasDe(segmento) {
  const ps = [];
  let atual = '';
  let tem = false;
  let aspa = null;
  const fim = () => {
    if (tem) ps.push(atual);
    atual = '';
    tem = false;
  };
  for (let i = 0; i < segmento.length; i++) {
    const c = segmento[i];
    if (aspa) {
      if (c === '\\' && aspa === '"' && i + 1 < segmento.length) {
        atual += segmento[++i];
        tem = true;
      } else if (c === aspa) {
        aspa = null;
      } else {
        atual += c;
        tem = true;
      }
      continue;
    }
    if (c === '\\' && i + 1 < segmento.length) {
      atual += segmento[++i];
      tem = true;
      continue;
    }
    if (c === "'" || c === '"') {
      aspa = c;
      tem = true;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      fim();
      continue;
    }
    atual += c;
    tem = true;
  }
  fim();
  return ps;
}

// Nome do executável de um segmento, pulando atribuições e envoltórios que o
// shell aplica ao comando (`rtk`, `env`, `sudo`, `time`...). `DINAMICO` quando o
// próprio nome vem de variável/substituição: não dá para provar que é leitura.
function nomeDoSegmento(segmento) {
  const ps = palavrasDe(segmento);
  const envoltorios = new Set([
    'rtk', 'bypass', 'command', 'builtin', 'exec', 'nohup', 'time', '!', '{', '}',
    'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until',
  ]);
  const sudoComValor = new Set([
    '-u', '-g', '-C', '-h', '-p', '-r', '-t', '-T', '-U',
    '--user', '--group', '--close-from', '--host', '--prompt', '--role', '--type', '--other-user', '--chdir',
  ]);
  let k = 0;
  for (;;) {
    const p = ps[k];
    if (p === undefined) return null;
    if (/^[A-Za-z_]\w*=/.test(p)) {
      k++;
      continue;
    }
    if (envoltorios.has(p)) {
      k++;
      continue;
    }
    if (p === 'sudo') {
      k++;
      while (k < ps.length && ps[k].startsWith('-')) k += sudoComValor.has(ps[k]) ? 2 : 1;
      continue;
    }
    if (p === 'env') {
      k++;
      while (k < ps.length && (/^[A-Za-z_]\w*=/.test(ps[k]) || ps[k].startsWith('-'))) k++;
      continue;
    }
    if (p === 'nice') {
      k++;
      if (ps[k] === '-n') k += 2;
      else if (/^-\d+$/.test(ps[k] ?? '')) k++;
      continue;
    }
    if (p === 'timeout') {
      k++;
      const comValor = new Set(['-s', '--signal', '-k', '--kill-after']);
      while (k < ps.length && ps[k].startsWith('-')) k += comValor.has(ps[k]) ? 2 : 1;
      k++; // a duração
      continue;
    }
    break;
  }
  const nome = ps[k];
  if (nome === undefined) return null;
  if (nome.includes('$') || nome.includes('`')) return 'DINAMICO';
  return path.basename(nome);
}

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

// Wrapper só passa como comando único. O argumento entre aspas é opaco: o
// texto dele pode ser qualquer coisa (inclusive `npm test; sed -i`) e não é
// inspecionado nem negado.
function ehWrapperUnico(texto) {
  const v = varrer(texto);
  if (v.separadores !== 0 || v.redir || v.subForaDeAspas || v.aspaAberta) return false;
  const primeiro = v.tokens[0];
  return typeof primeiro === 'string' && WRAPPERS.has(path.basename(primeiro));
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

function bashPermitido(texto, { botB = false } = {}) {
  if (texto.trim() === '') return true;
  if (ehWrapperUnico(texto)) return true;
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
    if (bashPermitido(comando, { botB: vemDoBotB() })) return null;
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
