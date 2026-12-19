#!/usr/bin/env node
// rerun-implantar-gate — PreToolUse(Bash): `gh run rerun` de run do workflow `implantar` (deploy) PERGUNTA.
//
// Regra do mantenedor: rerun de job ou run de CI passa sem pergunta; rerun do `implantar` (deploy) pede
// autorização (ask, nunca deny). Também pergunta quando não dá para saber o workflow (sem id, ou a consulta
// ao GitHub falha): na dúvida, pergunta.
//
// Consulta: `gh run view <id> --json workflowName -q .workflowName` (run), ou `gh run view --job <id>` (job).
// Medido: o workflow implantar tem `name: implantar` em .github/workflows/implantar.yml; `gh run view --job`
// existe (gh run view --help, opção -j/--job). A consulta é injetada nos testes: sem rede nos testes.
//
// Também cobre a API REST: `gh api …/actions/runs/<id>/rerun` (e rerun-failed-jobs) e `…/actions/jobs/<id>/rerun`,
// com a mesma regra (job é consultado por --job).
// Falha aberta: payload ilegível (exit 0), como os outros gates. Comando que não é rerun passa.

'use strict';

const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { lerPayload } = require(path.join(__dirname, 'ler-payload.js'));

const WORKFLOW_DEPLOY = 'implantar';
const REERUN = /\bgh\s+run\s+rerun\b([^;&|]*)/;
// REST: `gh api …/actions/runs/<id>/rerun` (ou rerun-failed-jobs) e `gh api …/actions/jobs/<id>/rerun`.
const REERUN_API = /\bgh\s+api\b[^;&|]*actions\/(?:(runs)\/(\d+)\/rerun(?:-failed-jobs)?|(jobs)\/(\d+)\/rerun)(?![\w-])/;

// Consulta real ao GitHub via gh (só leitura). Devolve o nome do workflow ou lança erro.
function consultarWorkflow(args) {
  const r = spawnSync('gh', ['run', 'view', ...args, '--json', 'workflowName', '-q', '.workflowName'], { encoding: 'utf8', timeout: 60000 });
  if (r.status !== 0) throw new Error((r.stderr || '').trim() || `gh rc ${r.status}`);
  const nome = (r.stdout || '').trim();
  if (!nome) throw new Error('workflow vazio na resposta');
  return nome;
}

// Devolve null (passa) ou { motivo } (ask). `consultar(args)` é injetável.
function decidir(comando, consultar = consultarWorkflow) {
  let args;
  const api = comando.match(REERUN_API);
  const m = comando.match(REERUN);
  if (api) {
    args = api[1] ? [api[2]] : ['--job', api[4]];
  } else if (m) {
    const resto = m[1];
    const job = resto.match(/(?:^|\s)(?:-j|--job)(?:\s+|=)(\d+)\b/);
    const run = resto.match(/(?:^|\s)(\d{4,})\b/);
    if (job) args = ['--job', job[1]];
    else if (run) args = [run[1]];
    else return { motivo: 'gh run rerun sem id de run ou job: não dá para confirmar que não é o workflow implantar (deploy)' };
  } else {
    return null;
  }
  let nome;
  try {
    nome = consultar(args);
  } catch (erro) {
    return { motivo: `consulta ao workflow falhou (${erro.message}): não dá para confirmar que não é o implantar (deploy)` };
  }
  if (nome === WORKFLOW_DEPLOY) return { motivo: 'rerun do workflow implantar é deploy na homologação: precisa de autorização do mantenedor' };
  return null;
}

if (require.main === module) {
  lerPayload((raw) => {
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      process.exit(0);
    }
    const comando = payload?.tool_input?.command ?? '';
    if (!comando) process.exit(0);
    const v = decidir(comando);
    if (v) {
      console.log(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'ask',
          permissionDecisionReason: `[rerun-implantar-gate] ${v.motivo}`,
        },
      }));
    }
    process.exit(0);
  });
}

module.exports = { decidir, consultarWorkflow };
