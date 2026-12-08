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
  if (stdout && !resultado) return { permissionDecision: 'deny', permissionDecisionReason: 'saída inválida de hook' };
  return null;
}

function adaptar(entrada, { settingsPath = SETTINGS } = {}) {
  const erro = validar(entrada);
  if (erro) return erro;
  let settings;
  try { settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')); } catch (e) { return negado(`não foi possível ler settings.json: ${e.message}`); }
  const grupos = settings?.hooks?.PreToolUse;
  if (!Array.isArray(grupos)) return negado('settings.json sem hooks.PreToolUse');

  const payload = JSON.stringify(entrada);
  let atual = { ...entrada, tool_input: { ...entrada.tool_input } };
  let reescrito;
  for (const grupo of grupos) {
    if (!matcherCasa(grupo?.matcher, atual.tool_name) || !Array.isArray(grupo?.hooks)) continue;
    for (const hook of grupo.hooks) {
      if (hook?.type !== 'command' || typeof hook.command !== 'string' || !hook.command) continue;
      const processo = spawnSync(hook.command, {
        shell: true, cwd: atual.cwd, input: JSON.stringify(atual), encoding: 'utf8',
        env: { ...process.env, CLAUDE_PROJECT_DIR: RAIZ, [MARCA_EXECUTOR]: '1' }, maxBuffer: 1024 * 1024,
      });
      if (processo.error || processo.signal) return negado(`falha ao executar hook: ${processo.error?.message || processo.signal}`);
      const veredito = lerSaidaHook(processo.stdout, processo.stderr, processo.status);
      if (!veredito) continue;
      const decisao = veredito.permissionDecision;
      const motivo = veredito.permissionDecisionReason || 'hook sem motivo';
      if (decisao === 'deny') return negado(motivo);
      if (decisao === 'ask') {
        const comando = atual.tool_input?.command;
        if (typeof comando === 'string' && comandosAprovados().has(comando)) continue;
        return negado(`APROVACAO_PENDENTE: ${comando || '(comando ausente)'}`);
      }
      if (decisao === 'allow' && veredito.updatedInput && typeof veredito.updatedInput === 'object') {
        atual = { ...atual, tool_input: { ...atual.tool_input, ...veredito.updatedInput } };
        reescrito = atual.tool_input;
      }
    }
  }
  return { decisao: 'allow', ...(reescrito ? { updatedInput: reescrito } : {}) };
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

module.exports = { adaptar, matcherCasa };
if (require.main === module) principal();
