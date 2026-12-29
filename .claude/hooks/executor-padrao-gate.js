#!/usr/bin/env node
// executor-padrao-gate — impõe o executor padrão (ou pedido da tarefa) do chat.
//
// Por que existe: o orquestrador não pode depender da memória para escolher o
// executor. Este hook grava o padrão do chat em disco (UserPromptSubmit) e nega
// (PreToolUse) a chamada que contraria esse padrão.
//
// Estado: ${HOME}/.claude/state/executor-padrao/<session_id>.json
//   { "padrao": ..., "pedido_tarefa": ...|null, "fallbacks": ["codex"|"deepseek"] }
// Executor efetivo = pedido_tarefa || padrao. Sem nenhum, o hook permite tudo, menos o
// wrapper direto de fallback (Codex; DeepSeek sem ser o executor efetivo), que exige
// autorização nominal. Com o DeepSeek como executor efetivo, `phati-executor-deepseek`
// (OpenCode) passa direto, sem fallback (decisão do mantenedor, 2026-12-15).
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
const { indiceDoComando } = require(path.join(__dirname, 'nome-do-segmento.js'));
const { segmentos } = require(path.join(__dirname, 'shell-analise.js'));

const VALIDOS = new Set(['luna', 'deepseek', 'haiku', 'gemini-ph', 'gemini-tati']);
const FALLBACKS = new Set(['codex', 'deepseek']);
const ALIAS = {
  luna: 'luna', codex: 'luna', gpt: 'luna', deepseek: 'deepseek', haiku: 'haiku',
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

// "X como padrão" e formas curtas usadas pelo mantenedor:
// "X como subagente" e "X como executor" também definem o padrão do chat.
const PADRAO_COMO = new RegExp(
  `(?:^|[.!?;\\n])\\s*(?:(?:por\\s+favor|agora)\\s+)*(?:(?:(?:use|usa|defina|ative)\\s+(?:o\\s+|a\\s+)?))?${EXEC}\\s+como\\s+(?:o\\s+)?(?:(?:modelo|executor|agente|subagente)\\s+)?(?:padr[ãa]o|executor|agente|subagente)\\b`,
  'i',
);
// "a partir do próximo use X", "a partir de agora use X".
const PADRAO_PARTIR = new RegExp(`\\ba\\s+partir\\s+(?:de|do|da|deste|desta|dos|das)\\b[^.\\n]{0,40}?\\b${EXEC}\\b`, 'i');
// "use X"/"usa X" em forma imperativa = pedido só desta tarefa. "usar", "usei" e
// "utilize" não contam (citação, não ordem).
const PEDIDO = new RegExp(`\\b(?:use|usa)\\s+(?:o\\s+|a\\s+)?${EXEC}\\b`, 'i');
// "deepseek pelo opencode", "via opencode", "deepseek" e "opencode" na mesma mensagem:
// o OpenCode é a rota do DeepSeek (wrapper phati-executor-deepseek), então a frase
// pede o DeepSeek mesmo sem o verbo "use" no início.
const PEDIDO_OPENCODE = /\b(?:deepseek[\s\S]{0,120}?\bopencode|opencode[\s\S]{0,120}?\bdeepseek|(?:pelo|pela|via|no)\s+opencode)\b/i;
// "lembre de usar o deepseek": pedido explícito com verbo "usar", que sozinho não é ordem.
const LEMBRE_USAR = new RegExp(`\\blembr(?:e|a)(?:-se)?\\s+de\\s+usar\\s+(?:o\\s+|a\\s+)?${EXEC}\\b`, 'i');
// Negação na mesma frase, antes do executor (texto sem acento). Vale para padrão e pedido.
const NEGACAO = /\b(?:nao|nunca|jamais|sem|nem)\b/;
// O que pode vir antes do "use" para ainda ser ordem: nada, ou "por favor"/"agora"/"então"/"ok".
// Qualquer outra palavra (ex.: "eu não falei para", "ele") tira a ordem.
const PREFIXO_IMPERATIVO = /^(?:(?:agora|entao|por favor|pfv|pf|ok)[\s,]*)*$/;
const DESFAZER = /\b(?:desfa[çc]a|desfaz|desfazer|remova|remover|tire|tirar|apague|apagar)\b[^.\n]{0,40}?\bpadr[ãa]o\b/i;
const SEM_PADRAO = /\bsem\s+padr[ãa]o\b/i;
// Fallback (Codex/DeepSeek) só entra por ordem do mantenedor no início do prompt:
// "autorizo fallback codex". Pergunta ("como autorizar fallback do codex?"), citação da
// negativa do próprio hook e "autorizo fallback? não. codex" não autorizam: a frase tem de
// ser imperativa no começo, sem "?" e sem negação depois.
const AUTORIZACAO_FALLBACK = /^\s*autorizo\s+(?:o\s+)?fallback\s+(?:do\s+|da\s+|de\s+)?(codex|luna|deepseek)\b/i;
const AUTORIZACAO_FALLBACK_DEPOIS_PROIBIDO = /\?|\b(?:nao|nunca|jamais|nem)\b|\bsem\b/i;
// Pergunta de commit/merge/push/PR não é sobre o executor, mesmo citando o fallback.
const AUTORIZACAO_FALLBACK_FORA = /\b(?:commit|merge|push|pull\s*request|\bpr\b)\b/i;
// Revogação posterior: "não", "sem fallback" ou "sem padrão" desfaz a autorização.
const REVOGA_FALLBACK = /^\s*nao\b|\bsem\s+fallback\b|\bsem\s+padr[ãa]o\b/i;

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

// Como o usuário chama o executor no Bash (texto da mensagem e da negativa). O DeepSeek
// tem wrapper próprio (OpenCode); Luna segue pelo Hermes.
function chamadaDoExecutor(executor) {
  if (executor === 'deepseek') return WRAPPER_DEEPSEEK;
  if (executor === 'luna') return `${WRAPPER_DEEPSEEK} --${executor}`;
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

function caminhoVinculos(home) {
  return path.join(home, '.claude', 'state', 'executor-padrao', 'vinculos.json');
}

function chaveVinculo(entrada) {
  if (typeof entrada?.transcript_path !== 'string' || !entrada.transcript_path
    || typeof entrada.cwd !== 'string' || !entrada.cwd) return null;
  return `${entrada.cwd}\n${entrada.transcript_path}`;
}

function lerVinculos(home) {
  try {
    const dados = JSON.parse(fs.readFileSync(caminhoVinculos(home), 'utf8'));
    return dados && typeof dados === 'object' && !Array.isArray(dados) ? dados : {};
  } catch {
    return {};
  }
}

function gravarVinculo(entrada, home) {
  const chave = chaveVinculo(entrada);
  if (!chave || !sessaoValida(entrada.session_id)) return;
  const estado = lerEstado(caminhoEstado(home, entrada.session_id));
  if (estado.invalido) return;
  atualizarVinculosComTrava(caminhoVinculos(home), (dados) => {
    const atualizados = { ...dados };
    delete atualizados[chave];
    atualizados[chave] = { ...estado, session_id: entrada.session_id };
    return Object.fromEntries(Object.entries(atualizados).slice(-200));
  }, home);
}

function herdarVinculo(entrada, home) {
  if (!['resume', 'compact'].includes(entrada?.source) || !sessaoValida(entrada.session_id)) return;
  const chave = chaveVinculo(entrada);
  if (!chave) return;
  const vinculo = lerVinculos(home)[chave];
  if (!vinculo || vinculo.session_id === entrada.session_id) return;
  const atual = lerEstado(caminhoEstado(home, entrada.session_id));
  if (atual.padrao || atual.pedido_tarefa || atual.espera || atual.invalido) return;
  salvarEstado(caminhoEstado(home, entrada.session_id), vinculo);
}

// Arquivo ausente é sessão sem padrão. Arquivo que existe e não lê como objeto JSON é
// `invalido: true`: o PreToolUse nega chamada a executor (fail-closed), em vez de liberar tudo.
function lerEstado(caminho) {
  let bruto;
  try {
    bruto = fs.readFileSync(caminho, 'utf8');
  } catch (erro) {
    if (erro.code === 'ENOENT') return { padrao: null, pedido_tarefa: null, espera: false, fallbacks: [] };
    return { padrao: null, pedido_tarefa: null, espera: false, fallbacks: [], invalido: true };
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
  const fallbacks = Array.isArray(dados.fallbacks)
    ? dados.fallbacks.filter((x) => FALLBACKS.has(x))
    : [];
  // Estado antigo gravava `codex`; o Codex CLI virou o fallback de Luna, então lê como luna.
  const executor = (valor) => (valor === 'codex' ? 'luna' : valor);
  return {
    padrao: VALIDOS.has(executor(dados.padrao)) ? executor(dados.padrao) : null,
    pedido_tarefa: VALIDOS.has(executor(dados.pedido_tarefa)) ? executor(dados.pedido_tarefa) : null,
    // Estado antigo, sem o campo, lê como false.
    espera: dados.espera === true,
    ...(dados.falha_luna === true ? { falha_luna: true } : {}),
    ...(fallbacks.length > 0 ? { fallbacks } : {}),
  };
}

// Escrita atômica: grava num arquivo temporário da mesma pasta e troca pelo definitivo
// (rename). Falha é avisada em stderr e devolve false; não derruba o hook.
function salvarEstado(caminho, estado) {
  const temporario = `${caminho}.${randomUUID()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(caminho), { recursive: true });
    const dados = {
      padrao: estado.padrao ?? null,
      pedido_tarefa: estado.pedido_tarefa ?? null,
      espera: estado.espera === true,
    };
    if (estado.falha_luna === true) dados.falha_luna = true;
    const fallbacks = Array.isArray(estado.fallbacks)
      ? estado.fallbacks.filter((x) => FALLBACKS.has(x))
      : [];
    if (fallbacks.length > 0) dados.fallbacks = fallbacks;
    fs.writeFileSync(temporario, JSON.stringify(dados));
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

function atualizarVinculosComTrava(caminho, mudar, home) {
  const trava = adquirirTrava(caminho, {
    tentativas: TRAVA_TENTATIVAS,
    esperaMs: TRAVA_ESPERA_MS,
  });
  if (!trava) return false;
  try {
    const novo = mudar(lerVinculos(home));
    if (novo === null) return true;
    return salvarVinculos(caminho, novo);
  } finally {
    fs.rmSync(trava, { force: true });
  }
}

function salvarVinculos(caminho, dados) {
  const temporario = `${caminho}.${randomUUID()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(caminho), { recursive: true });
    fs.writeFileSync(temporario, JSON.stringify(dados));
    fs.renameSync(temporario, caminho);
    return true;
  } catch {
    try { fs.rmSync(temporario, { force: true }); } catch { /* sem temporário para limpar */ }
    return false;
  }
}

function atualizarEstado(estado, delta) {
  const novo = {
    padrao: estado.padrao ?? null,
    pedido_tarefa: estado.pedido_tarefa ?? null,
    espera: estado.espera === true,
  };
  if (Array.isArray(estado.fallbacks)) novo.fallbacks = estado.fallbacks.filter((x) => FALLBACKS.has(x));
  if (Object.prototype.hasOwnProperty.call(delta, 'padrao')) novo.padrao = delta.padrao;
  if (Object.prototype.hasOwnProperty.call(delta, 'pedido_tarefa')) novo.pedido_tarefa = delta.pedido_tarefa;
  if (Object.prototype.hasOwnProperty.call(delta, 'espera')) novo.espera = delta.espera === true;
  if (estado.falha_luna === true) novo.falha_luna = true;
  if (Object.prototype.hasOwnProperty.call(delta, 'falha_luna')) {
    if (delta.falha_luna === true) novo.falha_luna = true;
    else delete novo.falha_luna;
  }
  if (Object.prototype.hasOwnProperty.call(delta, 'fallbacks')) {
    novo.fallbacks = [...new Set(delta.fallbacks.filter((x) => FALLBACKS.has(x)))];
  }
  return novo;
}

function fallbackAutorizado(texto) {
  if (typeof texto !== 'string') return null;
  const frase = semAcento(texto);
  const match = frase.match(AUTORIZACAO_FALLBACK);
  if (!match) return null;
  const resto = frase.slice(match[0].length);
  if (AUTORIZACAO_FALLBACK_DEPOIS_PROIBIDO.test(resto) || AUTORIZACAO_FALLBACK_FORA.test(resto)) return null;
  return match[1] === 'luna' ? 'codex' : match[1];
}

// "não", "sem fallback" ou "sem padrão" num prompt posterior revoga a autorização.
function revogaFallback(texto) {
  return typeof texto === 'string' && REVOGA_FALLBACK.test(semAcento(texto));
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

// Trecho antes do match dentro da cláusula (`,` também corta), para negar só o que vale
// para aquele pedido: "não haiku, use deepseek pelo opencode" ainda pede DeepSeek.
function trechoAntesClausula(prompt, indice) {
  const antes = prompt.slice(0, indice);
  const corte = Math.max(...['.', '!', '?', ';', '\n', ','].map((c) => antes.lastIndexOf(c)));
  return semAcento(antes.slice(corte + 1)).trim();
}

const INICIO_PERGUNTA = /^(?:como|qual|quais|quando|onde|por\s+que|sera\s+que|posso|podemos|devo|deve|da\s+para|tem\s+como)\b/;

// Pergunta sobre o OpenCode não é ordem ("Como usar deepseek pelo opencode?").
function ehPergunta(prompt, m) {
  const antes = prompt.slice(0, m.index);
  const inicio = Math.max(...['.', '!', '?', ';', '\n'].map((c) => antes.lastIndexOf(c))) + 1;
  const depois = prompt.slice(m.index + m[0].length);
  const fimRel = depois.search(/[.!?;\n]/);
  const fim = fimRel === -1 ? prompt.length : m.index + m[0].length + fimRel;
  const frase = prompt.slice(inicio, fim);
  return (fimRel !== -1 && depois[fimRel] === '?')
    || INICIO_PERGUNTA.test(semAcento(frase).trim());
}

// Traduz o prompt em mudanças de estado. Cada chave presente no delta é uma
// escrita; a ausência de chave significa "não mexe".
function interpretarPrompt(prompt) {
  if (typeof prompt !== 'string') return { mudou: false };

  const fallback = fallbackAutorizado(prompt);
  const revoga = fallback ? false : revogaFallback(prompt);
  // A autorização não descarta o padrão/pedido dito no mesmo prompt; a revogação
  // acompanha a mudança de padrão em vez de sumir no retorno antecipado.
  const comFallback = (delta) => {
    if (fallback) return { ...delta, mudou: true, fallback };
    if (revoga) return { ...delta, mudou: true, fallbacks: [] };
    return delta;
  };

  if (DESFAZER.test(prompt) || SEM_PADRAO.test(prompt)) {
    return comFallback({ mudou: true, padrao: null });
  }

  const semNegacao = (m, texto) => !NEGACAO.test(trechoAntes(texto, m.index));
  for (const re of [PADRAO_COMO, PADRAO_PARTIR]) {
    const m = primeiroValido(prompt, re, semNegacao);
    if (m) {
      const executor = normalizarExecutor(m[1]);
      // Definir padrão descarta o pedido avulso para o padrão valer já.
      if (executor) return comFallback({ mudou: true, padrao: executor, pedido_tarefa: null });
    }
  }

  const pedido = primeiroValido(prompt, PEDIDO, (m, texto) => PREFIXO_IMPERATIVO.test(trechoAntes(texto, m.index)));
  if (pedido) {
    const executor = normalizarExecutor(pedido[1]);
    if (executor) return comFallback({ mudou: true, pedido_tarefa: executor });
  }

  const lembre = primeiroValido(prompt, LEMBRE_USAR, (m, texto) => !NEGACAO.test(trechoAntesClausula(texto, m.index)));
  if (lembre) {
    const executor = normalizarExecutor(lembre[1]);
    if (executor) return comFallback({ mudou: true, pedido_tarefa: executor });
  }

  const viaOpencode = primeiroValido(prompt, PEDIDO_OPENCODE, (m, texto) => (
    !ehPergunta(texto, m) && !NEGACAO.test(trechoAntesClausula(texto, m.index))
  ));
  if (viaOpencode) return comFallback({ mudou: true, pedido_tarefa: 'deepseek' });

  if (!MENCIONA_SOLTA.test(prompt)) {
    return comFallback({ mudou: true, pedido_tarefa: null });
  }

  return comFallback({ mudou: false });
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
    if (!delta.mudou && atual.espera === espera && !atual.falha_luna) return null;
    // Falha recuperável do Luna vale até o próximo prompt do mantenedor.
    const deltaEstado = { ...delta, espera, falha_luna: false };
    if (delta.fallback) deltaEstado.fallbacks = [...(atual.fallbacks || []), delta.fallback];
    return atualizarEstado(atual, deltaEstado);
  });
  gravarVinculo(entrada, home);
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

const SHELL_C = /^-[a-zA-Z]*c[a-zA-Z]*$/;

// Comando que o segmento executa: usa o mapa único de envoltórios (nome-do-segmento.js),
// que pula `rtk [bypass]`, `env`, `sudo`, `nice`, `timeout`, `nohup`, `command`, `exec` e
// atribuições `VAR=v`; sem isso, `timeout 9 phati-executor-deepseek ...` passaria sem
// autorização. Devolve [] se não sobrar comando.
function comandoExecutado(tokens) {
  const indice = indiceDoComando(tokens);
  return indice < 0 ? [] : tokens.slice(indice);
}

// Só conta wrapper que é o comando executado de um segmento. Citado como
// argumento (ls, cat, grep...) ou dentro de texto entre aspas não conta.
// `bash|sh -c '<texto>'` é analisado como um comando novo.
// O corte em segmentos vem de shell-analise.js, o mesmo do delegar-executor-gate: o
// tokenizador daqui não separa `;`, `&&` e quebra de linha colados à palavra, e
// `cd /a; phati-executor-codex ...` passava como se o comando fosse o `cd`.
function coletarWrappers(comando, acc) {
  // Barra + quebra de linha é continuação no shell; sem removê-la antes do corte em
  // segmentos, o wrapper fica escondido atrás de `cd` ou `timeout`.
  const semContinuacao = comando.replace(/\\\r?\n/g, '');
  for (const segmento of segmentos(semContinuacao)) {
    const cmd = comandoExecutado(tokenizar(segmento));
    if (cmd.length === 0) continue;
    const base = path.basename(cmd[0]);
    if ((base === 'bash' || base === 'sh') && cmd.length >= 3 && SHELL_C.test(cmd[1])) {
      coletarWrappers(cmd[2], acc);
    } else if (base === WRAPPER_DEEPSEEK || base === WRAPPER_CODEX || base === WRAPPER_GEMINI || base === WRAPPER_HERMES) {
      acc.push({ wrapper: base, args: cmd.slice(1) });
    }
  }
  return acc;
}

// Uma invocação por wrapper encontrado. O diretório é o primeiro posicional; um
// posicional puramente numérico logo depois dele é a forma antiga com timeout.
function analisarInvocacoes(comando) {
  if (typeof comando !== 'string' || comando === '') return [];
  return coletarWrappers(comando, []).map(({ wrapper, args }) => {
    const { posicionais, flags } = separarArgs(args);
    const temTimeout = posicionais.length >= 2 && /^[0-9]+$/.test(posicionais[1]);
    return { wrapper, posicionais, flags, temTimeout, picoAprovado: flags.has('--pico-aprovado') };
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
    const deepseek = (inv.wrapper === WRAPPER_DEEPSEEK && !inv.flags.has('--luna'))
      || (inv.wrapper === WRAPPER_HERMES && inv.flags.has('--deepseek'));
    if (!deepseek) continue;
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

// Wrapper direto do DeepSeek (OpenCode) passa quando o DeepSeek é o executor efetivo do
// chat (pedido ou padrão), sem autorização de fallback; fora disso exige a autorização
// nominal. Ponto único: o delegar-executor-gate usa esta mesma regra.
// `falhaLuna`: o Luna falhou de forma recuperável neste turno (PostToolUse); o DeepSeek entra no lugar.
function wrapperDeepseekLiberado(efetivo, fallbacks, falhaLuna = false) {
  return efetivo === 'deepseek'
    || (efetivo === 'luna' && falhaLuna === true)
    || (Array.isArray(fallbacks) && fallbacks.includes('deepseek'));
}

function decidirBash(comando, efetivo, estado = {}) {
  const invocacoes = analisarInvocacoes(comando);
  if (invocacoes.length === 0) return null;

  // Wrapper direto de fallback exige autorização nominal, com ou sem padrão gravado:
  // sem padrão o retorno antecipado não pode liberar a chamada. O DeepSeek é a exceção
  // quando ele é o executor efetivo (wrapperDeepseekLiberado).
  const fallbacks = Array.isArray(estado.fallbacks) ? estado.fallbacks : [];
  for (const inv of invocacoes) {
    if ((inv.wrapper === WRAPPER_CODEX && !fallbacks.includes('codex'))
      || (inv.wrapper === WRAPPER_DEEPSEEK && !inv.flags.has('--luna') && !wrapperDeepseekLiberado(efetivo, fallbacks, estado.falha_luna === true))) {
      return `wrapper direto ${inv.wrapper} negado; autorização nominal de fallback do mantenedor necessária, sem fallback automático`;
    }
  }

  if (!efetivo) return null;

  for (const inv of invocacoes) {
    if (inv.temTimeout) {
      return `uso: ${inv.wrapper} [--aprovado <cmd>]... <diretorio> <tarefa> (sem timeout)`;
    }
  }

  for (const inv of invocacoes) {
    // Canal entre os bots (spec 018, R19): Hermes sem --luna/--deepseek é opaco e passa
    // em qualquer padrão; com perfil, tem de ser o perfil do executor efetivo.
    if (inv.wrapper === WRAPPER_HERMES) {
      const perfil = perfilHermes(inv);
      if (!perfil || perfil === efetivo) continue;
      return efetivo === 'haiku' ? motivoHaiku(inv.wrapper) : motivoExecutor(efetivo);
    }
    // Luna pelo wrapper OpenCode (`--luna`): só passa com o Luna como executor efetivo.
    if (inv.wrapper === WRAPPER_DEEPSEEK && inv.flags.has('--luna')) {
      if (efetivo === 'luna') continue;
      return efetivo === 'haiku' ? motivoHaiku(inv.wrapper) : motivoExecutor(efetivo);
    }
    // Gemini tem duas chaves: a chamada tem de usar a do executor efetivo, sem trocar.
    if (inv.wrapper === WRAPPER_GEMINI) {
      const chave = chaveGemini(efetivo);
      if (chave && inv.posicionais[0] === chave) continue;
      return efetivo === 'haiku' ? motivoHaiku(inv.wrapper) : motivoExecutor(efetivo);
    }
  }
  return null;
}

// Perfil que o wrapper do Hermes seleciona; null é o canal puro, sem executor escolhido.
function perfilHermes(inv) {
  if (inv.flags.has('--luna')) return 'luna';
  if (inv.flags.has('--deepseek')) return 'deepseek';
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

// Pergunta de autorização de fallback: texto e rótulos exatos, como PERGUNTA_EXECUTOR_CHAT.
// Só a pergunta daqui, respondida com o rótulo afirmativo daqui, autoriza. Outra pergunta
// ("Sigo sem o fallback?") e recusa ("Pode esperar, sem fallback", "Sim, mas não agora",
// "Não, sem fallback") não autorizam e podem revogar.
const PERGUNTA_FALLBACK_CHAT = {
  codex: 'Autorizo o fallback do Codex neste chat?',
  deepseek: 'Autorizo o fallback do DeepSeek neste chat?',
};
const OPCOES_FALLBACK_CHAT = {
  'Autorizo o fallback': true,
  'Não, sem fallback': false,
};

function perguntaFallback(q) {
  if (!q || typeof q.question !== 'string') return null;
  for (const [executor, pergunta] of Object.entries(PERGUNTA_FALLBACK_CHAT)) {
    if (q.question === pergunta) return executor;
  }
  return null;
}

// null = resposta fora dos rótulos da pergunta, não muda o estado.
function respostaFallback(resposta) {
  if (typeof resposta !== 'string' || !Object.prototype.hasOwnProperty.call(OPCOES_FALLBACK_CHAT, resposta)) {
    return null;
  }
  return OPCOES_FALLBACK_CHAT[resposta];
}

function respostaFallbackAfirmativa(resposta) {
  return respostaFallback(resposta) === true;
}

function gravarFallbackAskUser(entrada, home, perguntas, respostas) {
  if (!sessaoValida(entrada.session_id)) return;
  // Cada pergunta de fallback tem o próprio executor: a mesma AskUserQuestion pode trazer
  // as duas (Codex e DeepSeek), e as duas respostas valem, não só a primeira.
  for (const q of perguntas) {
    const executor = perguntaFallback(q);
    if (!executor) continue;
    const escolha = respostaFallback(respostas[q.question]);
    if (escolha === null) continue;
    atualizarComTrava(caminhoEstado(home, entrada.session_id), (atual) => {
      const atuais = atual.fallbacks || [];
      const fallbacks = escolha
        ? [...atuais, executor]
        : atuais.filter((x) => x !== executor);
      return atualizarEstado(atual, { fallbacks });
    });
  }
}

// Resposta a AskUserQuestion que autoriza o OpenCode (DeepSeek) no chat: contém "opencode"
// e não nega antes dele. Vale para o resto do chat como padrão deepseek.
function respostaAutorizaOpencode(resposta) {
  if (typeof resposta !== 'string') return false;
  const texto = semAcento(resposta).trim();
  if (!/\bopencode\b/.test(texto)) return false;
  return !/\b(?:nao|nunca|jamais|sem)\b[^.!?\n]*\bopencode\b/.test(texto);
}

function gravarOpenCodeAskUser(entrada, home, respostas) {
  if (!sessaoValida(entrada.session_id)) return;
  if (!Object.values(respostas).some(respostaAutorizaOpencode)) return;
  atualizarComTrava(caminhoEstado(home, entrada.session_id), (atual) => (
    atualizarEstado(atual, { padrao: 'deepseek', pedido_tarefa: null })
  ));
}

// Janela recusada: a pergunta de pico do DeepSeek não é reaberta.
function decidirRecusaAskUser(input, janela, home) {
  if (!janela || !janelaPicoRecusada(home, janela)) return null;
  const perguntas = Array.isArray(input.questions) ? input.questions : [];
  return perguntas.some(perguntaPicoDeepSeek) ? RECUSA_DEEPSEEK_MSG : null;
}

function decidirAskUserQuestion(input, efetivo, janela, home) {
  if (efetivo !== 'deepseek') return null;
  const perguntas = Array.isArray(input.questions) ? input.questions : [];
  // Cada isenção vale só para a própria pergunta. A pergunta de fallback é a via legítima da
  // autorização nominal (a resposta é lida no PostToolUse), mas não pode isentar outra
  // pergunta da mesma chamada que peça autorização por tarefa; o mesmo vale para a de pico.
  const picoAberto = Boolean(janela) && !janelaPicoAprovada(home, janela);
  const pede = perguntas.some((q) => {
    if (!q || typeof q.question !== 'string') return false;
    if (perguntaFallback(q) !== null) return false;
    const texto = textoPergunta(q);
    // Exceção do pico: a pergunta que cita o pico é justamente a autorizada.
    if (picoAberto && /\bpico\b/.test(texto)) return false;
    return texto.split(/[.!?\n;]+/).some(sentencaPedeAutorizacaoDeepSeek);
  });
  if (!pede) return null;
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

// Contrato antes da fatia (decisão do mantenedor, 2026-12-27): pedido a executor de código
// (subagent_type executor) traz as quatro linhas com conteúdo, ou `Sem código: <motivo>`.
// Fontes: arXiv 2612.04613 (menor mudança), 2609.35357 (listar interfaces), 2606.08135
// (planejar com testes), 2603.24755 (planejar custou 12% a mais). Regex com [ \t], não \s,
// para não casar a linha seguinte.
const SUBAGENTES_DE_CODIGO = new Set(['executor']);
const LINHA = (rotulo) => new RegExp(`^[ \\t]*(?:[-*][ \\t]*)?${rotulo}[ \\t]*(\\S.*)$`, 'im');
const SEM_CODIGO = /^[ \t]*(?:[-*][ \t]*)?Sem c[oó]digo:[ \t]*(.*)$/im;
const CAMPOS_DE_CODIGO = [
  { rotulo: 'Regras:', re: LINHA('Regras:'), oQue: '`Regras:` com as regras do pedido, uma por linha' },
  { rotulo: 'Reaproveitar:', re: LINHA('Reaproveitar:'), oQue: '`Reaproveitar:` com `caminho:linha` de função ou arquivo já existente, ou `nada, medido por <comando>`' },
  { rotulo: 'Assinaturas novas:', re: LINHA('Assinaturas novas:'), oQue: '`Assinaturas novas:` com a assinatura de cada função nova, ou `nenhuma`' },
  { rotulo: 'Testes:', re: LINHA('Testes:'), oQue: '`Testes:` com a lista de casos, um por regra, caminho feliz e infeliz' },
];
const CAMINHO_LINHA = /[\w./-]+:\d+/;
const NADA_MEDIDO = /^nada,\s*medido por\s+\S/i;

// Devolve o que falta no contrato do pedido; lista vazia = pedido aceito.
function faltaNoContrato(pedido) {
  const texto = typeof pedido === 'string' ? pedido : '';
  const sem = SEM_CODIGO.exec(texto);
  if (sem) return sem[1].trim() ? [] : ['`Sem código: <motivo>`, com o motivo na mesma linha'];
  const falta = [];
  for (const campo of CAMPOS_DE_CODIGO) {
    const m = campo.re.exec(texto);
    if (!m) {
      falta.push(campo.oQue);
    } else if (campo.rotulo === 'Reaproveitar:' && !CAMINHO_LINHA.test(m[1]) && !NADA_MEDIDO.test(m[1].trim())) {
      falta.push(campo.oQue);
    }
  }
  return falta;
}

function recusaPedidoDeCodigo(input) {
  if (!SUBAGENTES_DE_CODIGO.has(input.subagent_type)) return null;
  const falta = faltaNoContrato(typeof input.prompt === 'string' ? input.prompt : '');
  if (falta.length === 0) return null;
  return 'pedido de código sem o contrato. Faltam: ' + falta.join('; ')
    + '. Ponha as linhas antes do código, ou `Sem código: <motivo>` se o pedido não escreve código. '
    + 'Depois de duas correções falhas no mesmo ponto, executor novo com o pedido reescrito.';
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

  // Bash vem antes do retorno de "sem padrão": o wrapper direto de fallback continua
  // exigindo autorização nominal mesmo sem executor efetivo.
  if (entrada.tool_name === 'Bash') {
    return decidirBash(input.command, efetivo, estado);
  }

  if (entrada.tool_name === 'Agent') {
    const sub = input.subagent_type;
    // Mantenedor recusou o DeepSeek nesta janela de pico: o Haiku é o caminho.
    const liberadoPeloPico = efetivo === 'deepseek' && janelaPicoRecusada(base, janela);
    if (efetivo && efetivo !== 'haiku' && (sub === 'executor' || sub === 'ajudante-haiku') && !liberadoPeloPico) {
      return motivoExecutor(efetivo);
    }
    return recusaPedidoDeCodigo(input);
  }

  if (!efetivo) return null;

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
// "Gemini" sozinho não é conta: a resposta delega a segunda pergunta abaixo, e só a
// resposta da conta grava gemini-ph/gemini-tati (decisão do mantenedor, 2026-12-14).
const PERGUNTA_EXECUTOR_CHAT = 'Qual executor usar neste chat?';
const ESCOLHA_GEMINI = 'Gemini';
// Luna é o executor padrão (decisão do mantenedor, 2026-12-28); Haiku vira opção manual.
const OPCOES_EXECUTOR_CHAT = {
  'Luna (Recomendado)': 'luna',
  Haiku: 'haiku',
  DeepSeek: 'deepseek',
  [ESCOLHA_GEMINI]: null,
};
// Rótulo da resposta sem o sufixo de recomendação: "Luna (Recommended)" e "Luna (Recomendado)" são a mesma opção.
const SUFIXO_RECOMENDADO = /\s*\((recomendado|recommended)\)\s*$/i;
function rotuloBase(rotulo) {
  return String(rotulo).replace(SUFIXO_RECOMENDADO, '').trim();
}
const PERGUNTA_GEMINI_CHAT = 'Qual conta Gemini usar neste chat?';
const OPCOES_GEMINI_CHAT = {
  PH: 'gemini-ph',
  Tati: 'gemini-tati',
};

// Padrão que a resposta à(s) pergunta(s) de escolha grava. "Gemini" sozinho devolve null:
// a conta vem da segunda pergunta. Resposta fora dos rótulos, ou pergunta diferente, null.
function padraoDaEscolha(perguntas, respostas) {
  const inclui = (texto) => perguntas.some((q) => q && q.question === texto);
  const comConta = () => {
    const conta = respostas[PERGUNTA_GEMINI_CHAT];
    return inclui(PERGUNTA_GEMINI_CHAT)
      && Object.prototype.hasOwnProperty.call(OPCOES_GEMINI_CHAT, conta)
      ? OPCOES_GEMINI_CHAT[conta]
      : null;
  };
  if (inclui(PERGUNTA_EXECUTOR_CHAT)) {
    const escolha = respostas[PERGUNTA_EXECUTOR_CHAT];
    if (typeof escolha !== 'string') return null;
    const base = rotuloBase(escolha);
    if (base === ESCOLHA_GEMINI) return comConta();
    const chave = Object.keys(OPCOES_EXECUTOR_CHAT).find((k) => rotuloBase(k) === base);
    return chave === undefined ? null : OPCOES_EXECUTOR_CHAT[chave] || null;
  }
  // Segunda pergunta numa chamada própria: vale o rótulo exato da conta.
  return inclui(PERGUNTA_GEMINI_CHAT) ? comConta() : null;
}

// Resposta à pergunta de escolha grava o padrão do chat, igual ao "use X como padrão" do prompt.
// A escolha vale como "X como padrão": descarta o pedido avulso anterior, senão um
// "use deepseek" antigo continuaria mandando sobre o padrão escolhido agora.
function gravarPadraoEscolhido(entrada, home, perguntas, respostas) {
  if (!sessaoValida(entrada.session_id)) return;
  const padrao = padraoDaEscolha(perguntas, respostas);
  if (!padrao) return;
  atualizarComTrava(caminhoEstado(home, entrada.session_id), (atual) => atualizarEstado(atual, { padrao, pedido_tarefa: null }));
}

// Falha recuperável do Luna: wrapper Hermes ou OpenCode com --luna que saiu com
// `status: indisponivel` (ex.: luna_wrapper_ausente) ou com o marcador de falha recuperável.
// Lê o resultado real do Bash, não o texto do Agent, para liberar o Haiku.
function falhaRecuperavelLuna(entrada) {
  const comando = entrada.tool_input && entrada.tool_input.command;
  const resposta = entrada.tool_response && typeof entrada.tool_response === 'object' ? entrada.tool_response : {};
  const saida = typeof resposta.stdout === 'string' ? resposta.stdout : '';
  const lunaChamado = analisarInvocacoes(comando).some((inv) => (
    (inv.wrapper === WRAPPER_HERMES || inv.wrapper === WRAPPER_DEEPSEEK) && inv.flags.has('--luna')
  ));
  return lunaChamado && (/^status: indisponivel$/m.test(saida) || /falha recuper[aá]vel do luna/i.test(saida));
}

function processarPostToolUse(entrada, home) {
  if (entrada && entrada.tool_name === 'Bash') {
    if (sessaoValida(entrada.session_id) && falhaRecuperavelLuna(entrada)) {
      // Falha recuperável do Luna libera o DeepSeek pelo mesmo wrapper OpenCode, não o Haiku.
      // Liberação só até o próximo prompt (gravarEspera zera falha_luna), sem gravar fallback.
      atualizarComTrava(caminhoEstado(home, entrada.session_id), (atual) => atualizarEstado(atual, { falha_luna: true }));
    }
    return;
  }
  if (!entrada || typeof entrada !== 'object' || entrada.tool_name !== 'AskUserQuestion') return;
  const input = entrada.tool_input && typeof entrada.tool_input === 'object' ? entrada.tool_input : {};
  const resposta = entrada.tool_response && typeof entrada.tool_response === 'object' ? entrada.tool_response : {};
  const respostas = resposta.answers && typeof resposta.answers === 'object' ? resposta.answers : {};
  const perguntas = Array.isArray(input.questions) ? input.questions : [];
  gravarOpenCodeAskUser(entrada, home, respostas);
  const picoPerguntas = perguntas.filter(perguntaPicoDeepSeek);
  // Pergunta de pico decide a janela, não a espera.
  if (picoPerguntas.length > 0) {
    gravarRespostaPico(home, picoPerguntas, respostas);
    return;
  }
  const escolhaDeExecutor = perguntas.some((q) => q && (q.question === PERGUNTA_EXECUTOR_CHAT || q.question === PERGUNTA_GEMINI_CHAT));
  gravarFallbackAskUser(entrada, home, perguntas, respostas);
  gravarPadraoEscolhido(entrada, home, perguntas, respostas);
  // Resposta à escolha do executor não mexe na espera: a espera ativa segue até o próximo prompt.
  if (!escolhaDeExecutor) gravarEspera(entrada, home, respostas);
  gravarVinculo(entrada, home);
}

function processarSessionStart(entrada, home) {
  herdarVinculo(entrada, home);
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
  } else if (evento === 'SessionStart') {
    processarSessionStart(entrada, home);
  }
}

module.exports = {
  interpretarPrompt,
  decidirPreToolUse,
  decidirBash,
  faltaNoContrato,
  wrapperDeepseekLiberado,
  WRAPPER_DEEPSEEK,
  analisarInvocacoes,
  processarPrompt,
  processarPreToolUse,
  processarSessionStart,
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
  ESCOLHA_GEMINI,
  PERGUNTA_GEMINI_CHAT,
  OPCOES_GEMINI_CHAT,
  padraoDaEscolha,
  classificarRespostaPico,
  perguntaFallback,
  respostaFallbackAfirmativa,
  gravarFallbackAskUser,
  PERGUNTA_FALLBACK_CHAT,
  OPCOES_FALLBACK_CHAT,
  esperaNoPrompt,
  respostaEsperaAtiva,
  ESPERA_MSG,
  ehFalaDoMantenedor,
  semAcento,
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
