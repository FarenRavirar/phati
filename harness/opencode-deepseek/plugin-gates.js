// Plugin OpenCode v2 (API ctx.tool.hook; V1 não carrega, medido em 2026-12-13): aplica os mesmos
// PreToolUse do Claude Code (via adaptador-executor.js) ao DeepSeek. Fail-closed: ferramenta sem mapa é negada.
// O núcleo vem da raiz confiável do repositório (marcador substituído na instalação), nunca do diretório alvo.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// Nomes da v2 (doc migrate-v1: bash->shell, write/patch->edit) para os nomes que os gates esperam.
const NOMES = { shell: 'Bash', read: 'Read', edit: 'Edit', write: 'Write', grep: 'Grep', glob: 'Glob', question: 'AskUserQuestion' };
// Ferramentas sem efeito no ambiente: passam sem gate.
const SEM_GATE = new Set();

// O OpenCode chama a ferramenta de `question`, com `questions`, lista solta ou pergunta única;
// os gates esperam o formato de `AskUserQuestion` (`{ questions: [...] }`).
function normalizarPergunta(input) {
  if (Array.isArray(input)) return { questions: input };
  if (input && typeof input === 'object') {
    if (Array.isArray(input.questions)) return input;
    if (typeof input.question === 'string') return { questions: [input] };
  }
  return input;
}

function entradaDoGate(ferramenta, input) {
  const args = input && typeof input === 'object' ? input : {};
  if (ferramenta === 'shell') return { command: args.command, description: args.description };
  if (ferramenta === 'question') {
    const perguntas = normalizarPergunta(args);
    return perguntas && typeof perguntas === 'object' ? { ...perguntas } : args;
  }
  const saida = { ...args };
  const caminho = args.filePath ?? args.file_path ?? args.path;
  if (typeof caminho === 'string') saida.file_path = caminho;
  return saida;
}

// Sessão real entregue pelo wrapper (PHATI_SESSION_ID) ou pelo OpenCode (event.sessionID).
// Sem fallback inventado: sessão ausente fica nula e os gates que dependem dela negam (falha fechada).
function idSessao(event) {
  return process.env.PHATI_SESSION_ID || event?.sessionID || null;
}

export default {
  id: 'phati.gates',
  async setup(ctx) {
    const { adaptar } = require('__PHATI_RAIZ__/.claude/hooks/adaptador-executor.js');
    await ctx.tool.hook('execute.before', (event) => {
      const ferramenta = event?.tool;
      if (SEM_GATE.has(ferramenta)) return;
      const nome = NOMES[ferramenta];
      if (!nome) throw new Error(`ferramenta sem gate no executor DeepSeek: ${ferramenta}`);
      const veredito = adaptar({
        hook_event_name: 'PreToolUse',
        session_id: idSessao(event),
        tool_name: nome,
        tool_input: entradaDoGate(ferramenta, event.input),
        cwd: ctx.location?.directory || process.cwd(),
      });
      if (veredito.decisao === 'deny') throw new Error(veredito.motivo);
      if (typeof veredito.updatedInput?.command === 'string' && event.input && typeof event.input === 'object') {
        event.input.command = veredito.updatedInput.command;
      }
    });
  },
};
