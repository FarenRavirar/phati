'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { lerPayload } = require(path.join(__dirname, 'ler-payload.js'));
const harness = require(path.join(__dirname, 'harness-executor-gate.js'));

// Ordem de parada só quando o prompt inteiro é o comando: "Para depurar o teste, veja os logs" é pedido normal.
const ORDEM_PARADA = /^(?:para|pare|cancela|stop|parar tudo|para tudo|pare tudo)[.!]?$/i;
function ehOrdem(prompt) {
  if (typeof prompt !== 'string') return false;
  return ORDEM_PARADA.test(prompt.trim());
}
function starttime(pid) {
  try { return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /, '').trim().split(/\s+/)[19]; } catch { return null; }
}
function estadoPath(home, session) { return path.join(home, '.claude/state/harness-executor', `${session}.json`); }
function salvarEstado(home, session, stop) {
  if (!/^[\w-]+$/.test(session || '')) return;
  const d = harness.read(home, session);
  if (d.bad) return;
  harness.write(home, session, { ...d, stop });
}
function pararProcessos(dir) {
  const mortos = [];
  let entries = []; try { entries = fs.readdirSync(dir); } catch { return mortos; }
  for (const name of entries) {
    const m = name.match(/^(\d+)\.json$/); if (!m) continue;
    const pid = Number(m[1]); let rec;
    try { rec = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { continue; }
    if (rec.pgid !== pid || String(rec.starttime) !== starttime(pid)) continue;
    try { process.kill(-pid, 'SIGTERM'); } catch { continue; }
    const fim = Date.now() + 3000;
    while (Date.now() < fim && starttime(pid) === String(rec.starttime)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    if (starttime(pid) === String(rec.starttime)) { try { process.kill(-pid, 'SIGKILL'); } catch {} }
    mortos.push(`grupo ${pid}`);
  }
  return mortos;
}
function pararContainers() {
  const r = spawnSync('docker', ['ps', '-aq'], { encoding: 'utf8' });
  if (r.status !== 0 || !r.stdout) return [];
  const mortos = [];
  for (const id of r.stdout.trim().split(/\s+/).filter(Boolean)) {
    const inspect = spawnSync('docker', ['inspect', '--format', '{{.Name}}', id], { encoding: 'utf8' });
    const name = (inspect.stdout || '').trim().replace(/^\//, '');
    if (!/^(?:phati-tmp-|phati020-)/.test(name)) continue;
    const stop = spawnSync('docker', ['stop', id], { encoding: 'utf8' });
    if (stop.status === 0) mortos.push(`contêiner ${name}`);
  }
  return mortos;
}
function run(input, env = process.env) {
  if (input?.hook_event_name !== 'UserPromptSubmit' || typeof input.prompt !== 'string') return null;
  const stop = ehOrdem(input.prompt), home = env.HOME || os.homedir();
  const liberar = /^(?:liberado|liberar|pode continuar)[.!]?$/i.test(input.prompt.trim());
  if (stop || liberar) salvarEstado(home, input.session_id, stop);
  if (!stop) return null;
  const dir = env.PHATI_EXEC_DIR || path.join(home, '.cache/phati-exec');
  const mortos = [...pararProcessos(dir), ...pararContainers()];
  const context = `Ordem de parada processada; encerrados: ${mortos.join(', ') || 'nenhum processo/contêiner temporário identificado'}. Em cada subagente em andamento, envie TaskStop agora.`;
  return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: context } };
}
module.exports = { ehOrdem, starttime, pararProcessos, pararContainers, run, estadoPath };
if (require.main === module) lerPayload((raw) => { let i; try { i = JSON.parse(raw); } catch { return; } const r = run(i); if (r) process.stdout.write(JSON.stringify(r)); });
