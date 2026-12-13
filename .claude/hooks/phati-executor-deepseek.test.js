// Suíte do wrapper phati-executor-deepseek (versionado em scripts/; a cópia instalada no PATH do
// usuário é só cópia, ver .agents/skills/executores/SKILL.md). Rodar: `node --test phati-executor-deepseek.test.js` dentro de .claude/hooks.
// Usa um opencode falso (PHATI_OPENCODE_BIN) e credencial falsa em diretório temporário:
// nenhuma chave real é lida, impressa ou gravada no repositório. A raiz do repositório vem de
// __dirname; nada depende de ~/ nem de /home/<usuário> (barreira: phati-executor-caminhos.test.js).

'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO = path.resolve(__dirname, '..', '..');
const WRAPPER = path.join(REPO, 'scripts', 'phati-executor-deepseek');
// Fora do pico DeepSeek (sábado, 12h UTC), medido com .claude/hooks/deepseek-horario.js (rc 1).
const FORA_DO_PICO = '2026-12-05T12:00:00Z';
// Pico DeepSeek (terça, 02h UTC), medido com .claude/hooks/deepseek-horario.js (rc 0).
const NO_PICO = '2026-12-08T02:00:00Z';

// Falso opencode que replica o `opencode run` v2.4.6 medido: `--dir` não existe e vira
// "Unrecognized flag" com rc 1, antes de qualquer gate ou chamada de API. Sem `--dir`,
// registra o diretório de trabalho (o wrapper deve entrar em alvo com cd).
const FALSO_OPENCODE = `#!/usr/bin/env bash
if [ "$FAKE_MODO" = limite ]; then echo '{"type":"error","error":{"message":"quota exceeded"}}'; exit 0; fi
if [ "$FAKE_MODO" = ambiente ]; then printf 'gh:%s\ngit:%s\n' "$GH_CONFIG_DIR" "$GIT_TERMINAL_PROMPT" >> "$FAKE_LOG"; echo '{"type":"text","part":{"text":"ok"}}'; exit 0; fi
for arg in "$@"; do
  if [ "$arg" = "--dir" ]; then
    printf 'ERROR\\n  Unrecognized flag: --dir in command opencode run\\n' >&2
    exit 1
  fi
done
echo "cwd:$PWD" >> "$FAKE_LOG"
printf '%s\n' "$*" > "$FAKE_LOG.args"
echo '{"type":"text","part":{"text":"ok"}}'
`;

// Falso que emite uma linha JSON por segundo durante ~5 s: produz saída além do prazo de 2 s usado nos testes.
const FALSO_PRODUZ = `#!/usr/bin/env bash
for i in 1 2 3 4; do echo '{"type":"text","part":{"text":"parte"}}'; sleep 1; done
echo '{"type":"text","part":{"text":"fim"}}'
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
  const plugin = path.join(dir, 'plugin.js');
  fs.writeFileSync(plugin, '// falso\n');
  const specs = path.join(dir, 'phati-specs');
  fs.mkdirSync(specs);
  const parado = path.join(dir, 'opencode-parado');
  fs.writeFileSync(parado, '#!/usr/bin/env bash\nsleep 30\n', { mode: 0o755 });
  const produz = path.join(dir, 'opencode-produz');
  fs.writeFileSync(produz, FALSO_PRODUZ, { mode: 0o755 });
  return {
    dir,
    parado,
    produz,
    log: path.join(dir, 'log'),
    base: {
      PHATI_EXECUTORES_CONFIG: path.join(dir, 'sem-configuracao.env'),
      PHATI_REPO: REPO,
      PHATI_SPECS: specs,
      PHATI_DEEPSEEK_PLUGIN: plugin,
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

// Regressão (2026-12-13): sem --standalone, `opencode run` usa o serviço de fundo já aberto, que
// ignora o perfil e o plugin deste wrapper. Barreira: esta asserção (o falso grava os argumentos).
test('feliz: o opencode roda com --standalone, para usar o perfil e o plugin deste wrapper', () => {
  const amb = ambiente();
  const r = rodar([REPO, 'tarefa'], amb);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(fs.readFileSync(amb.log + '.args', 'utf8'), /^--standalone run --format json /);
});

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

test('feliz: GH_CONFIG_DIR e GIT_TERMINAL_PROMPT=0 chegam ao opencode como variáveis separadas', () => {
  const amb = ambiente();
  // GIT_TERMINAL_PROMPT=1 no pai: o wrapper tem de sobrescrever para 0 no filho.
  const r = rodar([REPO, 'tarefa'], amb, { FAKE_MODO: 'ambiente', PHATI_GH_CONFIG_DIR: '/cfg/gh-falso', GIT_TERMINAL_PROMPT: '1' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(logDe(amb), 'gh:/cfg/gh-falso\ngit:0\n');
});

test('configuração local supre o binário e o plugin; sem eles, falha fechado (código 3)', () => {
  const amb = ambiente();
  const cfg = path.join(amb.dir, 'executores.env');
  fs.writeFileSync(cfg, `PHATI_OPENCODE_BIN=${amb.base.PHATI_OPENCODE_BIN}\nPHATI_DEEPSEEK_PLUGIN=${amb.base.PHATI_DEEPSEEK_PLUGIN}\n`);
  const sem = { ...amb, base: { ...amb.base } };
  delete sem.base.PHATI_OPENCODE_BIN;
  delete sem.base.PHATI_DEEPSEEK_PLUGIN;
  const ok = rodar([REPO, 'tarefa'], sem, { PHATI_EXECUTORES_CONFIG: cfg });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(logDe(amb), 'cwd:' + REPO + '\n');

  const semNada = rodar([REPO, 'tarefa'], sem);
  assert.equal(semNada.status, 3);
  assert.equal(motivoDe(semNada), 'binario_inexistente');
});

// Caminho systemd (PHATI_SKIP_SYSTEMD_RUN=0): `systemd-run` falso no PATH. Ele registra os argumentos e roda o comando depois
// do `--`, sem o `env -i` do wrapper (para o opencode falso enxergar FAKE_LOG). Não prova o PrivateTmp do systemd real: prova
// que o wrapper pede a exposição do TEMP_DIR (config, plugin, XDG) e mantém o AUTH só de leitura.
function systemdFalso(amb) {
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
  return { dir, log };
}

test('systemd: a unidade recebe o TEMP_DIR (config, plugin e XDG) e o AUTH só de leitura', () => {
  const amb = ambiente();
  const falso = systemdFalso(amb);
  const r = rodar([REPO, 'tarefa'], amb, {
    PATH: `${falso.dir}:${process.env.PATH}`,
    PHATI_SKIP_SYSTEMD_RUN: '0',
    FAKE_LOG_SYSTEMD: falso.log,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const systemd = fs.readFileSync(falso.log, 'utf8');
  const temp = systemd.match(/--property=BindPaths=(\S*\/phati-executor-deepseek\.[A-Za-z0-9]+)(?=\s)/);
  assert.ok(temp, 'a unidade não recebe o TEMP_DIR com escrita: ' + systemd);
  assert.match(systemd, new RegExp(`--property=BindReadOnlyPaths=${amb.auth.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:${temp[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/data/opencode/auth\\.json`));
});

// Corte por parada (prazo de 2 s). Os dois caminhos passam pelo mesmo vigia; o systemd usa o falso acima.
const PRAZO_TESTE = { PHATI_DEEPSEEK_PRAZO_SEM_SAIDA_S: '2' };

function rodarCaminho(caminho, amb, extra) {
  if (caminho === 'direto') return rodar([REPO, 'tarefa'], amb, extra);
  const falso = systemdFalso(amb);
  return rodar([REPO, 'tarefa'], amb, {
    ...extra,
    PATH: `${falso.dir}:${process.env.PATH}`,
    PHATI_SKIP_SYSTEMD_RUN: '0',
    FAKE_LOG_SYSTEMD: falso.log,
  });
}

for (const caminho of ['direto', 'systemd']) {
  test(`corte por parada (${caminho}): opencode parado sai com status timeout e código 6`, () => {
    const amb = ambiente();
    const inicio = Date.now();
    const r = rodarCaminho(caminho, amb, { ...PRAZO_TESTE, PHATI_OPENCODE_BIN: amb.parado });
    assert.equal(r.status, 6, r.stdout + r.stderr);
    assert.match(r.stdout, /status: timeout/);
    assert.equal(motivoDe(r), 'sem_saida_2s');
    // O corte acontece perto do prazo, não pelo timeout de 20 s do teste.
    assert.ok(Date.now() - inicio < 15000, 'o corte não encerrou a execução parada');
  });

  test(`corte por parada (${caminho}): processo que continua produzindo além do prazo não é cortado`, () => {
    const amb = ambiente();
    const r = rodarCaminho(caminho, amb, { ...PRAZO_TESTE, PHATI_OPENCODE_BIN: amb.produz });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /status: concluido/);
    assert.match(r.stdout, /fim/, r.stdout + '\nstderr: ' + r.stderr);
  });
}

test('corte por parada: prazo zero, negativo ou não numérico é recusado antes do opencode (não há como desligar)', () => {
  for (const valor of ['0', '-5', 'abc', '1.5', '99999999']) {
    const amb = ambiente();
    const r = rodar([REPO, 'tarefa'], amb, { PHATI_DEEPSEEK_PRAZO_SEM_SAIDA_S: valor });
    assert.equal(r.status, 2, valor + ': ' + r.stdout + r.stderr);
    assert.equal(motivoDe(r), 'prazo_sem_saida_invalido', valor);
    assert.equal(logDe(amb), null, valor);
  }
});
