#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const RAIZ = path.resolve(__dirname, '..', '..');
const SETTINGS = path.join(RAIZ, '.claude', 'settings.json');
// Marca de processo do caminho do executor. O adaptador é chamado pelo plugin do
// OpenCode e pelo hook do Codex — nunca pela sessão principal do Claude Code, que
// executa os hooks direto. O `delegar-executor-gate` usa esta variável para saber
// que está no executor e não aplicar a regra de delegação. Fica no ambiente do
// processo filho do hook, não no `tool_input`: o comando do agente não a alcança.
const MARCA_EXECUTOR = 'PHATI_EXECUTOR_ADAPTADOR';
// Marca do Bot B (adaptador do Hermes sem marca de executor). Vai no ambiente do processo do
// hook, não no `tool_input`: só o adaptador a escreve e o comando do agente não a alcança.
const MARCA_BOT_B = 'PHATI_ADAPTADOR_BOT_B';

function negado(motivo) { return { decisao: 'deny', motivo: String(motivo || 'hook sem motivo') }; }

function validar(entrada) {
  if (!entrada || typeof entrada !== 'object' || Array.isArray(entrada)) return negado('payload inválido');
  if (typeof entrada.tool_name !== 'string' || !entrada.tool_name) return negado('payload inválido: tool_name');
  if (!entrada.tool_input || typeof entrada.tool_input !== 'object' || Array.isArray(entrada.tool_input)) return negado('payload inválido: tool_input');
  if (typeof entrada.cwd !== 'string' || !entrada.cwd) return negado('payload inválido: cwd');
  return null;
}

function comandosAprovados() {
  return new Set(String(process.env.PHATI_APROVADOS || '').split(/\r?\n/).filter(Boolean));
}

function matcherCasa(matcher, ferramenta) {
  if (matcher === undefined || matcher === null || matcher === '' || matcher === '*') return true;
  try { return new RegExp(String(matcher)).test(ferramenta); } catch { return false; }
}

function lerSaidaHook(stdout, stderr, codigo) {
  const linhas = String(stdout || '').trim().split(/\r?\n/).filter(Boolean);
  let resultado = null;
  for (const linha of linhas) {
    try { resultado = JSON.parse(linha); } catch { /* saída textual é ignorada */ }
  }
  const especifica = resultado?.hookSpecificOutput;
  if (especifica?.permissionDecision || typeof especifica?.additionalContext === 'string') return especifica;
  if (codigo === 2) return { permissionDecision: 'deny', permissionDecisionReason: String(stderr || 'hook retornou código 2').trim() };
  // Falha sem decisão nega (falha fechada): no Claude Code um erro comum deixaria passar.
  if (codigo !== 0) return { permissionDecision: 'deny', permissionDecisionReason: `hook saiu com código ${codigo} sem decisão` };
  if (stdout && !resultado) return { permissionDecision: 'deny', permissionDecisionReason: 'saída inválida de hook' };
  return null;
}

// Lê a saída de um hook de evento (PostToolUse, Stop, UserPromptSubmit). O contrato
// aceita `hookSpecificOutput.additionalContext`, `decision: "block"` com `reason`, e
// `exit 2` + stderr. Qualquer erro sem decisão bloqueia (falha fechada), como no PreToolUse.
function lerSaidaEvento(stdout, stderr, codigo, evento) {
  const linhas = String(stdout || '').trim().split(/\r?\n/).filter(Boolean);
  let resultado = null;
  for (const linha of linhas) {
    try { resultado = JSON.parse(linha); } catch { /* saída textual é tratada abaixo */ }
  }
  if (codigo === 2) {
    const motivo = String(stderr || resultado?.reason || 'hook retornou código 2').trim();
    return { block: motivo || 'hook retornou código 2' };
  }
  if (resultado && typeof resultado === 'object') {
    const especifica = resultado.hookSpecificOutput;
    const contexto = typeof especifica?.additionalContext === 'string' && especifica.additionalContext
      ? especifica.additionalContext : null;
    if (resultado.decision === 'block' || especifica?.permissionDecision === 'deny') {
      const motivo = String(resultado.reason || especifica?.permissionDecisionReason || stderr || 'hook bloqueou').trim();
      return { block: motivo || 'hook bloqueou', ...(contexto ? { context: contexto } : {}) };
    }
    if (contexto) return { context: contexto };
    return {};
  }
  if (codigo !== 0) {
    const motivo = String(stderr || '').trim();
    return { block: motivo || `hook saiu com código ${codigo} sem decisão` };
  }
  const texto = String(stdout || '').trim();
  if (texto) {
    // No UserPromptSubmit/PostToolUse o Codex aceita texto puro como contexto; nos demais,
    // saída textual inesperada é erro de contrato.
    if (evento === 'UserPromptSubmit' || evento === 'PostToolUse') return { context: texto };
    return { block: 'saída inválida de hook' };
  }
  return {};
}

// Executa os hooks de settings.json para um evento de ciclo de vida. Devolve
// { decisao: 'allow' | 'block', motivo, additionalContext }.
function adaptarEvento(evento, entrada, { settingsPath = SETTINGS, env = process.env, cwd } = {}) {
  if (!['PostToolUse', 'Stop', 'UserPromptSubmit'].includes(evento)) {
    return { decisao: 'deny', motivo: `evento não suportado: ${evento}`, additionalContext: '' };
  }
  if (!entrada || typeof entrada !== 'object' || Array.isArray(entrada)) {
    return { decisao: 'deny', motivo: 'payload inválido', additionalContext: '' };
  }
  let settings;
  try { settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')); } catch (e) {
    return { decisao: 'deny', motivo: `não foi possível ler settings.json: ${e.message}`, additionalContext: '' };
  }
  const grupos = settings?.hooks?.[evento];
  if (!Array.isArray(grupos)) return { decisao: 'allow', motivo: null, additionalContext: '' };
  const ambienteDoHook = { ...env, CLAUDE_PROJECT_DIR: RAIZ };
  const contextos = [];
  const bloqueios = [];
  const diretorio = cwd || entrada.cwd || RAIZ;
  for (const grupo of grupos) {
    if (!matcherCasa(grupo?.matcher, entrada.tool_name || '') || !Array.isArray(grupo?.hooks)) continue;
    for (const hook of grupo.hooks) {
      if (hook?.type !== 'command' || typeof hook.command !== 'string' || !hook.command) continue;
      const processo = spawnSync(hook.command, {
        shell: true, cwd: diretorio, input: JSON.stringify(entrada), encoding: 'utf8',
        env: ambienteDoHook, maxBuffer: 1024 * 1024,
      });
      if (processo.error || processo.signal) {
        bloqueios.push(`falha ao executar hook: ${processo.error?.message || processo.signal}`);
        continue;
      }
      const veredito = lerSaidaEvento(processo.stdout, processo.stderr, processo.status, evento);
      if (veredito.context) contextos.push(veredito.context);
      if (veredito.block) bloqueios.push(veredito.block);
    }
  }
  return {
    decisao: bloqueios.length ? 'block' : 'allow',
    motivo: bloqueios.length ? bloqueios.join('\n\n') : null,
    additionalContext: contextos.join('\n\n'),
  };
}

// `marcaExecutor` ausente usa a marca do ambiente (`PHATI_EXECUTOR_ATIVO=1`, definida pelos
// wrappers executores): sem ela, Codex/OpenCode orquestradores não ganham a marca de executor.
// `marcaExecutor: true/false` é usado pelo adaptador do Hermes (spec 018): true na sessão do
// wrapper (título + marcador vivo), false no Bot B. `aprovados` (Set) substitui o
// `PHATI_APROVADOS` do ambiente: o adaptador do Hermes entrega a aprovação da sessão, que não
// pode vir do ambiente do gateway (compartilhado entre sessões).
function adaptar(entrada, { settingsPath = SETTINGS, marcaExecutor, aprovados } = {}) {
  const erro = validar(entrada);
  if (erro) return erro;
  let settings;
  try { settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')); } catch (e) { return negado(`não foi possível ler settings.json: ${e.message}`); }
  const grupos = settings?.hooks?.PreToolUse;
  if (!Array.isArray(grupos)) return negado('settings.json sem hooks.PreToolUse');

  const payload = JSON.stringify(entrada);
  const aprovadosDaChamada = aprovados instanceof Set ? aprovados : comandosAprovados();
  // `marcaExecutor: false` tem de ausentar a marca, não apenas deixar de acrescentá-la:
  // o ambiente herdado pode trazê-la (gateway do Hermes fixo desde o start). Na mesma linha,
  // o Bot B só recebe a marca própria quando não é o executor.
  // PHATI_SEM_CARTAO: todo hook rodado aqui é do adaptador, sem cartão de aprovação (o ask vira APROVACAO_PENDENTE).
  const ambienteDoHook = { ...process.env, CLAUDE_PROJECT_DIR: RAIZ, PHATI_SEM_CARTAO: '1' };
  // Orquestrador externo (Codex/OpenCode) não é executor: a marca só existe quando o
  // wrapper do executor a define no ambiente. `marcaExecutor: true` explícito continua
  // valendo para o Hermes, cuja marca vem do título da sessão mais o marcador do wrapper;
  // `marcaExecutor: false` é o Bot B e precisa ausentar a marca herdada do gateway.
  if (marcaExecutor === false) {
    delete ambienteDoHook[MARCA_EXECUTOR];
    ambienteDoHook[MARCA_BOT_B] = '1';
  } else if (marcaExecutor === true || process.env.PHATI_EXECUTOR_ATIVO === '1') {
    ambienteDoHook[MARCA_EXECUTOR] = '1';
    delete ambienteDoHook[MARCA_BOT_B];
  } else {
    delete ambienteDoHook[MARCA_EXECUTOR];
    delete ambienteDoHook[MARCA_BOT_B];
  }
  let atual = { ...entrada, tool_input: { ...entrada.tool_input } };
  const comandoOriginal = entrada.tool_input?.command;
  const reescritasRtk = new Set();
  const contextos = [];
  let reescrito;
  let pendente;
  let aprovacaoUtilizada = false;
  for (const grupo of grupos) {
    if (!matcherCasa(grupo?.matcher, atual.tool_name) || !Array.isArray(grupo?.hooks)) continue;
    for (const hook of grupo.hooks) {
      if (hook?.type !== 'command' || typeof hook.command !== 'string' || !hook.command) continue;
      const processo = spawnSync(hook.command, {
        shell: true, cwd: atual.cwd, input: JSON.stringify(atual), encoding: 'utf8',
        env: ambienteDoHook, maxBuffer: 1024 * 1024,
      });
      if (processo.error || processo.signal) return negado(`falha ao executar hook: ${processo.error?.message || processo.signal}`);
      const veredito = lerSaidaHook(processo.stdout, processo.stderr, processo.status);
      if (!veredito) continue;
      if (typeof veredito.additionalContext === 'string' && veredito.additionalContext) contextos.push(veredito.additionalContext);
      const decisao = veredito.permissionDecision;
      if (!decisao) continue;
      const motivo = veredito.permissionDecisionReason || 'hook sem motivo';
      if (decisao === 'deny') return negado(motivo);
      if (decisao === 'ask') {
        // Como no Claude Code, `deny` de qualquer hook vence `ask`: o ask fica pendente e
        // o laço segue até um deny ou o fim. Parar no primeiro ask deixava um deny posterior sem efeito.
        const comando = atual.tool_input?.command;
        const aprovadoOriginal = typeof comandoOriginal === 'string' && aprovadosDaChamada.has(comandoOriginal);
        const aprovadoReescritoPeloRtk = typeof comando === 'string' && reescritasRtk.has(comando) && aprovadosDaChamada.has(comando);
        if (aprovadoOriginal || aprovadoReescritoPeloRtk) {
          // Quem consome a aprovação é o chamador (o adaptador do Hermes apaga a linha): aqui só
          // se registra que o `ask` foi coberto pela aprovação da sessão.
          aprovacaoUtilizada = true;
          continue;
        }
        // Sem canal de clique (Codex, OpenCode, executor pelo ambiente), o ask vira negado e manda rodar na
        // sessão principal. O Hermes (marcaExecutor explícito) tem a própria aprovação: segue com o marcador puro.
        pendente ??= marcaExecutor === undefined
          ? `APROVACAO_PENDENTE: ${comando || '(comando ausente)'} (${motivo}); rode na sessão principal para o mantenedor aprovar.`
          : `APROVACAO_PENDENTE: ${comando || '(comando ausente)'}`;
        continue;
      }
      if (decisao === 'allow' && veredito.updatedInput && typeof veredito.updatedInput === 'object') {
        const comandoAntes = atual.tool_input?.command;
        atual = { ...atual, tool_input: { ...atual.tool_input, ...veredito.updatedInput } };
        const comandoDepois = atual.tool_input?.command;
        if (typeof comandoAntes === 'string' && typeof comandoDepois === 'string'
          && /(?:^|[\/])rtk-enforce\.js(?:\s|$)/.test(hook.command)
          && comandoDepois === `rtk ${comandoAntes}`) reescritasRtk.add(comandoDepois);
        reescrito = atual.tool_input;
      }
    }
  }
  if (pendente) return negado(pendente);
  return { decisao: 'allow', ...(aprovacaoUtilizada ? { aprovacaoUtilizada: true } : {}), ...(reescrito ? { updatedInput: reescrito } : {}), ...(contextos.length ? { additionalContext: contextos.join('\n\n') } : {}) };
}

function principal() {
  let dados = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (parte) => { dados += parte; });
  process.stdin.on('end', () => {
    let entrada;
    try { entrada = JSON.parse(dados); } catch { console.log(JSON.stringify(negado('payload inválido: JSON'))); return; }
    console.log(JSON.stringify(adaptar(entrada)));
  });
}

module.exports = { adaptar, adaptarEvento, matcherCasa, MARCA_BOT_B };
if (require.main === module) principal();
