// Suíte do wrapper phati-executor-gemini (fora do repositório, em ~/.local/bin, como o
// wrapper DeepSeek). Rodar: `node --test phati-executor-gemini.test.js` dentro de .claude/hooks.
// Usa um opencode falso (PHATI_OPENCODE_BIN) e arquivos de credencial falsos em diretório
// temporário: nenhuma chave real é lida, impressa ou gravada no repositório.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const WRAPPER = process.env.PHATI_WRAPPER_GEMINI || path.join(os.homedir(), '.local', 'bin', 'phati-executor-gemini');
const REPO = '/home/ubuntu/phati-dev';
const CHAVE_PH = 'CHAVE-PH-FALSA-001';
const CHAVE_TATI = 'CHAVE-TATI-FALSA-002';

// Falso opencode: registra a chave que enxergou no auth.json temporário e as aprovações.
const FALSO_OPENCODE = `#!/usr/bin/env bash
node -e 'const fs=require("fs");const d=JSON.parse(fs.readFileSync(process.env.XDG_DATA_HOME+"/opencode/auth.json","utf8"));fs.appendFileSync(process.env.FAKE_LOG,"chave:"+(d.google&&d.google.key)+"\\n");fs.appendFileSync(process.env.FAKE_LOG,"aprov:"+process.env.PHATI_APROVADOS+"\\n");'
if [ "$FAKE_MODO" = limite ]; then echo '{"type":"error","error":{"message":"quota exceeded"}}'; exit 0; fi
if [ "$FAKE_MODO" = retry ]; then echo '{"type":"retry","error":{"type":"provider.rate-limit","status":429}}'; sleep 120; exit 0; fi
if [ "$FAKE_MODO" = travado ]; then sleep 120; exit 0; fi
echo '{"type":"text","part":{"text":"ok"}}'
`;

function ambiente() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'executor-gemini-wrap-'));
  const bin = path.join(dir, 'opencode');
  fs.writeFileSync(bin, FALSO_OPENCODE, { mode: 0o755 });
  const plugin = path.join(dir, 'plugin.js');
  fs.writeFileSync(plugin, '// falso\n');
  const perfil = path.join(dir, 'opencode.json');
  fs.writeFileSync(perfil, '{}\n');
  const auth = path.join(dir, 'auth.json');
  fs.writeFileSync(auth, JSON.stringify({ google: { type: 'api', key: CHAVE_PH } }), { mode: 0o600 });
  fs.chmodSync(auth, 0o600);
  const tati = path.join(dir, 'gemini-tati');
  fs.writeFileSync(tati, `${CHAVE_TATI}\n`);
  fs.chmodSync(tati, 0o600);
  return {
    dir,
    log: path.join(dir, 'log'),
    base: {
      PHATI_OPENCODE_BIN: bin,
      PHATI_GEMINI_PLUGIN: plugin,
      PHATI_GEMINI_PERFIL: perfil,
      PHATI_GEMINI_AUTH_ARQUIVO: auth,
      PHATI_GEMINI_TATI_ARQUIVO: tati,
      PHATI_SKIP_SYSTEMD_RUN: '1',
    },
    auth,
    tati,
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

test('ph feliz: usa só a chave do auth.json, status concluido, chave não impressa', () => {
  const amb = ambiente();
  const r = rodar(['ph', REPO, 'tarefa'], amb);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /status: concluido/);
  assert.equal(logDe(amb), 'chave:' + CHAVE_PH + '\naprov:\n');
  assert.doesNotMatch(r.stdout + r.stderr, new RegExp(CHAVE_PH));
});

test('tati feliz: usa só a chave do arquivo de segredo, nunca a do auth.json', () => {
  const amb = ambiente();
  const r = rodar(['tati', REPO, 'tarefa'], amb);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(logDe(amb), 'chave:' + CHAVE_TATI + '\naprov:\n');
  assert.doesNotMatch(r.stdout + r.stderr, new RegExp(CHAVE_TATI));
});

test('tati sem arquivo: status auth, opencode não é chamado (sem fallback para ph)', () => {
  const amb = ambiente();
  fs.rmSync(amb.tati);
  const r = rodar(['tati', REPO, 'tarefa'], amb);
  assert.equal(r.status, 4);
  assert.match(r.stdout, /status: auth/);
  assert.equal(motivoDe(r), 'credencial_tati_ausente');
  assert.equal(logDe(amb), null);
});

test('tati vazio ou com permissão 644: status auth, não chama o opencode', () => {
  const vazio = ambiente();
  fs.writeFileSync(vazio.tati, '');
  fs.chmodSync(vazio.tati, 0o600);
  const r1 = rodar(['tati', REPO, 'tarefa'], vazio);
  assert.equal(r1.status, 4);
  assert.equal(motivoDe(r1), 'credencial_tati_ausente');
  assert.equal(logDe(vazio), null);

  const aberto = ambiente();
  fs.chmodSync(aberto.tati, 0o644);
  const r2 = rodar(['tati', REPO, 'tarefa'], aberto);
  assert.equal(r2.status, 4);
  assert.equal(motivoDe(r2), 'credencial_tati_permissao');
  assert.equal(logDe(aberto), null);
});

test('ph sem entrada google no auth.json ou com permissão aberta: status auth', () => {
  const semGoogle = ambiente();
  fs.writeFileSync(semGoogle.auth, JSON.stringify({ deepseek: { type: 'api', key: 'x' } }));
  fs.chmodSync(semGoogle.auth, 0o600);
  const r1 = rodar(['ph', REPO, 'tarefa'], semGoogle);
  assert.equal(r1.status, 4);
  assert.equal(motivoDe(r1), 'autenticacao_invalida');
  assert.equal(logDe(semGoogle), null);

  const aberto = ambiente();
  fs.chmodSync(aberto.auth, 0o644);
  const r2 = rodar(['ph', REPO, 'tarefa'], aberto);
  assert.equal(r2.status, 4);
  assert.equal(logDe(aberto), null);
});

test('chave ausente ou inválida: entrada_invalida, sem chamar o opencode', () => {
  const amb = ambiente();
  for (const args of [[], ['xyz', REPO, 'tarefa'], ['deepseek', REPO, 'tarefa']]) {
    const r = rodar(args, amb);
    assert.equal(r.status, 2, JSON.stringify(args));
    assert.equal(motivoDe(r), 'chave_invalida', JSON.stringify(args));
  }
  assert.equal(logDe(amb), null);
});

test('aprovação --aprovado chega ao opencode; argumentos a mais ou a menos são recusados', () => {
  const amb = ambiente();
  const ok = rodar(['ph', '--aprovado', 'git status', REPO, 'tarefa'], amb);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(logDe(amb), 'chave:' + CHAVE_PH + '\naprov:git status\n');

  const falta = rodar(['ph', REPO], amb);
  assert.equal(falta.status, 2);
  assert.equal(motivoDe(falta), 'argumentos_invalidos');

  const aprovadoSemValor = rodar(['ph', '--aprovado'], amb);
  assert.equal(aprovadoSemValor.status, 2);
  assert.equal(motivoDe(aprovadoSemValor), 'aprovado_ausente');
});

test('diretório fora de /home/ubuntu é recusado', () => {
  const amb = ambiente();
  const r = rodar(['ph', '/tmp', 'tarefa'], amb);
  assert.equal(r.status, 2);
  assert.equal(motivoDe(r), 'diretorio_fora_da_raiz');
  assert.equal(logDe(amb), null);
});

test('cota esgotada vira status limite (código 7)', () => {
  const amb = ambiente();
  const r = rodar(['ph', REPO, 'tarefa'], amb, { FAKE_MODO: 'limite' });
  assert.equal(r.status, 7);
  assert.match(r.stdout, /status: limite/);
});

test('retry de cota (provider.rate-limit) corta o opencode e vira status limite sem esperar as horas', () => {
  const amb = ambiente();
  const inicio = Date.now();
  const r = rodar(['ph', REPO, 'tarefa'], amb, { FAKE_MODO: 'retry' });
  assert.equal(r.status, 7, r.stderr);
  assert.equal(motivoDe(r), 'limite_api');
  assert.ok(Date.now() - inicio < 60000, 'esperou o retry do opencode');
});

test('opencode travado passa do prazo e vira timeout (código 6)', () => {
  const amb = ambiente();
  const r = rodar(['ph', REPO, 'tarefa'], amb, { FAKE_MODO: 'travado', PHATI_GEMINI_PRAZO: '3' });
  assert.equal(r.status, 6, r.stderr);
  assert.equal(motivoDe(r), null);
  assert.match(r.stdout, /status: timeout/);
});

test('chamada aninhada do executor é recusada antes de qualquer credencial', () => {
  const amb = ambiente();
  const r = rodar(['ph', REPO, 'tarefa'], amb, { PHATI_EXECUTOR_ATIVO: '1' });
  assert.equal(r.status, 2);
  assert.equal(motivoDe(r), 'chamada_aninhada_do_executor');
  assert.equal(logDe(amb), null);
});
