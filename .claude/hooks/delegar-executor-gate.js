#!/usr/bin/env node
// delegar-executor-gate — PreToolUse(Edit|Write|NotebookEdit): na sessão principal,
// nega edição de código e manda o trabalho ao subagente `executor`.
//
// Por que existe: regra escrita em contexto é esquecida; o hook é determinístico.
// A sessão principal planeja, delega e confere a saída; quem edita é o executor.
//
// Como o subagente é reconhecido: a doc oficial de hooks (code.claude.com/docs/en/hooks,
// consultada em 2026-11-15) diz que o payload de PreToolUse dentro de subagente traz
// `agent_id` (e `agent_type`). Na sessão principal `agent_id` não vem. Por isso o
// veredito usa só `agent_id`, não `agent_type` (que também existe com `--agent`).
//
// Escapes legítimos:
//   - chamada com `agent_id` (subagente, p.ex. o executor) passa.
//   - caminho fora do projeto, extensão que não é código, ou pasta de texto/config
//     (`specs/`, `.specify/`, `sessoes/`, `docs/`, `.claude/`, `.agents/`) passa.
// shortcut: "código" = extensão da lista + pasta servidor/navegador/scripts/testes.
// Notebook (.ipynb) e arquivo de código fora dessas pastas passam; subir a lista se
// isso virar brecha.

const os = require('node:os');
const path = require('node:path');
const { lerPayload } = require(path.join(__dirname, 'ler-payload.js'));
const { sessaoValida, caminhoEstado, lerEstado } = require(path.join(__dirname, 'executor-padrao-gate.js'));

const FERRAMENTAS = new Set(['Edit', 'Write', 'NotebookEdit']);
const EXTENSOES_CODIGO = new Set(['.py', '.js', '.ts', '.html', '.css', '.json', '.yaml', '.yml', '.sql', '.sh']);
const PASTAS_CODIGO = new Set(['servidor', 'navegador', 'scripts', 'testes', 'tests']);
const PASTAS_LIVRES = new Set(['specs', '.specify', 'sessoes', 'docs', '.claude', '.agents']);

// Executor efetivo do chat (pedido da tarefa ou padrão) quando ele é externo
// (deepseek/codex). Sem estado, estado inválido, session_id hostil ou haiku:
// null, e a mensagem padrão (subagent_type=executor) continua valendo.
function executorDoChat(entrada, home) {
  if (!entrada || !sessaoValida(entrada.session_id)) return null;
  const base = home || process.env.HOME || os.homedir();
  const estado = lerEstado(caminhoEstado(base, entrada.session_id));
  const efetivo = estado.pedido_tarefa || estado.padrao;
  return efetivo === 'deepseek' || efetivo === 'codex' ? efetivo : null;
}

function decidir(entrada, raiz, home) {
  if (!entrada || typeof entrada !== 'object') return null;
  if (entrada.agent_id) return null;
  if (!FERRAMENTAS.has(entrada.tool_name)) return null;

  const input = entrada.tool_input;
  const alvo = input && typeof input === 'object' ? (input.file_path ?? input.notebook_path) : undefined;
  if (typeof alvo !== 'string' || alvo === '') return null;

  const base = raiz || entrada.cwd || process.cwd();
  const rel = path.relative(base, path.resolve(base, alvo));
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return null;

  const partes = rel.split(/[\\/]+/);
  if (partes.some((p) => PASTAS_LIVRES.has(p))) return null;
  if (!EXTENSOES_CODIGO.has(path.extname(rel).toLowerCase())) return null;
  if (!partes.some((p) => PASTAS_CODIGO.has(p))) return null;

  const executor = executorDoChat(entrada, home);
  const instrucao = executor
    ? `Delegue ao executor do chat: phati-executor-${executor} pelo Bash `
      + `(phati-executor-${executor} [--aprovado <cmd>]... <diretorio> <tarefa>, sem timeout).`
    : 'Delegue ao executor (Agent subagent_type=executor) com objetivo, arquivos, '
      + 'comando de verificação e limites; quando o mantenedor pedir, use os wrappers '
      + '`phati-executor-codex` ou `phati-executor-deepseek`. A sessão principal só planeja e confere a saída.';

  return `[delegar-executor-gate] ${entrada.tool_name} em código (${rel.split(path.sep).join('/')}) na sessão principal. ${instrucao}`;
}

module.exports = { decidir };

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
