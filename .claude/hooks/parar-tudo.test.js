'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const hook = require('./parar-tudo.js');
const harness = require('./harness-executor-gate.js');

function ambiente(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'parar-tudo-'));
  const bin = path.join(home, 'bin'); fs.mkdirSync(bin);
  const log = path.join(home, 'docker.log');
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\ncase "$1 $2" in 'ps -aq') printf 'a1\\nb2\\n' ;; 'inspect --format') [ "$4" = a1 ] && echo /phati-tmp-unit || echo /phati-app-1 ;; 'stop a1') exit 0 ;; esac\n`);
  fs.chmodSync(path.join(bin, 'docker'), 0o755);
  const old = process.env.PATH; process.env.PATH = `${bin}:${old}`;
  t.after(() => { process.env.PATH = old; fs.rmSync(home, { recursive: true, force: true }); });
  return { home, log, env: { HOME: home, PHATI_EXEC_DIR: path.join(home, 'exec') } };
}
function startSleeper() {
  const child = spawn('setsid', ['sleep', '30'], { stdio: 'ignore' });
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      const value = hook.starttime(child.pid);
      if (value) return resolve({ child, value });
      if (Date.now() - start > 2000) return reject(new Error('sleep not started'));
      setTimeout(poll, 10);
    }; poll();
  });
}
function record(env, pid, starttime) {
  fs.mkdirSync(env.PHATI_EXEC_DIR, { recursive: true });
  fs.writeFileSync(path.join(env.PHATI_EXEC_DIR, `${pid}.json`), JSON.stringify({ pgid: pid, starttime, dir: '/tmp' }));
}

test('para grupo real em setsid, containers com prefixo permitido e escreve estado/contexto', async (t) => {
  const a = ambiente(t), { child, value } = await startSleeper(); record(a.env, child.pid, value);
  const r = hook.run({ hook_event_name: 'UserPromptSubmit', session_id: 's1', prompt: 'parar tudo' }, a.env);
  assert.match(r.hookSpecificOutput.additionalContext, /TaskStop/);
  assert.match(r.hookSpecificOutput.additionalContext, /grupo/);
  assert.match(r.hookSpecificOutput.additionalContext, /phati-tmp-unit/);
  await new Promise((resolve) => child.once('exit', resolve));
  assert.equal(JSON.parse(fs.readFileSync(hook.estadoPath(a.home, 's1'))).stop, true);
  const calls = fs.readFileSync(a.log, 'utf8'); assert.match(calls, /stop a1/); assert.doesNotMatch(calls, /stop b2/);
});

test('starttime divergente não mata o grupo', async (t) => {
  const a = ambiente(t), { child, value } = await startSleeper(); t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} });
  record(a.env, child.pid, `${value}0`);
  assert.deepEqual(hook.pararProcessos(a.env.PHATI_EXEC_DIR), []);
  assert.equal(hook.starttime(child.pid), value);
});

test('ordens exigem o prompt inteiro: preposição para não para; prompt normal não libera, liberado libera', (t) => {
  const a = ambiente(t);
  for (const p of ['Para depurar o teste, veja os logs', 'para a tela', 'para o teste', 'para mim', 'para que funcione', 'esperando']) assert.equal(hook.ehOrdem(p), false, p);
  for (const p of ['para', 'pare', 'parar tudo', 'para tudo', 'cancela', 'para tudo!']) assert.equal(hook.ehOrdem(p), true, p);
  hook.run({ hook_event_name: 'UserPromptSubmit', session_id: 's2', prompt: 'para tudo' }, a.env);
  hook.run({ hook_event_name: 'UserPromptSubmit', session_id: 's2', prompt: 'continue a tarefa' }, a.env);
  assert.equal(JSON.parse(fs.readFileSync(hook.estadoPath(a.home, 's2'))).stop, true);
  hook.run({ hook_event_name: 'UserPromptSubmit', session_id: 's2', prompt: 'liberado' }, a.env);
  assert.equal(JSON.parse(fs.readFileSync(hook.estadoPath(a.home, 's2'))).stop, false);
});

test('ordem para mantém a trava do harness-executor-gate até liberado; prompt normal não libera', (t) => {
  const a = ambiente(t);
  harness.run({
    hook_event_name: 'PostToolUse', session_id: 's3', tool_name: 'AskUserQuestion',
    tool_input: { questions: [{ question: harness.Q }] },
    tool_response: { answers: { [harness.Q]: 'Haiku' } },
  }, a.home);
  const pre = () => harness.run({
    hook_event_name: 'PreToolUse', session_id: 's3', tool_name: 'Agent',
    tool_input: { model: 'haiku', subagent_type: 'revisor-pre-commit' },
  }, a.home);
  assert.equal(pre(), null);
  hook.run({ hook_event_name: 'UserPromptSubmit', session_id: 's3', prompt: 'para tudo' }, a.env);
  assert.equal(pre()?.hookSpecificOutput?.permissionDecision, 'deny');
  // Outro hook de UserPromptSubmit não pode limpar a parada num prompt comum.
  harness.run({ hook_event_name: 'UserPromptSubmit', session_id: 's3', prompt: 'continue a tarefa' }, a.home);
  hook.run({ hook_event_name: 'UserPromptSubmit', session_id: 's3', prompt: 'continue a tarefa' }, a.env);
  assert.equal(pre()?.hookSpecificOutput?.permissionDecision, 'deny');
  hook.run({ hook_event_name: 'UserPromptSubmit', session_id: 's3', prompt: 'liberado' }, a.env);
  assert.equal(pre(), null);
});

test('estado corrompido do harness não é sobrescrito por para/liberado', (t) => {
  const a = ambiente(t);
  const f = hook.estadoPath(a.home, 's4');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, '{bad');
  hook.run({ hook_event_name: 'UserPromptSubmit', session_id: 's4', prompt: 'para tudo' }, a.env);
  assert.equal(fs.readFileSync(f, 'utf8'), '{bad');
  hook.run({ hook_event_name: 'UserPromptSubmit', session_id: 's4', prompt: 'liberado' }, a.env);
  assert.equal(fs.readFileSync(f, 'utf8'), '{bad');
});

test('JSON corrompido é ignorado sem matar processo', async (t) => {
  const a = ambiente(t), { child, value } = await startSleeper(); t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} });
  fs.mkdirSync(a.env.PHATI_EXEC_DIR, { recursive: true }); fs.writeFileSync(path.join(a.env.PHATI_EXEC_DIR, `${child.pid}.json`), '{');
  assert.deepEqual(hook.pararProcessos(a.env.PHATI_EXEC_DIR), []); assert.equal(hook.starttime(child.pid), value);
});
