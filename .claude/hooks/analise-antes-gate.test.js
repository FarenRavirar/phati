// Testes do analise-antes-gate: roda o hook como processo (stdin = payload) com
// transcript JSONL de fixture em diretório temporário.
'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const HOOK = path.join(__dirname, 'analise-antes-gate.js');

let tmp;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'analise-antes-'));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function eventoRead(skill) {
  return JSON.stringify({
    type: 'assistant',
    message: {
      content: [{
        type: 'tool_use',
        name: 'Read',
        input: { file_path: `/projeto/.agents/skills/${skill}/SKILL.md` },
      }],
    },
  });
}

function escreverTranscript(skills, quebrado = false) {
  const linhas = skills.map(eventoRead);
  if (quebrado) linhas.push('{quebrado');
  const arquivo = path.join(tmp, 'transcript.jsonl');
  fs.writeFileSync(arquivo, `${linhas.join('\n')}\n`);
  return arquivo;
}

function payload(comando, transcriptPath) {
  const p = {
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    cwd: '/projeto',
    tool_input: { command: comando },
  };
  if (transcriptPath !== undefined) p.transcript_path = transcriptPath;
  return p;
}

function rodar(entrada, envExtra = {}) {
  const bruto = typeof entrada === 'string' ? entrada : JSON.stringify(entrada);
  const r = spawnSync(process.execPath, [HOOK], {
    input: bruto,
    encoding: 'utf8',
    env: { ...process.env, ...envExtra },
    timeout: 5000,
  });
  const saida = (r.stdout || '').trim();
  if (!saida) return { rc: r.status, negado: false, motivo: '' };
  const json = JSON.parse(saida);
  const d = json.hookSpecificOutput;
  return { rc: r.status, negado: d.permissionDecision === 'deny', motivo: d.permissionDecisionReason || '' };
}

test('feliz: wrappers passam com interrogate e blast-radius lidas no transcript', () => {
  const transcript = escreverTranscript(['interrogate', 'blast-radius']);
  const comandos = [
    "scripts/phati-executor-deepseek /projeto 'implemente a tarefa'",
    "phati-executor-codex /projeto 'implemente a tarefa'",
    "phati-executor-hermes --luna /projeto 'implemente a tarefa'",
    "rtk bypass scripts/phati-executor-deepseek /projeto 'implemente a tarefa'",
  ];
  for (const comando of comandos) {
    assert.deepEqual(rodar(payload(comando, transcript)), { rc: 0, negado: false, motivo: '' }, comando);
  }
});

test('infeliz: sem transcript_path ou com transcript ausente nega e manda ler as duas skills', () => {
  for (const transcript of [undefined, path.join(tmp, 'nao-existe.jsonl')]) {
    const r = rodar(payload("phati-executor-deepseek /projeto 'implemente'", transcript));
    assert.equal(r.rc, 0);
    assert.equal(r.negado, true);
    assert.match(r.motivo, /\[analise-antes-gate\]/);
    assert.match(r.motivo, /interrogate/);
    assert.match(r.motivo, /blast-radius/);
    assert.match(r.motivo, /antes de delegar/);
  }
});

test('infeliz: transcript só com interrogate ou só com blast-radius nega', () => {
  const soInterrogate = escreverTranscript(['interrogate']);
  const r1 = rodar(payload("phati-executor-deepseek /projeto 'implemente'", soInterrogate));
  assert.equal(r1.negado, true);
  assert.match(r1.motivo, /blast-radius/);

  const soBlast = escreverTranscript(['blast-radius']);
  const r2 = rodar(payload("phati-executor-codex /projeto 'implemente'", soBlast));
  assert.equal(r2.negado, true);
  assert.match(r2.motivo, /interrogate/);
});

test('infeliz: transcript com JSON quebrado ou ilegível nega (falha fechada)', () => {
  const quebrado = escreverTranscript(['interrogate', 'blast-radius'], true);
  const r = rodar(payload("phati-executor-deepseek /projeto 'implemente'", quebrado));
  assert.equal(r.negado, true);
  assert.match(r.motivo, /transcript ilegível/);

  const diretorio = path.join(tmp, 'pasta-transcript');
  fs.mkdirSync(diretorio);
  const r2 = rodar(payload("phati-executor-deepseek /projeto 'implemente'", diretorio));
  assert.equal(r2.negado, true);
  assert.match(r2.motivo, /transcript ausente ou ilegível/);
});

test('feliz: isenção de --aprovado (commit, push, PR) passa sem transcript', () => {
  for (const comando of [
    "phati-executor-deepseek --aprovado 'git commit -m x' /projeto 'implemente'",
    "phati-executor-codex --aprovado='git push -u origin feat/x' /projeto 'implemente'",
    "phati-executor-hermes --luna --aprovado 'gh pr create' /projeto 'implemente'",
  ]) {
    assert.deepEqual(rodar(payload(comando)), { rc: 0, negado: false, motivo: '' }, comando);
  }
});

test('feliz: isenção de tarefa Tarefa SOMENTE LEITURA / Tarefa somente leitura', () => {
  for (const comando of [
    "phati-executor-deepseek /projeto 'Tarefa SOMENTE LEITURA: explique o módulo'",
    "phati-executor-codex /projeto 'Tarefa somente leitura: explique o módulo'",
    "phati-executor-hermes --deepseek /projeto 'Tarefa SOMENTE LEITURA'",
  ]) {
    assert.deepEqual(rodar(payload(comando)), { rc: 0, negado: false, motivo: '' }, comando);
  }
});

test('feliz: comando não relacionado a executor passa sem transcript', () => {
  for (const comando of ['ls -la', 'git status --short', 'echo phati-executor-deepseek', 'npm test']) {
    assert.deepEqual(rodar(payload(comando)), { rc: 0, negado: false, motivo: '' }, comando);
  }
});

test('infeliz: payload inválido ou JSON quebrado nega (falha fechada)', () => {
  const casos = [
    '{quebrado',
    '',
    'null',
    '[]',
    '{}',
    { tool_name: 'Bash' },
    { tool_name: 'Bash', tool_input: {} },
    { tool_name: 'Bash', tool_input: { command: 42 } },
  ];
  for (const entrada of casos) {
    const r = rodar(entrada);
    assert.equal(r.rc, 0, JSON.stringify(entrada));
    assert.equal(r.negado, true, JSON.stringify(entrada));
    assert.match(r.motivo, /\[analise-antes-gate\]/);
    assert.match(r.motivo, /payload inválido|JSON quebrado/);
  }
});

test('regressão: cada skill exigida existe em .agents/skills/<nome>/SKILL.md', () => {
  const raiz = path.join(__dirname, '..', '..');
  for (const skill of ['interrogate', 'blast-radius']) {
    const arquivo = path.join(raiz, '.agents', 'skills', skill, 'SKILL.md');
    assert.equal(fs.statSync(arquivo).isFile(), true, arquivo);
    assert.ok(fs.readFileSync(arquivo, 'utf8').length > 0, arquivo);
  }
});

test('falha fechada: skill exigida ausente nega mesmo com transcript mostrando leitura', () => {
  const transcript = escreverTranscript(['interrogate', 'blast-radius']);
  const projetoVazio = path.join(tmp, 'projeto-sem-skills');
  fs.mkdirSync(projetoVazio);
  const r = rodar(payload("phati-executor-deepseek /projeto 'implemente'", transcript), { PHATI_ANALISE_RAIZ: projetoVazio });
  assert.equal(r.rc, 0);
  assert.equal(r.negado, true);
  assert.match(r.motivo, /skill ausente/);
  assert.match(r.motivo, /interrogate/);
  assert.match(r.motivo, /blast-radius/);
});

test('infeliz: timeout na leitura do payload nega (falha fechada)', async () => {
  const transcript = escreverTranscript(['interrogate', 'blast-radius']);
  const bruto = JSON.stringify(payload("phati-executor-deepseek /projeto 'implemente'", transcript) );
  const resultado = await new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [HOOK], {
      env: { ...process.env, PHATI_ANALISE_PRAZO_MS: '80' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stdin.write(bruto);
    const kill = setTimeout(() => { p.kill('SIGKILL'); reject(new Error('hook não decidiu no timeout')); }, 3000);
    p.on('exit', (code) => {
      clearTimeout(kill);
      resolve({ code, out: out.trim() });
    });
  });
  assert.equal(resultado.code, 0);
  const json = JSON.parse(resultado.out);
  assert.equal(json.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(json.hookSpecificOutput.permissionDecisionReason, /timeout/);
  assert.match(json.hookSpecificOutput.permissionDecisionReason, /interrogate/);
  assert.match(json.hookSpecificOutput.permissionDecisionReason, /blast-radius/);
});
