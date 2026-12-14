// Suíte do wrapper phati-executor-hermes (versionado em scripts/; a cópia instalada no PATH
// do usuário é só cópia, ver .agents/skills/executores/SKILL.md). Rodar com ambiente limpo
// (a marca PHATI_EXECUTOR_ATIVO de um executor ancestral faz o wrapper recusar, como deve):
// `systemd-run --user --wait --collect --pipe --quiet node --test phati-executor-hermes.test.js`.
// Usa um hermes falso (PHATI_HERMES_BIN): nenhuma sessão real, chave ou token é lida.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO = path.resolve(__dirname, '..', '..');
const WRAPPER = path.join(REPO, 'scripts', 'phati-executor-hermes');

// Falso hermes: `hooks list` mostra o adaptador consentido (ou não, em FAKE_MODO=sem_hook);
// `chat` registra argumentos, cwd e ambiente que o wrapper entregou ao processo.
const FALSO_HERMES = `#!/usr/bin/env bash
if [ "\${1:-}" = hooks ] && [ "\${2:-}" = list ]; then
  if [ "\${FAKE_MODO:-}" = hooks_lento ]; then sleep 2; fi
  if [ "\${FAKE_MODO:-}" = sem_hook ]; then
    echo "Configured shell hooks (0 total):"
  elif [ "\${FAKE_MODO:-}" = hook_negado ]; then
    echo "Configured shell hooks (1 total):"
    echo "  [pre_tool_call]"
    echo "    - node /x/.claude/hooks/adaptador-hermes.js matcher='terminal' (timeout=30s, ✗ not allowed)"
  elif [ "\${FAKE_MODO:-}" = hook_negado_com_outro_permitido ]; then
    echo "Configured shell hooks (2 total):"
    echo "  [pre_tool_call]"
    echo "    - node /x/.claude/hooks/adaptador-hermes.js matcher='terminal' (timeout=30s, ✗ not allowed)"
    echo "    - node /x/.claude/hooks/outro.js (timeout=30s, ✓ allowed)"
  elif [ "\${FAKE_MODO:-}" = hook_matcher ]; then
    echo "Configured shell hooks (1 total):"
    echo "  [pre_tool_call]"
    echo "    - node /x/.claude/hooks/adaptador-hermes.js matcher='terminal' (timeout=30s, ✓ allowed)"
  elif [ "\${FAKE_MODO:-}" = hook_post_only ]; then
    echo "Configured shell hooks (1 total):"
    echo "  [post_tool_call]"
    echo "    - node /x/.claude/hooks/adaptador-hermes.js matcher='terminal|write_file|patch|read_file' (timeout=30s, ✓ allowed)"
  elif [ "\${FAKE_MODO:-}" = sem_cabecalho ]; then
    echo "Configured shell hooks (1 total):"
    echo "    - node /x/.claude/hooks/adaptador-hermes.js matcher='terminal|write_file|patch|read_file' (timeout=30s, ✓ allowed)"
  else
    echo "  [pre_tool_call]"
    echo "Configured shell hooks (1 total):"
    echo "    - node /x/.claude/hooks/adaptador-hermes.js matcher='terminal|write_file|patch|read_file' (timeout=30s, ✓ allowed)"
  fi
  exit 0
fi
printf 'cwd:%s\\n' "$PWD" >> "$FAKE_LOG"
printf 'args:%s\\n' "$*" >> "$FAKE_LOG"
printf 'ativo:%s\\n' "\${PHATI_EXECUTOR_ATIVO:-}" >> "$FAKE_LOG"
titulo=''; anterior=''
for a in "$@"; do [ "$anterior" = '-c' ] && titulo="$a"; anterior="$a"; done
if [ -n "$titulo" ] && [ -n "\${PHATI_HERMES_APROVADOS_DIR:-}" ] && [ -f "$PHATI_HERMES_APROVADOS_DIR/$titulo" ]; then
  printf 'aprov:%s\\n' "$(cat "$PHATI_HERMES_APROVADOS_DIR/$titulo")" >> "$FAKE_LOG"
else
  printf 'aprov:\\n' >> "$FAKE_LOG"
fi
if [ -n "$titulo" ] && [ -n "\${PHATI_HERMES_SESSOES_DIR:-}" ] && [ -f "$PHATI_HERMES_SESSOES_DIR/$titulo" ]; then
  printf 'sessao:%s\\n' "$(cat "$PHATI_HERMES_SESSOES_DIR/$titulo")" >> "$FAKE_LOG"
else
  printf 'sessao:\\n' >> "$FAKE_LOG"
fi
case "\${FAKE_MODO:-ok}" in
  vazio) exit 0 ;;
  limite) echo 'quota exceeded' >&2; exit 1 ;;
  auth) echo '401 unauthorized' >&2; exit 1 ;;
  ocupado) echo 'resource unavailable' >&2; exit 1 ;;
  falha) echo 'erro de execucao' >&2; exit 1 ;;
  pendente) echo 'APROVACAO_PENDENTE: git commit -m x'; exit 1 ;;
  travado) sleep 120; exit 0 ;;
  *) echo 'resultado ok'; exit 0 ;;
esac
`;

function ambiente() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'executor-hermes-wrap-'));
  const bin = path.join(dir, 'hermes');
  fs.writeFileSync(bin, FALSO_HERMES, { mode: 0o755 });
  return {
    dir,
    log: path.join(dir, 'log'),
    aprovados: path.join(dir, 'aprovados'),
    sessoes: path.join(dir, 'sessoes'),
    base: {
      PHATI_EXECUTORES_CONFIG: path.join(dir, 'sem-configuracao.env'),
      PHATI_HERMES_BIN: bin,
      PHATI_HERMES_APROVADOS_DIR: path.join(dir, 'aprovados'),
      PHATI_HERMES_SESSOES_DIR: path.join(dir, 'sessoes'),
      FAKE_LOG: path.join(dir, 'log'),
    },
  };
}

function rodar(args, amb, extra = {}) {
  const env = { ...process.env, ...amb.base, ...extra };
  if (!('PHATI_EXECUTOR_ATIVO' in extra)) delete env.PHATI_EXECUTOR_ATIVO;
  delete env.PHATI_APROVADOS;
  return spawnSync('bash', [WRAPPER, ...args], { env, encoding: 'utf8', timeout: 20000 });
}

function motivoDe(r) {
  const linha = r.stdout.split('\n').find((l) => l.startsWith('motivo: '));
  return linha ? linha.slice('motivo: '.length) : null;
}

function logDe(amb) {
  return fs.existsSync(amb.log) ? fs.readFileSync(amb.log, 'utf8') : null;
}

test('feliz: chama hermes chat -c phati-executor-<nonce> --create-if-missing -q --oneshot -Q no diretório dado', () => {
  const amb = ambiente();
  const r = rodar([amb.dir, 'tarefa'], amb);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /status: concluido/);
  assert.match(r.stdout, /executor: hermes/);
  assert.match(r.stdout, /modelo: padrao/);
  assert.match(r.stdout, /resultado ok/);
  const log = logDe(amb);
  assert.match(log, new RegExp(`^cwd:${amb.dir}$`, 'm'));
  assert.match(log, /^args:chat -c phati-executor-\d+-\d+ --create-if-missing -q tarefa --oneshot -Q$/m);
  assert.match(log, /^ativo:1$/m);
  // O marcador da sessão existe durante a chamada, com o pid do wrapper, e não fica para trás.
  assert.match(log, /^sessao:\d+$/m);
  assert.deepEqual(fs.readdirSync(amb.sessoes), [], 'o marcador da sessão não fica para trás');
});

test('--aprovado chega ao arquivo da sessão; modelo configurado vira -m no trailer', () => {
  const amb = ambiente();
  const r = rodar(['--aprovado', 'git status', '--aprovado', 'git diff', amb.dir, 'tarefa'], amb, { PHATI_HERMES_MODELO: 'openai-codex/gpt-x' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(logDe(amb), /^aprov:git status\ngit diff$/m);
  assert.match(logDe(amb), /--oneshot -Q -m openai-codex\/gpt-x$/m);
  assert.match(r.stdout, /modelo: openai-codex\/gpt-x/);
  assert.deepEqual(fs.readdirSync(amb.aprovados), [], 'o arquivo de aprovação não fica para trás');
});

test('argumentos inválidos, --aprovado sem valor e prazo inválido falham antes do hermes', () => {
  const amb = ambiente();
  for (const [args, motivo, extra] of [
    [[], 'argumentos_invalidos'],
    [[amb.dir], 'argumentos_invalidos'],
    [['--aprovado'], 'aprovado_ausente'],
    // Aprovação com quebra de linha viraria várias aprovações no arquivo da sessão.
    [['--aprovado', 'git status\ngit push --force', amb.dir, 'tarefa'], 'aprovado_invalido'],
    [['a', 'b', 'c'], 'argumentos_invalidos'],
    [[amb.dir, ''], 'tarefa_invalida'],
    [[amb.dir, 'tarefa'], 'prazo_invalido', { PHATI_HERMES_PRAZO_S: 'abc' }],
  ]) {
    const r = rodar(args, amb, extra);
    assert.equal(r.status, 2, JSON.stringify(args));
    assert.equal(motivoDe(r), motivo, JSON.stringify(args));
  }
  assert.equal(logDe(amb), null);
});

test('diretório inexistente e binário ausente falham fechado sem chamar o hermes', () => {
  const amb = ambiente();
  const semDir = rodar(['/nao/existe', 'tarefa'], amb);
  assert.equal(semDir.status, 2);
  assert.equal(motivoDe(semDir), 'diretorio_invalido');

  const semBin = rodar([amb.dir, 'tarefa'], amb, { PHATI_HERMES_BIN: path.join(amb.dir, 'nao-existe') });
  assert.equal(semBin.status, 3);
  assert.equal(motivoDe(semBin), 'binario_inexistente');
  assert.equal(logDe(amb), null);
});

test('hook do adaptador não consentido falha fechado: hermes não roda sem os hooks', () => {
  const semHook = ambiente();
  const r = rodar([semHook.dir, 'tarefa'], semHook, { FAKE_MODO: 'sem_hook' });
  assert.equal(r.status, 3);
  assert.equal(motivoDe(r), 'hook_do_adaptador_nao_consentido');
  assert.equal(logDe(semHook), null);

  const negado = ambiente();
  const r2 = rodar([negado.dir, 'tarefa'], negado, { FAKE_MODO: 'hook_negado' });
  assert.equal(r2.status, 3);
  assert.equal(motivoDe(r2), 'hook_do_adaptador_nao_consentido');
  assert.equal(logDe(negado), null);

  // Outro hook permitido não consente o adaptador: o status tem de estar na linha dele.
  const misto = ambiente();
  const r3 = rodar([misto.dir, 'tarefa'], misto, { FAKE_MODO: 'hook_negado_com_outro_permitido' });
  assert.equal(r3.status, 3, r3.stdout + r3.stderr);
  assert.equal(motivoDe(r3), 'hook_do_adaptador_nao_consentido');
  assert.equal(logDe(misto), null);

  // Matcher restrito consentido deixaria write_file/patch/read_file sem hook: falha fechado.
  const restrito = ambiente();
  const r4 = rodar([restrito.dir, 'tarefa'], restrito, { FAKE_MODO: 'hook_matcher' });
  assert.equal(r4.status, 3, r4.stdout + r4.stderr);
  assert.equal(motivoDe(r4), 'hook_do_adaptador_com_matcher_restrito');
  assert.equal(logDe(restrito), null);

  const pos = ambiente();
  const r5 = rodar([pos.dir, 'tarefa'], pos, { FAKE_MODO: 'hook_post_only' });
  assert.equal(r5.status, 3, r5.stdout + r5.stderr);
  assert.equal(motivoDe(r5), 'hook_do_adaptador_nao_consentido');
  assert.equal(logDe(pos), null);

  // Saída sem cabeçalho [pre_tool_call] não diz em qual evento o adaptador está: recusa.
  const semCabecalho = ambiente();
  const r6 = rodar([semCabecalho.dir, 'tarefa'], semCabecalho, { FAKE_MODO: 'sem_cabecalho' });
  assert.equal(r6.status, 3, r6.stdout + r6.stderr);
  assert.equal(motivoDe(r6), 'hook_do_adaptador_nao_consentido');
  assert.equal(logDe(semCabecalho), null);
});

test('prazo total esgotado depois do hooks list não roda o chat (código 6, determinístico)', () => {
  // Relógio falso no PATH: INICIO e o hooks list leem 1000; a checagem antes do chat lê 1005.
  // Assim o restante fica negativo sem depender de tempo real.
  const amb = ambiente();
  const relogio = path.join(amb.dir, 'relogio');
  fs.mkdirSync(relogio);
  const contador = path.join(amb.dir, 'contador');
  fs.writeFileSync(path.join(relogio, 'date'), `#!/usr/bin/env bash
if [[ "$*" == *%N* ]]; then echo 1000000000; exit 0; fi
n=$(( $(cat "${contador}" 2>/dev/null || echo 0) + 1 )); echo "$n" > "${contador}"
if (( n <= 2 )); then echo 1000; else echo 1005; fi
`, { mode: 0o755 });
  const r = rodar([amb.dir, 'tarefa'], amb, { PHATI_HERMES_PRAZO_S: '3', PATH: `${relogio}:${process.env.PATH}` });
  assert.equal(r.status, 6, r.stdout + r.stderr);
  assert.match(r.stdout, /status: timeout/);
  assert.equal(motivoDe(r), 'prazo_excedido');
  assert.equal(logDe(amb), null, 'chat não pode rodar com o prazo total esgotado');
});

test('status infelizes: limite, auth, ocupado, falha, timeout e saída vazia', () => {
  const casos = [
    ['limite', 7, 'limite_api', /status: limite/],
    ['auth', 4, 'autenticacao', /status: auth/],
    ['ocupado', 5, 'executor_ocupado', /status: ocupado/],
    ['falha', 1, 'erro_execucao', /status: falha/],
    ['vazio', 1, 'saida_vazia', /status: falha/],
  ];
  for (const [modo, codigo, motivo, esperado] of casos) {
    const amb = ambiente();
    const r = rodar([amb.dir, 'tarefa'], amb, { FAKE_MODO: modo });
    assert.equal(r.status, codigo, modo);
    assert.equal(motivoDe(r), motivo, modo);
    assert.match(r.stdout, esperado, modo);
  }
  const amb = ambiente();
  const lento = rodar([amb.dir, 'tarefa'], amb, { FAKE_MODO: 'travado', PHATI_HERMES_PRAZO_S: '2' });
  assert.equal(lento.status, 6);
  assert.match(lento.stdout, /status: timeout/);

  const octal = ambiente();
  const prazoOito = rodar([octal.dir, 'tarefa'], octal, { FAKE_MODO: 'travado', PHATI_HERMES_PRAZO_S: '08' });
  assert.equal(prazoOito.status, 6, prazoOito.stdout + prazoOito.stderr);
  assert.match(prazoOito.stdout, /status: timeout/);

  const hooksLentos = ambiente();
  const prazoTotal = rodar([hooksLentos.dir, 'tarefa'], hooksLentos, {
    FAKE_MODO: 'hooks_lento',
    PHATI_HERMES_PRAZO_S: '1',
  });
  assert.equal(prazoTotal.status, 6, prazoTotal.stdout + prazoTotal.stderr);
  assert.match(prazoTotal.stdout, /status: timeout/);
  assert.equal(logDe(hooksLentos), null, 'chat não roda depois de o prazo total acabar no hooks list');
});

test('aprovação pendente vira status aprovacao (código 8)', () => {
  const amb = ambiente();
  const r = rodar([amb.dir, 'tarefa'], amb, { FAKE_MODO: 'pendente' });
  assert.equal(r.status, 8);
  assert.match(r.stdout, /status: aprovacao/);
  assert.match(r.stdout, /aprovacao_pendente: git commit -m x/);
});

// Simula o processo pai que chamou o wrapper: uma cópia de /bin/sh com o nome dado
// (`opencode`, `claude`) e a marca PHATI_EXECUTOR_ATIVO no ambiente. O `/proc/<pid>/exe` do pai
// é a cópia, então a checagem de exe e argv do wrapper roda de verdade.
function rodarComPaiFalso(amb, nome, { comP = false } = {}) {
  const dir = fs.mkdtempSync(path.join(amb.dir, 'pai-'));
  const bin = path.join(dir, nome);
  fs.copyFileSync('/bin/sh', bin);
  fs.chmodSync(bin, 0o755);
  const comando = `bash ${JSON.stringify(WRAPPER)} ${JSON.stringify(amb.dir)} 'tarefa'`;
  const env = {
    ...process.env,
    ...amb.base,
    PATH: `${dir}:${process.env.PATH}`,
    PHATI_EXECUTOR_ATIVO: '1',
  };
  return spawnSync(bin, comP ? ['-p', '-c', comando] : ['-c', comando], { env, encoding: 'utf8', timeout: 20000 });
}

test('chamada aninhada do executor é recusada antes do hermes', () => {
  const amb = ambiente();
  const r = rodarComPaiFalso(amb, 'opencode');
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.equal(motivoDe(r), 'chamada_aninhada_do_executor');
  assert.equal(logDe(amb), null);
});

test('Claude interativo com a marca vazada passa; claude -p continua recusado', () => {
  const amb = ambiente();
  const interativo = rodarComPaiFalso(amb, 'claude');
  assert.equal(interativo.status, 0, interativo.stdout + interativo.stderr);
  assert.match(interativo.stdout, /status: concluido/);

  const amb2 = ambiente();
  const recursao = rodarComPaiFalso(amb2, 'claude', { comP: true });
  assert.equal(recursao.status, 2, recursao.stdout + recursao.stderr);
  assert.equal(motivoDe(recursao), 'chamada_aninhada_do_executor');
  assert.equal(logDe(amb2), null);
});

test('configuração local supre binário e modelo quando o ambiente não define', () => {
  const amb = ambiente();
  const cfg = path.join(amb.dir, 'executores.env');
  fs.writeFileSync(cfg, `PHATI_HERMES_BIN=${amb.base.PHATI_HERMES_BIN}\nPHATI_HERMES_MODELO=openai-codex/gpt-local\n`);
  const env = { ...process.env, PHATI_EXECUTORES_CONFIG: cfg, FAKE_LOG: amb.log };
  delete env.PHATI_HERMES_BIN;
  delete env.PHATI_HERMES_MODELO;
  delete env.PHATI_EXECUTOR_ATIVO;
  const r = spawnSync('bash', [WRAPPER, amb.dir, 'tarefa'], { env, encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /modelo: openai-codex\/gpt-local/);
});
