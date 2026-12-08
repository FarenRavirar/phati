// Suíte do wrapper phati-executor-deepseek (fora do repositório, em ~/.local/bin, como o
// wrapper gemini). Rodar: `node --test phati-executor-deepseek.test.js` dentro de .claude/hooks.
// Usa um opencode falso (PHATI_OPENCODE_BIN) e credencial falsa em diretório temporário:
// nenhuma chave real é lida, impressa ou gravada no repositório.

'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const WRAPPER = process.env.PHATI_WRAPPER_DEEPSEEK || path.join(os.homedir(), '.local', 'bin', 'phati-executor-deepseek');
const REPO = '/home/ubuntu/phati-dev';
// Fora do pico DeepSeek (sábado, 12h UTC), medido com .claude/hooks/deepseek-horario.js (rc 1).
const FORA_DO_PICO = '2026-12-05T12:00:00Z';
// Pico DeepSeek (terça, 02h UTC), medido com .claude/hooks/deepseek-horario.js (rc 0).
const NO_PICO = '2026-12-08T02:00:00Z';

// Falso opencode que replica o `opencode run` v2.4.6 medido: `--dir` não existe e vira
// "Unrecognized flag" com rc 1, antes de qualquer gate ou chamada de API. Sem `--dir`,
// registra o diretório de trabalho (o wrapper deve entrar em alvo com cd).
const FALSO_OPENCODE = `#!/usr/bin/env bash
if [ "$FAKE_MODO" = limite ]; then echo '{"type":"error","error":{"message":"quota exceeded"}}'; exit 0; fi
for arg in "$@"; do
  if [ "$arg" = "--dir" ]; then
    printf 'ERROR\\n  Unrecognized flag: --dir in command opencode run\\n' >&2
    exit 1
  fi
done
echo "cwd:$PWD" >> "$FAKE_LOG"
echo '{"type":"text","part":{"text":"ok"}}'
`;

const criados = [];
after(() => criados.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

function ambiente() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'executor-deepseek-wrap-'));
  criados.push(dir);
  const bin = path.join(dir, 'opencode');
  fs.writeFileSync(bin, FALSO_OPENCODE, { mode: 0o755 });
  const perfil = path.join(dir, 'opencode.json');
  fs.writeFileSync(perfil, '{}\n');
  const auth = path.join(dir, 'auth.json');
  fs.writeFileSync(auth, JSON.stringify({ deepseek: { type: 'api', key: 'CHAVE-FALSA-DEEPSEEK' } }), { mode: 0o600 });
  fs.chmodSync(auth, 0o600);
  const pico = path.join(dir, 'pico');
  fs.mkdirSync(pico);
  return {
    dir,
    log: path.join(dir, 'log'),
    base: {
      PHATI_OPENCODE_BIN: bin,
      PHATI_DEEPSEEK_PERFIL: perfil,
      PHATI_DEEPSEEK_AUTH_ARQUIVO: auth,
      PHATI_ESTADO_PICO_DIR: pico,
      PHATI_AGORA_UTC: FORA_DO_PICO,
      PHATI_SKIP_SYSTEMD_RUN: '1',
    },
    auth,
  };
}

function rodar(args, amb, extra = {}) {
  const env = { ...process.env, ...amb.base, FAKE_LOG: amb.log, ...extra };
  if (!('PHATI_EXECUTOR_ATIVO' in extra)) delete env.PHATI_EXECUTOR_ATIVO;
  return spawnSync('bash', [WRAPPER, ...args], { env, encoding: 'utf8', timeout: 20000 });
}

function motivoDe(r) {
  const linha = r.stdout.split('\n').find((l) => l.startsWith('motivo: '));
  return linha ? linha.slice('motivo: '.length) : null;
}

function logDe(amb) {
  return fs.existsSync(amb.log) ? fs.readFileSync(amb.log, 'utf8') : null;
}

test('feliz: opencode sem --dir roda com cwd no diretório alvo e status concluido', () => {
  const amb = ambiente();
  const r = rodar([REPO, 'tarefa'], amb);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /status: concluido/);
  assert.equal(logDe(amb), 'cwd:' + REPO + '\n');
});

test('feliz: sem argumentos é entrada_invalida e o opencode não é chamado', () => {
  const amb = ambiente();
  const r = rodar([], amb);
  assert.equal(r.status, 2);
  assert.equal(motivoDe(r), 'argumentos_invalidos');
  assert.equal(logDe(amb), null);
});

test('infeliz: chamada aninhada do executor é recusada antes do opencode', () => {
  const amb = ambiente();
  const r = rodar([REPO, 'tarefa'], amb, { PHATI_EXECUTOR_ATIVO: '1' });
  assert.equal(r.status, 2);
  assert.equal(motivoDe(r), 'chamada_aninhada_do_executor');
  assert.equal(logDe(amb), null);
});

test('infeliz: diretório inexistente é recusado antes do opencode', () => {
  const amb = ambiente();
  const r = rodar([path.join(amb.dir, 'nao-existe'), 'tarefa'], amb);
  assert.equal(r.status, 2);
  assert.equal(motivoDe(r), 'diretorio_invalido');
  assert.equal(logDe(amb), null);
});

test('infeliz: auth com permissão aberta é recusada (status auth, opencode não chamado)', () => {
  const amb = ambiente();
  fs.chmodSync(amb.auth, 0o644);
  const r = rodar([REPO, 'tarefa'], amb);
  assert.equal(r.status, 4);
  assert.match(r.stdout, /status: auth/);
  assert.equal(logDe(amb), null);
});

test('infeliz: pico DeepSeek sem aprovação é recusado antes do opencode', () => {
  const amb = ambiente();
  const r = rodar([REPO, 'tarefa'], amb, { PHATI_AGORA_UTC: NO_PICO });
  assert.equal(r.status, 8);
  assert.equal(motivoDe(r), 'pico_nao_aprovado');
  assert.equal(logDe(amb), null);
});

test('infeliz: cota esgotada vira status limite (código 7)', () => {
  const amb = ambiente();
  const r = rodar([REPO, 'tarefa'], amb, { FAKE_MODO: 'limite' });
  assert.equal(r.status, 7);
  assert.match(r.stdout, /status: limite/);
});
