#!/usr/bin/env node
// executor-padrao-gate — impõe o executor padrão (ou pedido da tarefa) do chat.
//
// Por que existe: o orquestrador não pode depender da memória para escolher o
// executor. Este hook grava o padrão do chat em disco (UserPromptSubmit) e nega
// (PreToolUse) a chamada que contraria esse padrão.
//
// Estado: ${HOME}/.claude/state/executor-padrao/<session_id>.json
//   { "padrao": "deepseek"|"haiku"|"codex"|"gemini-ph"|"gemini-tati"|null, "pedido_tarefa": ...|null }
// Executor efetivo = pedido_tarefa || padrao. Sem nenhum, o hook permite tudo.
// Arquivo ausente = sessão sem padrão. Arquivo existente e ilegível (JSON quebrado) = fail-closed:
// o PreToolUse nega chamada a executor até o mantenedor gravar o padrão de novo.
// Gravação é atômica (temporário + rename) e sob trava por sessão (<estado>.lock).
//
// session_id ausente ou fora de [A-Za-z0-9_-]: não grava e não bloqueia (o id
// vira nome de arquivo, então o filtro também barra travessia de caminho).
//
// Payload inválido ou JSON quebrado: permite, sem exceção — hook nunca pode
// travar a sessão.

'use strict';

const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { lerPayload } = require(path.join(__dirname, 'ler-payload.js'));

const VALIDOS = new Set(['deepseek', 'haiku', 'codex', 'gemini-ph', 'gemini-tati']);
const ALIAS = {
  deepseek: 'deepseek', haiku: 'haiku', codex: 'codex', luna: 'codex', gpt: 'codex',
  'gemini ph': 'gemini-ph', 'gemini tati': 'gemini-tati', tati: 'gemini-tati',
};
// "PH" e "Tati" só valem como executor depois de "use"/"como padrão" (ou com "Gemini"),
// nunca soltos: "PH" é o nome do mantenedor e "pH" é a medida do solo. normalizarExecutor
// aceita "PH" exato (maiúsculo) e recusa "pH"/"ph".
const EXEC = '(deepseek|haiku|codex|luna|gpt|(?:gemini\\s+)?(?:ph|tati))';
const MENCIONA_SOLTA = /\b(?:deepseek|haiku|codex|luna|gpt|gemini)\b/i;

const WRAPPER_DEEPSEEK = 'phati-executor-deepseek';
const WRAPPER_CODEX = 'phati-executor-codex';
const WRAPPER_GEMINI = 'phati-executor-gemini';
// Par do Claude (spec 018, R19): é o canal entre os bots, não um executor externo escolhível
// por padrão. Por isso passa em qualquer padrão do chat; a espera continua bloqueando.
const WRAPPER_HERMES = 'phati-executor-hermes';

const PICO_DEEPSEEK_MSG = 'entrou no horário de pico DeepSeek; pergunte ao mantenedor por AskUserQuestion se quer continuar e, se sim, repita com --pico-aprovado';
const RECUSA_DEEPSEEK_MSG = 'o mantenedor recusou o DeepSeek nesta janela de pico; siga a tarefa com o Haiku (Agent subagent_type executor; ajudante-haiku para leitura), sem perguntar de novo';

// Pico DeepSeek: regra única em .claude/deepseek-horario.json, compartilhada
// com o wrapper phati-executor-deepseek (fim de semana e feriados off-peak).
// `agora` é ISO 8601 injetável (PHATI_AGORA_UTC) para teste.
const { calcularJanelaPico } = require(path.join(__dirname, 'deepseek-horario.js'));

function dirEstadoPico(home) {
  return process.env.PHATI_ESTADO_PICO_DIR
    || path.join(home, '.claude', 'state', 'deepseek-pico');
}

// Arquivo ilegível ou JSON quebrado conta como sem decisão (nem aprovado nem recusado).
function estadoPico(base, janela) {
  if (!janela) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(dirEstadoPico(base), `${janela.id}.json`), 'utf8'));
  } catch {
    return null;
  }
}

function janelaPicoAprovada(base, janela) {
  const dados = estadoPico(base, janela);
  return Boolean(dados && dados.aprovado === true);
}

// Recusa do mantenedor vale para a janela inteira: o DeepSeek fica negado até ela fechar.
function janelaPicoRecusada(base, janela) {
  const dados = estadoPico(base, janela);
  return Boolean(dados && dados.recusado === true);
}

function gravarDecisaoPico(base, janela, aprovado) {
  const conteudo = aprovado
    ? { aprovado: true, janela: janela.id }
    : { aprovado: false, recusado: true, janela: janela.id };
  try {
    fs.mkdirSync(dirEstadoPico(base), { recursive: true });
    fs.writeFileSync(path.join(dirEstadoPico(base), `${janela.id}.json`), JSON.stringify(conteudo));
  } catch {
    // falha de escrita não pode derrubar a sessão
  }
}

// "X como padrão (deste chat)", com substantivo opcional:
// "X como modelo padrão", "X como o executor padrão", "X como subagente padrão".
const PADRAO_COMO = new RegExp(
  `\\b${EXEC}\\s+como\\s+(?:o\\s+)?(?:(?:modelo|executor|agente|subagente)\\s+)?padr[ãa]o\\b`,
  'i',
);
// "a partir do próximo use X", "a partir de agora use X".
const PADRAO_PARTIR = new RegExp(`\\ba\\s+partir\\s+(?:de|do|da|deste|desta|dos|das)\\b[^.\\n]{0,40}?\\b${EXEC}\\b`, 'i');
// "use X"/"usa X" em forma imperativa = pedido só desta tarefa. "usar", "usei" e
// "utilize" não contam (citação, não ordem).
const PEDIDO = new RegExp(`\\b(?:use|usa)\\s+(?:o\\s+|a\\s+)?${EXEC}\\b`, 'i');
// Negação na mesma frase, antes do executor (texto sem acento). Vale para padrão e pedido.
const NEGACAO = /\b(?:nao|nunca|jamais|sem|nem)\b/;
// O que pode vir antes do "use" para ainda ser ordem: nada, ou "por favor"/"agora"/"então"/"ok".
// Qualquer outra palavra (ex.: "eu não falei para", "ele") tira a ordem.
const PREFIXO_IMPERATIVO = /^(?:(?:agora|entao|por favor|pfv|pf|ok)[\s,]*)*$/;
const DESFAZER = /\b(?:desfa[çc]a|desfaz|desfazer|remova|remover|tire|tirar|apague|apagar)\b[^.\n]{0,40}?\bpadr[ãa]o\b/i;
const SEM_PADRAO = /\bsem\s+padr[ãa]o\b/i;

// "esperar" do mantenedor segura o executor até o próximo prompt. Texto sem acento
// (semAcento). Exceção: pedido que já manda usar executor ("com executor", "monitore").
// Só o verbo: "a espera do CI" (substantivo) não liga a espera.
const ESPERAR = /\b(?:esperar|espere|aguardar|aguarde)\b/;
const EXCECAO_ESPERA = /\bcom executor\b|\bus(?:e|ar|a) (?:o )?executor\b|\bmonitore\b|\bexceto\b|\bmas rode\b/;
// Resposta de AskUserQuestion que começa com "Esperar" liga a espera.
const RESPOSTA_ESPERAR = /^esperar\b/;
const ESPERA_MSG = 'Mantenedor mandou esperar. Não acionar executor. Pare e aguarde o aviso dele; ele manda o próximo passo.';

const OPERADORES = new Set([';', '&&', '||', '|', '&', '(', ')', '{', '}', '#']);

function normalizarExecutor(token) {
  if (typeof token !== 'string') return null;
  const partes = token.trim().split(/\s+/);
  const chave = partes[partes.length - 1];
  if (chave === 'ph') return null; // "pH" (medida), nunca o executor
  if (chave === 'PH') return 'gemini-ph';
  return ALIAS[partes.join(' ').toLowerCase()] || null;
}

// Chave do Gemini ("ph"|"tati") de um executor gemini-*; null para os demais.
function chaveGemini(executor) {
  return executor === 'gemini-ph' ? 'ph' : executor === 'gemini-tati' ? 'tati' : null;
}

// Como o usuário chama o executor no Bash (texto da mensagem e da negativa).
function chamadaDoExecutor(executor) {
  const chave = chaveGemini(executor);
  return chave ? `${WRAPPER_GEMINI} ${chave}` : `phati-executor-${executor}`;
}

function semAcento(texto) {
  return texto.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

function esperaNoPrompt(prompt) {
  const texto = semAcento(prompt);
  return ESPERAR.test(texto) && !EXCECAO_ESPERA.test(texto);
}

function respostaEsperaAtiva(respostas) {
  return Object.values(respostas).flat().some((r) => typeof r === 'string' && RESPOSTA_ESPERAR.test(semAcento(r).trim()));
}

function sessaoValida(id) {
  return typeof id === 'string' && id.length > 0 && /^[A-Za-z0-9_-]+$/.test(id);
}

function caminhoEstado(home, sessionId) {
  return path.join(home, '.claude', 'state', 'executor-padrao', `${sessionId}.json`);
}

// Arquivo ausente é sessão sem padrão. Arquivo que existe e não lê como objeto JSON é
// `invalido: true`: o PreToolUse nega chamada a executor (fail-closed), em vez de liberar tudo.
function lerEstado(caminho) {
  let bruto;
  try {
    bruto = fs.readFileSync(caminho, 'utf8');
  } catch (erro) {
    if (erro.code === 'ENOENT') return { padrao: null, pedido_tarefa: null, espera: false };
    return { padrao: null, pedido_tarefa: null, espera: false, invalido: true };
  }
  let dados;
  try {
    dados = JSON.parse(bruto);
  } catch {
    return { padrao: null, pedido_tarefa: null, espera: false, invalido: true };
  }
  if (!dados || typeof dados !== 'object' || Array.isArray(dados)) {
    return { padrao: null, pedido_tarefa: null, espera: false, invalido: true };
  }
  return {
    padrao: VALIDOS.has(dados.padrao) ? dados.padrao : null,
    pedido_tarefa: VALIDOS.has(dados.pedido_tarefa) ? dados.pedido_tarefa : null,
    // Estado antigo, sem o campo, lê como false.
    espera: dados.espera === true,
  };
}

// Escrita atômica: grava num arquivo temporário da mesma pasta e troca pelo definitivo
// (rename). Falha é avisada em stderr e devolve false; não derruba o hook.
function salvarEstado(caminho, estado) {
  const temporario = `${caminho}.${randomUUID()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(caminho), { recursive: true });
    fs.writeFileSync(temporario, JSON.stringify({
      padrao: estado.padrao ?? null,
      pedido_tarefa: estado.pedido_tarefa ?? null,
      espera: estado.espera === true,
    }));
    fs.renameSync(temporario, caminho);
    return true;
  } catch (erro) {
    try { fs.rmSync(temporario, { force: true }); } catch { /* sem temporário para limpar */ }
    process.stderr.write(`executor-padrao-gate: falha ao gravar o estado da sessão (${erro.code || erro.message}); o padrão pode não valer\n`);
    return false;
  }
}

// Trava por sessão: arquivo `<estado>.lock` criado com 'wx' (falha se existe). Espera curta
// entre tentativas, com teto; trava com mais de TRAVA_VELHA_MS é de processo morto e expira.
const TRAVA_TENTATIVAS = 100;
const TRAVA_ESPERA_MS = 20;
const TRAVA_VELHA_MS = 10000;

function esperarMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function adquirirTrava(caminho, { tentativas, esperaMs }) {
  const trava = `${caminho}.lock`;
  try {
    fs.mkdirSync(path.dirname(caminho), { recursive: true });
  } catch {
    return null; // pasta sem acesso: a gravação também falharia, e ela avisa
  }
  for (let i = 0; i < tentativas; i += 1) {
    try {
      fs.closeSync(fs.openSync(trava, 'wx'));
      return trava;
    } catch (erro) {
      if (erro.code !== 'EEXIST') return null;
      try {
        if (Date.now() - fs.statSync(trava).mtimeMs > TRAVA_VELHA_MS) fs.rmSync(trava, { force: true });
      } catch { /* sumiu entre o teste e o stat: tenta de novo */ }
      esperarMs(esperaMs);
    }
  }
  return null;
}

// Leitura, mudança e gravação do estado sob a trava da sessão. `mudar` recebe o estado
// atual e devolve o novo, ou null para não gravar. Devolve false se não gravou.
function atualizarComTrava(caminho, mudar, opcoes = {}) {
  const trava = adquirirTrava(caminho, {
    tentativas: opcoes.tentativas ?? TRAVA_TENTATIVAS,
    esperaMs: opcoes.esperaMs ?? TRAVA_ESPERA_MS,
  });
  if (!trava) {
    process.stderr.write('executor-padrao-gate: estado da sessão indisponível (trava ocupada ou pasta sem acesso); esta atualização não foi gravada\n');
    return false;
  }
  try {
    const novo = mudar(lerEstado(caminho));
    if (novo === null) return true;
    return salvarEstado(caminho, novo);
  } finally {
    fs.rmSync(trava, { force: true });
  }
}

function atualizarEstado(estado, delta) {
  const novo = {
    padrao: estado.padrao ?? null,
    pedido_tarefa: estado.pedido_tarefa ?? null,
    espera: estado.espera === true,
  };
  if (Object.prototype.hasOwnProperty.call(delta, 'padrao')) novo.padrao = delta.padrao;
  if (Object.prototype.hasOwnProperty.call(delta, 'pedido_tarefa')) novo.pedido_tarefa = delta.pedido_tarefa;
  if (Object.prototype.hasOwnProperty.call(delta, 'espera')) novo.espera = delta.espera === true;
  return novo;
}

// Primeira ocorrência de `re` que `valido` aceita (ou null). Ocorrência recusada
// não esconde a seguinte: "não uso X como padrão. use X como padrão" ainda conta.
function primeiroValido(prompt, re, valido) {
  const g = new RegExp(re.source, `${re.flags.replace('g', '')}g`);
  for (let m = g.exec(prompt); m; m = g.exec(prompt)) {
    if (valido(m, prompt)) return m;
  }
  return null;
}

// Texto da frase antes da posição `indice` (sem acento, aparado). Frase acaba em . ! ? ; ou quebra de linha.
function trechoAntes(prompt, indice) {
  const antes = prompt.slice(0, indice);
  const corte = Math.max(...['.', '!', '?', ';', '\n'].map((c) => antes.lastIndexOf(c)));
  return semAcento(antes.slice(corte + 1)).trim();
}

// Traduz o prompt em mudanças de estado. Cada chave presente no delta é uma
// escrita; a ausência de chave significa "não mexe".
function interpretarPrompt(prompt) {
  if (typeof prompt !== 'string') return { mudou: false };

  if (DESFAZER.test(prompt) || SEM_PADRAO.test(prompt)) {
    return { mudou: true, padrao: null };
  }

  const semNegacao = (m, texto) => !NEGACAO.test(trechoAntes(texto, m.index));
  for (const re of [PADRAO_COMO, PADRAO_PARTIR]) {
    const m = primeiroValido(prompt, re, semNegacao);
    if (m) {
      const executor = normalizarExecutor(m[1]);
      // Definir padrão descarta o pedido avulso para o padrão valer já.
      if (executor) return { mudou: true, padrao: executor, pedido_tarefa: null };
    }
  }

  const pedido = primeiroValido(prompt, PEDIDO, (m, texto) => PREFIXO_IMPERATIVO.test(trechoAntes(texto, m.index)));
  if (pedido) {
    const executor = normalizarExecutor(pedido[1]);
    if (executor) return { mudou: true, pedido_tarefa: executor };
  }

  if (!MENCIONA_SOLTA.test(prompt)) {
    return { mudou: true, pedido_tarefa: null };
  }

  return { mudou: false };
}

// Texto que o Claude Code ou outra sessão injeta no UserPromptSubmit (relatório de
// subagente, notificação, mensagem entre sessões, log colado) não é fala do mantenedor.
// A doc oficial (code.claude.com/docs/en/hooks.md#userpromptsubmit, "UserPromptSubmit
// input") não traz campo de origem: o payload tem só `prompt`, e o hook também dispara
// no relatório de subagente em segundo plano e na mensagem de outra sessão. Por isso o
// filtro procura a marca em qualquer posição do texto, não só no início.
const MARCAS_NAO_MANTENEDOR = [
  'Another Claude session sent a message', '<agent-message', '[Subagent hand-back]',
  '[SYSTEM NOTIFICATION', '<task-notification', '<system-reminder', 'Stop hook feedback',
];

function ehFalaDoMantenedor(prompt) {
  return !MARCAS_NAO_MANTENEDOR.some((marca) => prompt.includes(marca));
}

// Todo prompt do mantenedor recalcula a espera: prompt sem "esperar" avisa que ela acabou.
function processarPrompt(entrada, home) {
  if (!sessaoValida(entrada.session_id)) return;
  if (typeof entrada.prompt !== 'string') return;
  if (!ehFalaDoMantenedor(entrada.prompt)) return;
  const delta = interpretarPrompt(entrada.prompt);
  const espera = esperaNoPrompt(entrada.prompt);
  atualizarComTrava(caminhoEstado(home, entrada.session_id), (atual) => {
    if (!delta.mudou && atual.espera === espera) return null;
    return atualizarEstado(atual, { ...delta, espera });
  });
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
// as demais flags (--pico-aprovado, --deploy-phati-dev, ...) não.
function separarArgs(args) {
  const posicionais = [];
  const flags = new Set();
  let i = 0;
  while (i < args.length) {
    const t = args[i];
    if (OPERADORES.has(t) || t.startsWith('>') || t.startsWith('<')) break;
    if (t === '--aprovado') { i += 2; continue; }
    if (t.startsWith('--aprovado=')) { flags.add('--aprovado'); i += 1; continue; }
    if (t.startsWith('-')) { flags.add(t); i += 1; continue; }
    posicionais.push(t);
    i += 1;
  }
  return { posicionais, flags };
}

const ATRIBUICAO = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHELL_C = /^-[a-zA-Z]*c[a-zA-Z]*$/;

// Comando que o segmento executa: pula `rtk [bypass]`, `env [-opt] VAR=v` e
// atribuições `VAR=v`. Devolve [] se não sobrar comando.
function comandoExecutado(tokens) {
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (ATRIBUICAO.test(t)) { i += 1; continue; }
    const base = path.basename(t);
    if (base === 'rtk') { i += tokens[i + 1] === 'bypass' ? 2 : 1; continue; }
    if (base === 'env') {
      i += 1;
      while (i < tokens.length && (ATRIBUICAO.test(tokens[i]) || tokens[i].startsWith('-'))) i += 1;
      continue;
    }
    return tokens.slice(i);
  }
  return [];
}

// Só conta wrapper que é o comando executado de um segmento. Citado como
// argumento (ls, cat, grep...) ou dentro de texto entre aspas não conta.
// `bash|sh -c '<texto>'` é analisado como um comando novo.
function coletarWrappers(comando, acc) {
  const tokens = tokenizar(comando);
  let segmento = [];
  const processar = () => {
    const cmd = comandoExecutado(segmento);
    segmento = [];
    if (cmd.length === 0) return;
    const base = path.basename(cmd[0]);
    if ((base === 'bash' || base === 'sh') && cmd.length >= 3 && SHELL_C.test(cmd[1])) {
      coletarWrappers(cmd[2], acc);
    } else if (base === WRAPPER_DEEPSEEK || base === WRAPPER_CODEX || base === WRAPPER_GEMINI || base === WRAPPER_HERMES) {
      acc.push({ wrapper: base, args: cmd.slice(1) });
    }
  };
  for (const t of tokens) {
    if (OPERADORES.has(t)) processar();
    else segmento.push(t);
  }
  processar();
  return acc;
}

// Uma invocação por wrapper encontrado. O diretório é o primeiro posicional; um
// posicional puramente numérico logo depois dele é a forma antiga com timeout.
function analisarInvocacoes(comando) {
  if (typeof comando !== 'string' || comando === '') return [];
  return coletarWrappers(comando, []).map(({ wrapper, args }) => {
    const { posicionais, flags } = separarArgs(args);
    const temTimeout = posicionais.length >= 2 && /^[0-9]+$/.test(posicionais[1]);
    return { wrapper, posicionais, temTimeout, picoAprovado: flags.has('--pico-aprovado') };
  });
}

// No pico, chamada ao wrapper DeepSeek sem --pico-aprovado e com a janela ainda
// não aprovada é negada. Janela recusada nega sempre, até com --pico-aprovado.
// Janela aprovada ou fora do pico não mudam nada.
function decidirPicoBash(comando, janela, home) {
  if (!janela) return null;
  const recusada = janelaPicoRecusada(home, janela);
  if (!recusada && janelaPicoAprovada(home, janela)) return null;
  for (const inv of analisarInvocacoes(comando)) {
    if (inv.wrapper !== WRAPPER_DEEPSEEK) continue;
    if (recusada) return RECUSA_DEEPSEEK_MSG;
    if (inv.picoAprovado) continue;
    return PICO_DEEPSEEK_MSG;
  }
  return null;
}

function motivoExecutor(executor) {
  return `Executor padrão/pedido do chat: ${executor}. `
    + `Chame ${chamadaDoExecutor(executor)} pelo Bash; não troque de executor por conta própria.`;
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
      : chaveGemini(efetivo) ? new Set([WRAPPER_GEMINI])
        : new Set();
  // `phati-executor-hermes` é o canal entre os bots (spec 018, R19), não a escolha de executor do
  // chat: sem ele o Claude não chama o Hermes, que é o próprio requisito. Os executores externos
  // continuam presos ao padrão/pedido do chat.
  permitidos.add(WRAPPER_HERMES);

  for (const inv of invocacoes) {
    if (!permitidos.has(inv.wrapper)) {
      return efetivo === 'haiku' ? motivoHaiku(inv.wrapper) : motivoExecutor(efetivo);
    }
    // Gemini tem duas chaves: a chamada tem de usar a do executor efetivo, sem trocar.
    if (inv.wrapper === WRAPPER_GEMINI && chaveGemini(efetivo) && inv.posicionais[0] !== chaveGemini(efetivo)) {
      return motivoExecutor(efetivo);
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

function textoPergunta(input) {
  const partes = [];
  coletarTexto(input, partes);
  return partes.join(' ').toLowerCase();
}

// Pergunta que pede ao mantenedor para USAR o DeepSeek no pico: cita pico e
// DeepSeek, e alguma opção oferece continuar/usar (rótulo "Sim..." ou com
// "continuar"/"usar o DeepSeek"). Pergunta de outro assunto que só cita os termos não entra.
function perguntaPicoDeepSeek(q) {
  if (!q || typeof q.question !== 'string') return false;
  const texto = q.question.toLowerCase();
  if (!/\bpico\b/.test(texto) || !/deepseek/.test(texto)) return false;
  const opcoes = Array.isArray(q.options) ? q.options : [];
  return opcoes.some((o) => o && typeof o.label === 'string'
    && /^sim\b|continuar|usar o deepseek/.test(o.label.toLowerCase()));
}

// Janela recusada: a pergunta de pico do DeepSeek não é reaberta.
function decidirRecusaAskUser(input, janela, home) {
  if (!janela || !janelaPicoRecusada(home, janela)) return null;
  const perguntas = Array.isArray(input.questions) ? input.questions : [];
  return perguntas.some(perguntaPicoDeepSeek) ? RECUSA_DEEPSEEK_MSG : null;
}

function decidirAskUserQuestion(input, efetivo, janela, home) {
  if (efetivo !== 'deepseek') return null;
  const texto = textoPergunta(input);
  const pede = texto.split(/[.!?\n;]+/).some(sentencaPedeAutorizacaoDeepSeek);
  if (!pede) return null;
  // Exceção do pico: a pergunta que cita o pico é justamente a autorizada.
  if (janela && !janelaPicoAprovada(home, janela) && /\bpico\b/.test(texto)) return null;
  return 'DeepSeek é o executor do chat; não pedir autorização por tarefa.';
}

// Espera do mantenedor: nega acionar executor (Agent executor/ajudante-haiku e wrapper
// externo pelo Bash). Subagente em andamento (agent_id) não é afetado.
function chamadaDeExecutor(entrada, input) {
  if (entrada.tool_name === 'Agent') return input.subagent_type === 'executor' || input.subagent_type === 'ajudante-haiku';
  if (entrada.tool_name === 'Bash') return analisarInvocacoes(input.command).length > 0;
  return false;
}

function bloqueadaPelaEspera(entrada, input) {
  if (entrada.agent_id) return false;
  return chamadaDeExecutor(entrada, input);
}

// Estado existente e ilegível: não se sabe o padrão, então nega acionar executor até o
// mantenedor gravar de novo (um prompt com "X como padrão"). Fail-closed.
const MSG_ESTADO_INVALIDO = 'o arquivo de estado desta sessão está ilegível, então não dá para saber o executor padrão; '
  + 'não acione executor. Peça ao mantenedor que defina o padrão de novo (ex.: "Haiku como padrão").';

function decidirPreToolUse(entrada, estado, home, agora) {
  if (!entrada || typeof entrada !== 'object') return null;
  const base = home || process.env.HOME || os.homedir();
  const efetivo = (estado && (estado.pedido_tarefa || estado.padrao)) || null;
  const input = entrada.tool_input && typeof entrada.tool_input === 'object' ? entrada.tool_input : {};
  const janela = calcularJanelaPico(agora ?? process.env.PHATI_AGORA_UTC);

  if (estado && estado.espera === true && bloqueadaPelaEspera(entrada, input)) return ESPERA_MSG;

  if (estado && estado.invalido === true && chamadaDeExecutor(entrada, input)) return MSG_ESTADO_INVALIDO;

  // A trava do pico vale mesmo sem executor padrão definido.
  if (entrada.tool_name === 'Bash') {
    const pico = decidirPicoBash(input.command, janela, base);
    if (pico) return pico;
  }

  if (entrada.tool_name === 'AskUserQuestion') {
    const recusa = decidirRecusaAskUser(input, janela, base);
    if (recusa) return recusa;
  }

  if (!efetivo) return null;

  if (entrada.tool_name === 'Agent') {
    const sub = input.subagent_type;
    if ((sub === 'executor' || sub === 'ajudante-haiku') && efetivo !== 'haiku') {
      // Mantenedor recusou o DeepSeek nesta janela de pico: o Haiku é o caminho.
      if (efetivo === 'deepseek' && janelaPicoRecusada(base, janela)) return null;
      return motivoExecutor(efetivo);
    }
    return null;
  }

  if (entrada.tool_name === 'Bash') {
    return decidirBash(input.command, efetivo);
  }

  if (entrada.tool_name === 'AskUserQuestion') {
    return decidirAskUserQuestion(input, efetivo, janela, base);
  }

  return null;
}

function processarPreToolUse(entrada, home) {
  if (!entrada || typeof entrada !== 'object') return null;
  // Sessão inválida não lê estado, mas a trava do pico não depende dela.
  const estado = sessaoValida(entrada.session_id)
    ? lerEstado(caminhoEstado(home, entrada.session_id))
    : { padrao: null, pedido_tarefa: null };
  const motivo = decidirPreToolUse(entrada, estado, home);
  if (!motivo) return null;
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: motivo,
    },
  };
}

// Resposta à pergunta de pico vira decisão da janela. Só conta pergunta que cita
// pico e DeepSeek, e resposta clara (sim ou não); ambígua não grava nada.
function classificarRespostaPico(resposta) {
  if (typeof resposta !== 'string') return null;
  const texto = semAcento(resposta).trim();
  if (/^nao\b|\besperar\b|\bnao usar\b/.test(texto)) return false;
  if (/^sim\b|\bcontinuar\b/.test(texto)) return true;
  return null;
}

// Formato esperado: tool_response.answers = { "<texto da pergunta>": "<opção escolhida>" }.
// Não conferido contra a doc do Claude Code; validar num disparo real de pico.
function gravarRespostaPico(home, perguntas, respostas) {
  const janela = calcularJanelaPico(process.env.PHATI_AGORA_UTC);
  if (!janela) return;
  for (const q of perguntas) {
    const aprovado = classificarRespostaPico(respostas[q.question]);
    if (aprovado === null) continue;
    gravarDecisaoPico(home, janela, aprovado);
    return;
  }
}

// Resposta "Esperar..." liga a espera; outra resposta desliga. Grava só se mudou.
function gravarEspera(entrada, home, respostas) {
  if (!sessaoValida(entrada.session_id)) return;
  const espera = respostaEsperaAtiva(respostas);
  atualizarComTrava(caminhoEstado(home, entrada.session_id), (atual) => (
    atual.espera === espera ? null : atualizarEstado(atual, { espera })
  ));
}

// Pergunta de escolha do executor no início do chat (hook sessao-escolha-executor.js).
// Texto e rótulos ficam só aqui: o hook de sessão lê estas constantes, sem copiar.
const PERGUNTA_EXECUTOR_CHAT = 'Qual executor usar neste chat?';
const OPCOES_EXECUTOR_CHAT = {
  'Haiku (Recomendado)': 'haiku',
  DeepSeek: 'deepseek',
  'Gemini PH': 'gemini-ph',
  'Gemini Tati': 'gemini-tati',
};

// Resposta à pergunta de escolha grava o padrão do chat, igual ao "use X como padrão" do prompt.
// Resposta fora dos rótulos, ou pergunta diferente, não grava nada.
function gravarPadraoEscolhido(entrada, home, perguntas, respostas) {
  if (!sessaoValida(entrada.session_id)) return;
  if (!perguntas.some((q) => q && q.question === PERGUNTA_EXECUTOR_CHAT)) return;
  const escolha = respostas[PERGUNTA_EXECUTOR_CHAT];
  if (typeof escolha !== 'string' || !Object.prototype.hasOwnProperty.call(OPCOES_EXECUTOR_CHAT, escolha)) return;
  const padrao = OPCOES_EXECUTOR_CHAT[escolha];
  atualizarComTrava(caminhoEstado(home, entrada.session_id), (atual) => atualizarEstado(atual, { padrao }));
}

function processarPostToolUse(entrada, home) {
  if (!entrada || typeof entrada !== 'object' || entrada.tool_name !== 'AskUserQuestion') return;
  const input = entrada.tool_input && typeof entrada.tool_input === 'object' ? entrada.tool_input : {};
  const resposta = entrada.tool_response && typeof entrada.tool_response === 'object' ? entrada.tool_response : {};
  const respostas = resposta.answers && typeof resposta.answers === 'object' ? resposta.answers : {};
  const perguntas = Array.isArray(input.questions) ? input.questions : [];
  const picoPerguntas = perguntas.filter(perguntaPicoDeepSeek);
  // Pergunta de pico decide a janela, não a espera.
  if (picoPerguntas.length > 0) {
    gravarRespostaPico(home, picoPerguntas, respostas);
    return;
  }
  const escolhaDeExecutor = perguntas.some((q) => q && q.question === PERGUNTA_EXECUTOR_CHAT);
  gravarPadraoEscolhido(entrada, home, perguntas, respostas);
  // Resposta à escolha do executor não mexe na espera: a espera ativa segue até o próximo prompt.
  if (!escolhaDeExecutor) gravarEspera(entrada, home, respostas);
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
  } else if (evento === 'PostToolUse') {
    processarPostToolUse(entrada, home);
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
  atualizarEstado,
  atualizarComTrava,
  calcularJanelaPico,
  dirEstadoPico,
  janelaPicoAprovada,
  janelaPicoRecusada,
  processarPostToolUse,
  gravarPadraoEscolhido,
  PERGUNTA_EXECUTOR_CHAT,
  OPCOES_EXECUTOR_CHAT,
  classificarRespostaPico,
  esperaNoPrompt,
  respostaEsperaAtiva,
  ESPERA_MSG,
  chamadaDoExecutor,
  chaveGemini,
  WRAPPER_GEMINI,
  WRAPPER_HERMES,
  PICO_DEEPSEEK_MSG,
  RECUSA_DEEPSEEK_MSG,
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
