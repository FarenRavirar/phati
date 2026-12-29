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
  if (especifica?.permissionDecision) return especifica;
  if (codigo === 2) return { permissionDecision: 'deny', permissionDecisionReason: String(stderr || 'hook retornou código 2').trim() };
  // Falha sem decisão nega (falha fechada): no Claude Code um erro comum deixaria passar.
  if (codigo !== 0) return { permissionDecision: 'deny', permissionDecisionReason: `hook saiu com código ${codigo} sem decisão` };
  if (stdout && !resultado) return { permissionDecision: 'deny', permissionDecisionReason: 'saída inválida de hook' };
  return null;
}

// `marcaExecutor: false` é usado pelo adaptador do Hermes (spec 018): o Bot B não é o executor,
// então o `delegar-executor-gate` vale para ele como vale para a sessão principal.
// `aprovados` (Set) substitui o `PHATI_APROVADOS` do ambiente: o adaptador do Hermes entrega a
// aprovação da sessão, que não pode vir do ambiente do gateway (compartilhado entre sessões).
function adaptar(entrada, { settingsPath = SETTINGS, marcaExecutor = true, aprovados } = {}) {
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
  const ambienteDoHook = { ...process.env, CLAUDE_PROJECT_DIR: RAIZ };
  if (marcaExecutor) {
    ambienteDoHook[MARCA_EXECUTOR] = '1';
    delete ambienteDoHook[MARCA_BOT_B];
  } else {
    delete ambienteDoHook[MARCA_EXECUTOR];
    ambienteDoHook[MARCA_BOT_B] = '1';
  }
  let atual = { ...entrada, tool_input: { ...entrada.tool_input } };
  const comandoOriginal = entrada.tool_input?.command;
  const reescritasRtk = new Set();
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
      const decisao = veredito.permissionDecision;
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
        pendente ??= `APROVACAO_PENDENTE: ${comando || '(comando ausente)'}`;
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
  return { decisao: 'allow', ...(aprovacaoUtilizada ? { aprovacaoUtilizada: true } : {}), ...(reescrito ? { updatedInput: reescrito } : {}) };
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

module.exports = { adaptar, matcherCasa, MARCA_BOT_B };
if (require.main === module) principal();
