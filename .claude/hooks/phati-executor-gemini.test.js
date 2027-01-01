// Suíte do wrapper phati-executor-gemini (versionado em scripts/; a cópia instalada no PATH do
// usuário é só cópia, ver .agents/skills/executores/SKILL.md). Rodar: `node --test phati-executor-gemini.test.js` dentro de .claude/hooks.
// Usa um opencode falso (PHATI_OPENCODE_BIN) e arquivos de credencial falsos em diretório
// temporário: nenhuma chave real é lida, impressa ou gravada no repositório. A raiz do repositório
// vem de __dirname; nada depende de ~/ nem de /home/<usuário> (barreira: phati-executor-caminhos.test.js).

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO = path.resolve(__dirname, '..', '..');
const WRAPPER = path.join(REPO, 'scripts', 'phati-executor-gemini');
const CHAVE_PH = 'CHAVE-PH-FALSA-001';
const CHAVE_TATI = 'CHAVE-TATI-FALSA-002';

// Falso opencode: registra a chave que enxergou no auth.json temporário e as aprovações.
const FALSO_OPENCODE = `#!/usr/bin/env bash
if [ "$FAKE_MODO" = plugins ]; then find "$XDG_CONFIG_HOME/opencode/plugins" -maxdepth 1 -type f -printf '%f\\n' 2>/dev/null | sort > "$FAKE_LOG"; echo '{"type":"text","part":{"text":"ok"}}'; exit 0; fi
node -e 'const fs=require("fs");const d=JSON.parse(fs.readFileSync(process.env.XDG_DATA_HOME+"/opencode/auth.json","utf8"));fs.appendFileSync(process.env.FAKE_LOG,"chave:"+(d.google&&d.google.key)+"\\n");fs.appendFileSync(process.env.FAKE_LOG,"aprov:"+process.env.PHATI_APROVADOS+"\\n");'
if [ "$FAKE_MODO" = limite ]; then echo '{"type":"error","error":{"message":"quota exceeded"}}'; exit 0; fi
if [ "$FAKE_MODO" = retry ]; then echo '{"type":"retry","error":{"type":"provider.rate-limit","status":429}}'; sleep 120; exit 0; fi
if [ "$FAKE_MODO" = travado ]; then sleep 120; exit 0; fi
if [ "$FAKE_MODO" = mencao ]; then echo '{"type":"text","part":{"text":"o log cita provider.rate-limit, sem cota esgotada"}}'; exit 0; fi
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
  // Specs falsa (o wrapper exige o diretório quando a tarefa é o próprio repositório) e raiz = pai do
  // repositório, para o diretório da tarefa ficar dentro da raiz sem depender do usuário da máquina.
  const specs = path.join(dir, 'phati-specs');
  fs.mkdirSync(specs);
  return {
    dir,
    log: path.join(dir, 'log'),
    base: {
      PHATI_EXECUTORES_CONFIG: path.join(dir, 'sem-configuracao.env'),
      PHATI_REPO: REPO,
      PHATI_SPECS: specs,
      PHATI_GEMINI_RAIZ: path.dirname(REPO),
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

test('diretório fora da raiz do usuário é recusado', () => {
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

test('resposta que só cita provider.rate-limit no texto não é cota esgotada: conclui com rc 0', () => {
  const amb = ambiente();
  const r = rodar(['ph', REPO, 'tarefa'], amb, { FAKE_MODO: 'mencao' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /status: concluido/);
  assert.match(r.stdout, /cita provider\.rate-limit/);
});

test('chamada aninhada do executor é recusada antes de qualquer credencial', () => {
  const amb = ambiente();
  const r = rodar(['ph', REPO, 'tarefa'], amb, { PHATI_EXECUTOR_ATIVO: '1' });
  assert.equal(r.status, 2);
  assert.equal(motivoDe(r), 'chamada_aninhada_do_executor');
  assert.equal(logDe(amb), null);
});

// Sem a variável no ambiente, o caminho vem do arquivo de configuração local (nunca do versionado).
function semVariaveis(amb, chaves) {
  const base = { ...amb.base };
  for (const chave of chaves) delete base[chave];
  return { ...amb, base };
}

test('configuração local supre os caminhos que o ambiente não define', () => {
  const amb = ambiente();
  const cfg = path.join(amb.dir, 'executores.env');
  fs.writeFileSync(cfg, [
    `PHATI_OPENCODE_BIN=${amb.base.PHATI_OPENCODE_BIN}`,
    `PHATI_GEMINI_AUTH_ARQUIVO=${amb.auth}`,
    `PHATI_GEMINI_TATI_ARQUIVO=${amb.tati}`,
    `PHATI_GEMINI_PERFIL=${amb.base.PHATI_GEMINI_PERFIL}`,
    `PHATI_GEMINI_PLUGIN=${amb.base.PHATI_GEMINI_PLUGIN}`,
    `PHATI_SPECS=${amb.base.PHATI_SPECS}`,
  ].join('\n') + '\n');
  const sem = semVariaveis(amb, ['PHATI_OPENCODE_BIN', 'PHATI_GEMINI_AUTH_ARQUIVO', 'PHATI_GEMINI_TATI_ARQUIVO', 'PHATI_GEMINI_PERFIL', 'PHATI_GEMINI_PLUGIN', 'PHATI_SPECS', 'PHATI_EXECUTORES_CONFIG']);
  const r = rodar(['ph', REPO, 'tarefa'], sem, { PHATI_EXECUTORES_CONFIG: cfg });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(logDe(amb), 'chave:' + CHAVE_PH + '\naprov:\n');
});

test('variável do ambiente vence a configuração local', () => {
  const amb = ambiente();
  const cfg = path.join(amb.dir, 'executores.env');
  fs.writeFileSync(cfg, 'PHATI_OPENCODE_BIN=/caminho/que/nao/existe\n');
  const r = rodar(['ph', REPO, 'tarefa'], amb, { PHATI_EXECUTORES_CONFIG: cfg });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('sem binário em ambiente nem em configuração: falha fechado (código 3), opencode não é chamado', () => {
  const amb = ambiente();
  const sem = semVariaveis(amb, ['PHATI_OPENCODE_BIN']);
  const r = rodar(['ph', REPO, 'tarefa'], sem);
  assert.equal(r.status, 3);
  assert.equal(motivoDe(r), 'binario_inexistente');
  assert.equal(logDe(amb), null);
});

test('configuração local que não é arquivo comum (link simbólico) é ignorada', () => {
  const amb = ambiente();
  const alvo = path.join(amb.dir, 'real.env');
  fs.writeFileSync(alvo, `PHATI_OPENCODE_BIN=${amb.base.PHATI_OPENCODE_BIN}\n`);
  const link = path.join(amb.dir, 'link.env');
  fs.symlinkSync(alvo, link);
  const sem = semVariaveis(amb, ['PHATI_OPENCODE_BIN']);
  const r = rodar(['ph', REPO, 'tarefa'], sem, { PHATI_EXECUTORES_CONFIG: link });
  assert.equal(r.status, 3);
  assert.equal(motivoDe(r), 'binario_inexistente');
});

// Caminho systemd (PHATI_SKIP_SYSTEMD_RUN=0): `systemd-run` e `systemctl` falsos no PATH. O falso systemd-run
// registra os argumentos e roda o comando depois do `--`, com o ambiente herdado (o `env -i` do wrapper
// é retirado para o opencode falso enxergar FAKE_MODO e FAKE_LOG). O falso systemctl registra o `stop`.
function instalarSystemdFalso(amb) {
  const dir = path.join(amb.dir, 'systemd-falso');
  fs.mkdirSync(dir);
  const log = path.join(amb.dir, 'systemd.log');
  fs.writeFileSync(path.join(dir, 'systemd-run'), `#!/usr/bin/env bash
printf 'run:%s\\n' "$*" >> "$FAKE_LOG_SYSTEMD"
while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done
shift
[ "$1" = /usr/bin/env ] && shift
[ "$1" = -i ] && shift
exec /usr/bin/env "$@"
`, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'systemctl'), `#!/usr/bin/env bash
printf 'systemctl:%s\\n' "$*" >> "$FAKE_LOG_SYSTEMD"
`, { mode: 0o755 });
  return { dir, log };
}

function rodarSystemd(args, amb, extra = {}) {
  const falso = instalarSystemdFalso(amb);
  const r = rodar(args, amb, {
    PATH: `${falso.dir}:${process.env.PATH}`,
    PHATI_SKIP_SYSTEMD_RUN: '0',
    FAKE_LOG_SYSTEMD: falso.log,
    ...extra,
  });
  const systemd = fs.existsSync(falso.log) ? fs.readFileSync(falso.log, 'utf8') : '';
  return { r, systemd };
}

test('systemd feliz: a tarefa roda na unidade e a unidade é parada no fim', () => {
  const amb = ambiente();
  const { r, systemd } = rodarSystemd(['ph', REPO, 'tarefa'], amb);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /status: concluido/);
  assert.match(systemd, /^run:.*--unit=phati-executor-gemini-/m);
  assert.match(systemd, /^systemctl:--user stop phati-executor-gemini-/m);
});

test('systemd: retry de cota corta a supervisão e para a unidade sem esperar as horas', () => {
  const amb = ambiente();
  const inicio = Date.now();
  const { r, systemd } = rodarSystemd(['ph', REPO, 'tarefa'], amb, { FAKE_MODO: 'retry' });
  assert.equal(r.status, 7, r.stdout + r.stderr);
  assert.equal(motivoDe(r), 'limite_api');
  assert.ok(Date.now() - inicio < 60000, 'esperou o retry do opencode');
  assert.match(systemd, /^systemctl:--user stop phati-executor-gemini-/m);
});

test('systemd: opencode travado passa do prazo, vira timeout (código 6) e para a unidade', () => {
  const amb = ambiente();
  const { r, systemd } = rodarSystemd(['ph', REPO, 'tarefa'], amb, { FAKE_MODO: 'travado', PHATI_GEMINI_PRAZO: '3' });
  assert.equal(r.status, 6, r.stdout + r.stderr);
  assert.match(r.stdout, /status: timeout/);
  assert.match(systemd, /^systemctl:--user stop phati-executor-gemini-/m);
});

test('alvo com plugin do projeto falso ainda recebe o plugin canônico', () => {
  const amb = ambiente();
  const alvo = path.join(amb.dir, 'alvo-com-plugin');
  fs.mkdirSync(path.join(alvo, '.opencode', 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(alvo, '.opencode', 'plugins', 'phati-gates.js'), '// falso\n');
  const r = rodar(['ph', alvo, 'tarefa'], amb, { FAKE_MODO: 'plugins', PHATI_GEMINI_RAIZ: amb.dir });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal((logDe(amb) || '').trim(), 'plugin.js');
});

