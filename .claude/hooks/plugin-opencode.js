'use strict';

// Núcleo do plugin OpenCode v2 do projeto (carregado por .opencode/plugins/phati-gates.js).
// Aplica os hooks de .claude/settings.json nos eventos que o OpenCode 2.7 expõe de fato:
//   execute.before  -> PreToolUse
//   execute.after   -> PostToolUse
//   session prompt  -> UserPromptSubmit
//   experimental.idle -> Stop (experimental, real em @opencode/plugin 2.7.0)
// O adaptador só marca executor quando PHATI_EXECUTOR_ATIVO=1 (wrappers executores).
const path = require('node:path');

const RAIZ = path.resolve(__dirname, '..', '..');

// Nomes da v2 para os nomes que os gates esperam.
const NOMES = {
  shell: 'Bash',
  bash: 'Bash',
  read: 'Read',
  edit: 'Edit',
  write: 'Write',
  patch: 'Edit',
  grep: 'Grep',
  glob: 'Glob',
  question: 'AskUserQuestion',
  skill: 'Skill',
  subagent: 'Agent',
  task: 'Agent',
  webfetch: 'WebFetch',
  websearch: 'WebSearch',
};
// Ferramentas sem efeito no ambiente: passam sem gate.
const SEM_GATE = new Set(['question']);

function nomeDoTool(ferramenta) {
  if (typeof ferramenta !== 'string') return null;
  if (NOMES[ferramenta]) return NOMES[ferramenta];
  if (/^phati[-_]executor[_.-]?phati[-_]executor$/i.test(ferramenta) || ferramenta === 'phati_executor') {
    return 'mcp__phati-executor__phati_executor';
  }
  if (/^context7[-_.]/i.test(ferramenta)) {
    return `mcp__context7__${ferramenta.replace(/^context7[-_.]/, '')}`;
  }
  return null;
}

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
  if (ferramenta === 'shell' || ferramenta === 'bash') return { command: args.command, description: args.description };
  if (ferramenta === 'question') {
    const q = normalizarPergunta(args);
    return q && typeof q === 'object' ? { ...q } : args;
  }
  if (ferramenta === 'subagent' || ferramenta === 'task') {
    const agente = args.agent ?? args.subagent_type ?? args.agentID;
    const modelo = args.model && typeof args.model === 'object' && ('providerID' in args.model || 'id' in args.model)
      ? undefined
      : args.model;
    return { ...args, ...(typeof agente === 'string' ? { subagent_type: agente } : {}), ...(modelo !== undefined ? { model: modelo } : {}) };
  }
  const saida = { ...args };
  const caminho = args.filePath ?? args.file_path ?? args.path;
  if (typeof caminho === 'string') saida.file_path = caminho;
  return saida;
}

function textoDeResultado(result) {
  if (typeof result === 'string') return result;
  if (!result || typeof result !== 'object') return '';
  if (typeof result.output === 'string') return result.output;
  if (typeof result.content === 'string') return result.content;
  if (Array.isArray(result.content)) {
    return result.content.map((c) => (typeof c === 'string' ? c : c && typeof c.text === 'string' ? c.text : '')).join('');
  }
  return '';
}

function valorDeResultado(result) {
  if (result && typeof result === 'object' && 'output' in result) return result.output;
  if (result && typeof result === 'object' && 'content' in result) return result.content;
  return result;
}

function respostaQuestion(input, result) {
  const perguntas = normalizarPergunta(input)?.questions || [];
  const valor = valorDeResultado(result);
  const answers = {};
  if (valor && typeof valor === 'object' && !Array.isArray(valor) && valor.answers && typeof valor.answers === 'object') {
    return { answers: valor.answers };
  }
  const lista = Array.isArray(valor) ? valor : [];
  if (lista.length) {
    perguntas.forEach((q, i) => {
      const resposta = lista[i];
      if (typeof resposta === 'string') answers[q.question] = resposta;
      else if (Array.isArray(resposta)) answers[q.question] = resposta.map(String).join(', ');
      else if (resposta && typeof resposta === 'object') {
        answers[q.question] = String(resposta.label ?? resposta.answer ?? resposta.value ?? JSON.stringify(resposta));
      }
    });
    if (Object.keys(answers).length) return { answers };
  }
  if (typeof valor === 'string') {
    try {
      const json = JSON.parse(valor);
      if (json && typeof json === 'object' && json.answers && typeof json.answers === 'object') return { answers: json.answers };
      if (Array.isArray(json)) {
        perguntas.forEach((q, i) => {
          const resposta = json[i];
          if (typeof resposta === 'string') answers[q.question] = resposta;
          else if (Array.isArray(resposta)) answers[q.question] = resposta.map(String).join(', ');
        });
        return { answers };
      }
    } catch { /* texto livre não é resposta estruturada */ }
  }
  return { answers };
}

function respostaTool(ferramenta, status, result, error, input) {
  if (status !== 'completed') {
    return { error: (error && (error.message || String(error))) || 'ferramenta falhou' };
  }
  if (ferramenta === 'question') return respostaQuestion(input, result);
  if (ferramenta === 'shell' || ferramenta === 'bash') {
    return { stdout: textoDeResultado(result), stderr: '' };
  }
  if (result && typeof result === 'object' && !Array.isArray(result)) return result;
  return { output: result };
}

function ultimoTextoAssistente(mensagens) {
  const lista = Array.isArray(mensagens) ? mensagens : (Array.isArray(mensagens?.messages) ? mensagens.messages : []);
  let ultimo = '';
  for (const m of lista) {
    const papel = m?.role || m?.info?.role;
    const tipo = m?.type;
    if (papel !== 'assistant' && tipo !== 'assistant') continue;
    const partes = Array.isArray(m?.content) ? m.content : (Array.isArray(m?.parts) ? m.parts : []);
    const texto = partes
      .filter((p) => p && (p.type === 'text' || typeof p.text === 'string'))
      .map((p) => (typeof p.text === 'string' ? p.text : ''))
      .join('\n')
      .trim();
    if (texto) ultimo = texto;
  }
  return ultimo;
}

function instalar(ctx, opcoes = {}) {
  const adaptar = opcoes.adaptar || require(path.join(RAIZ, '.claude', 'hooks', 'adaptador-executor.js')).adaptar;
  const adaptarEvento = opcoes.adaptarEvento || require(path.join(RAIZ, '.claude', 'hooks', 'adaptador-executor.js')).adaptarEvento;
  const env = opcoes.env || process.env;
  const dir = path.resolve((ctx.location && ctx.location.directory) || process.cwd());
  const chaveGuardados = Symbol.for('phati.opencode.gates.instalados');
  const guardados = globalThis[chaveGuardados] || (globalThis[chaveGuardados] = new Set());
  if (guardados.has(dir)) return () => {};
  guardados.add(dir);

  const pendentes = new Map();
  const continuando = new Set();
  const contextoDe = (id) => {
    if (!id) return '';
    const lista = pendentes.get(id);
    if (!lista || !lista.length) return '';
    pendentes.delete(id);
    return lista.join('\n\n');
  };
  const enfileirar = (id, texto) => {
    if (!id || typeof texto !== 'string' || !texto) return;
    const lista = pendentes.get(id) || [];
    lista.push(texto);
    pendentes.set(id, lista);
  };
  // Só a sessão real do wrapper (PHATI_SESSION_ID) ou do OpenCode (event.sessionID).
  // Sem fallback inventado: sessão ausente fica nula e os gates que dependem dela negam (falha fechada).
  const idSessao = (event) => env.PHATI_SESSION_ID || event?.sessionID || null;

  const promessas = [];
  promessas.push(ctx.tool.hook('execute.before', async (event) => {
    const ferramenta = event?.tool;
    if (SEM_GATE.has(ferramenta) && !NOMES[ferramenta]) return;
    const nome = nomeDoTool(ferramenta);
    if (!nome) throw new Error(`ferramenta sem gate no executor DeepSeek: ${ferramenta}`);
    const veredito = adaptar({
      hook_event_name: 'PreToolUse',
      tool_name: nome,
      tool_input: entradaDoGate(ferramenta, event.input),
      cwd: dir,
      session_id: idSessao(event),
    });
    if (veredito.decisao === 'deny') throw new Error(veredito.motivo);
    if (typeof veredito.updatedInput?.command === 'string' && event.input && typeof event.input === 'object') {
      event.input.command = veredito.updatedInput.command;
    }
    if (veredito.additionalContext) enfileirar(event.sessionID, veredito.additionalContext);
  }));

  promessas.push(ctx.tool.hook('execute.after', async (event) => {
    const nome = nomeDoTool(event?.tool) || event?.tool;
    if (typeof nome !== 'string' || !nome) return;
    const payload = {
      hook_event_name: 'PostToolUse',
      session_id: idSessao(event),
      tool_name: nome,
      tool_input: entradaDoGate(event.tool, event.input),
      tool_response: respostaTool(event.tool, event.status, event.result, event.error, event.input),
      cwd: dir,
    };
    const resultado = adaptarEvento('PostToolUse', payload, { env, cwd: dir });
    if (resultado.additionalContext) enfileirar(event.sessionID, resultado.additionalContext);
    if (resultado.decisao === 'block' && resultado.motivo) enfileirar(event.sessionID, resultado.motivo);
  }));

  if (ctx.session && typeof ctx.session.hook === 'function') {
    promessas.push(ctx.session.hook('prompt', async (event) => {
      continuando.delete(event.sessionID);
      const payload = {
        hook_event_name: 'UserPromptSubmit',
        session_id: idSessao(event),
        prompt: typeof event?.prompt?.text === 'string' ? event.prompt.text : '',
        cwd: dir,
      };
      const resultado = adaptarEvento('UserPromptSubmit', payload, { env, cwd: dir });
      if (resultado.additionalContext) enfileirar(event.sessionID, resultado.additionalContext);
      // O hook prompt do OpenCode não tem API de rejeição tipada; o bloqueio vira contexto
      // para o próximo pedido ao modelo, sem descartar o prompt do mantenedor.
      if (resultado.decisao === 'block' && resultado.motivo) enfileirar(event.sessionID, resultado.motivo);
    }));

    promessas.push(ctx.session.hook('context', async (event) => {
      const texto = contextoDe(event?.sessionID);
      if (texto && Array.isArray(event.system)) event.system.push({ type: 'text', text: texto });
    }));

    // Stop: hook experimental.idle do OpenCode 2.7.0, que roda antes da sessão ficar ociosa.
    // Não tem retorno de bloqueio; o equivalente a decision:block é admitir uma mensagem
    // sintética com o motivo, como a documentação do hook descreve.
    if (typeof ctx.session.hook === 'function') {
      const registro = ctx.session.hook('experimental.idle', async (event) => {
        const sessao = event?.sessionID;
        if (!sessao) return;
        let texto = '';
        try {
          const mensagens = await ctx.session.context({ sessionID: sessao });
          texto = ultimoTextoAssistente(mensagens);
        } catch { /* sem transcript: hooks decidem com o que houver */ }
        const ativo = continuando.has(sessao);
        const payload = {
          hook_event_name: 'Stop',
          session_id: idSessao(event),
          cwd: dir,
          stop_hook_active: ativo,
          last_assistant_message: texto,
          transcript_path: null,
        };
        const resultado = adaptarEvento('Stop', payload, { env, cwd: dir });
        if (resultado.decisao === 'block' && resultado.motivo && !ativo) {
          continuando.add(sessao);
          try {
            if (typeof ctx.session.synthetic === 'function') {
              await ctx.session.synthetic({ sessionID: sessao, text: resultado.motivo });
            }
          } catch { /* falha aberta: não travar a parada */ }
        } else {
          continuando.delete(sessao);
        }
      });
      if (registro && typeof registro.catch === 'function') {
        promessas.push(registro.catch(() => {}));
      } else {
        promessas.push(registro);
      }
    }
  }

  const pronto = Promise.all(promessas.map((p) => Promise.resolve(p).catch(() => {})));
  return () => {
    guardados.delete(dir);
    pendentes.clear();
    continuando.clear();
    return pronto;
  };
}

module.exports = {
  RAIZ,
  NOMES,
  SEM_GATE,
  nomeDoTool,
  mapearFerramenta: nomeDoTool,
  normalizarPergunta,
  entradaDoGate,
  textoDeResultado,
  valorDeResultado,
  respostaQuestion,
  converterRespostaPergunta: respostaQuestion,
  respostaTool,
  ultimoTextoAssistente,
  instalar,
};
