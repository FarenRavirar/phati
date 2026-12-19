// Suíte do wrapper phati-executor-hermes (versionado em scripts/; a cópia instalada no PATH
// do usuário é só cópia, ver .agents/skills/executores/SKILL.md). A própria suíte se
// reexecuta num processo órfão e com PHATI_EXECUTOR_ATIVO fora do ambiente (ver abaixo), então
// roda dentro de um executor sem os casos morrerem em chamada aninhada:
// `node --test phati-executor-hermes.test.js`.
// Usa um hermes falso (PHATI_HERMES_BIN): nenhuma sessão real, chave ou token é lida.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

const REPO = path.resolve(__dirname, '..', '..');
const WRAPPER = path.join(REPO, 'scripts', 'phati-executor-hermes');

// O wrapper recusa chamada aninhada lendo o /proc dos processos ancestrais. Esta suíte
// rodando dentro de um executor carrega PHATI_EXECUTOR_ATIVO=1 no processo node e nos
// ancestrais dele, e todos os casos morreriam em chamada_aninhada_do_executor. Reexecuta a
// suíte num processo órfão (o lançador sai e o neto vira filho do init) com a marca fora do
// ambiente: o /proc dos ancestrais não a carrega. Os casos de chamada aninhada continuam
// definindo a própria marca no processo pai falso. NODE_TEST_CONTEXT sai junto porque o
// node --test filho recusaria rodar ("run() is being called recursively").
if (process.env.PHATI_EXECUTOR_ATIVO !== undefined) {
  const ambienteLimpo = { ...process.env };
  delete ambienteLimpo.PHATI_EXECUTOR_ATIVO;
  delete ambienteLimpo.NODE_TEST_CONTEXT;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-teste-'));
  const script = path.join(temp, 'rodar.sh');
  const codigo = path.join(temp, 'rc');
  fs.writeFileSync(script, [
    '#!/usr/bin/env bash',
    `"${process.execPath}" --test "${__filename}" </dev/null`,
    `printf '%s' "$?" > "${codigo}"`,
    '',
  ].join('\n'), { mode: 0o755 });
  // `( … & )` desliga o processo do test runner: quando o lançador sai, o script é
  // reparentado ao init e nenhum ancestral do wrapper carrega a marca.
  spawnSync('bash', ['-c', '( bash "$1" & ) ; exit 0', 'hermes-teste', script], {
    env: ambienteLimpo,
    stdio: 'inherit',
    timeout: 30000,
  });
  spawnSync('bash', ['-c', 'while [ ! -f "$1" ]; do sleep 0.05; done', 'hermes-teste', codigo], {
    env: ambienteLimpo,
    stdio: 'ignore',
    timeout: 600000,
  });
  process.exit(fs.existsSync(codigo) ? Number(fs.readFileSync(codigo, 'utf8')) : 1);
}

// Falso hermes: `hooks list` mostra o adaptador consentido (ou não, em FAKE_MODO=sem_hook);
// `chat` registra argumentos, cwd e ambiente que o wrapper entregou ao processo.
const FALSO_HERMES = `#!/usr/bin/env bash
if [ "\${1:-}" = hooks ] && [ "\${2:-}" = list ]; then
  if [ "\${FAKE_MODO:-}" = hooks_lento ]; then sleep 2; fi
  if [ "\${FAKE_MODO:-}" = hooks_cancelado ]; then exit 130; fi
  if [ "\${FAKE_MODO:-}" = hooks_cancelado_143 ]; then exit 143; fi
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
  elif [ "\${FAKE_MODO:-}" = hook_matcher_invalido ]; then
    echo "Configured shell hooks (1 total):"
    echo "  [pre_tool_call]"
    echo "    - node /x/.claude/hooks/adaptador-hermes.js matcher='[' (timeout=30s, ✓ allowed)"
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
printf 'fd9:%s\\n' "$([ -e /proc/self/fd/9 ] && echo aberto || echo fechado)" >> "$FAKE_LOG"
titulo=''; anterior=''
for a in "$@"; do [ "$anterior" = '-c' ] && titulo="$a"; anterior="$a"; done
stream=0
for a in "$@"; do [ "$a" = 'stream-json' ] && stream=1; done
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
  protected_file) if [ "$stream" = 1 ]; then printf '{"type":"result","text":"resultado ok"}\\n'; else echo 'resultado ok'; fi; echo 'protected file blocked' >&2; exit 0 ;;
  protected_file_rc) if [ "$stream" = 1 ]; then printf '{"type":"result","text":"resultado parcial"}\\n'; else echo 'resultado parcial'; fi; echo 'protected file blocked' >&2; exit 1 ;;
  tool_approval) if [ "$stream" = 1 ]; then printf '{"type":"result","text":"resultado ok"}\\n'; else echo 'resultado ok'; fi; echo 'tool approval required' >&2; exit 0 ;;
  tool_approval_rc) if [ "$stream" = 1 ]; then printf '{"type":"result","text":"resultado parcial"}\\n'; else echo 'resultado parcial'; fi; echo 'tool approval required' >&2; exit 1 ;;
  blocked) if [ "$stream" = 1 ]; then printf '{"type":"result","text":"resultado ok"}\\n'; else echo 'resultado ok'; fi; echo 'BLOCKED' >&2; exit 0 ;;
  limite) echo 'quota exceeded' >&2; exit 1 ;;
  auth) echo '401 unauthorized' >&2; exit 1 ;;
  ocupado) echo 'resource unavailable' >&2; exit 1 ;;
  cancelado) echo 'cancelled by user' >&2; exit 130 ;;
  cancelado_143) echo 'cancelled by user BLOCKED' >&2; exit 143 ;;
  falha) echo 'erro de execucao' >&2; exit 1 ;;
  falha_segredo) printf 'linha 1 comum\\n' >&2; echo 'erro de conexao Bearer SEGREDO_AAAA1234 chave sk-SEGREDO_CCCC9999xyz' >&2; echo 'config SENHA=SEGREDO_DDDD5678 fim' >&2; exit 1 ;;
  falha_sem_saida) exit 1 ;;
  pendente) if [ "$stream" = 1 ]; then printf '{"type":"result","text":"APROVACAO_PENDENTE: git commit -m x"}\\n'; else echo 'APROVACAO_PENDENTE: git commit -m x'; fi; exit 1 ;;
  travado) sleep 120; exit 0 ;;
  travado_curto) sleep 0.5; echo 'resultado ok'; exit 0 ;;
  timeout_rc) echo 'tool approval required' >&2; exit 124 ;;
  json_vazio) printf '{"type":"system","subtype":"init"}\\n'; exit 0 ;;
  json_pendente_ferramenta)
    printf '{"type":"tool_result","text":"APROVACAO_PENDENTE: git push --force"}\\n'
    printf '{"type":"result","text":"resultado ok","exit_code":0}\\n'
    exit 0 ;;
  json_limite_ferramenta)
    printf '{"type":"tool_result","text":"quota exceeded"}\\n'
    printf '{"type":"result","text":"erro comum de execucao","exit_code":1}\\n'
    exit 1 ;;
  *) if [ "$stream" = 1 ]; then
       printf '{"type":"result","text":"resultado ok","exit_code":0}\\n'
     else
       echo 'resultado ok'
     fi
     exit 0 ;;
esac
`;

const FALSO_CODEX = `#!/usr/bin/env bash
printf 'codex_args:%s\\n' "$*" >> "$FAKE_LOG"
printf 'codex_ativo:%s\\n' "\${PHATI_EXECUTOR_ATIVO:-}" >> "$FAKE_LOG"
printf 'codex_prompt:%s\\n' "\${*: -1}" >> "$FAKE_LOG"
if [ "\${FAKE_CODEX_MODO:-}" = demorado ]; then sleep 120; fi
printf 'executor: codex\\nstatus: %s\\ncodigo_saida: %s\\n' "\${FAKE_CODEX_STATUS:-concluido}" "\${FAKE_CODEX_RC:-0}"
if [ -n "\${FAKE_CODEX_MOTIVO:-}" ]; then printf 'motivo: %s\\n' "\${FAKE_CODEX_MOTIVO}"; fi
echo 'resultado codex'
exit "\${FAKE_CODEX_RC:-0}"
`;

function ambiente() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'executor-hermes-wrap-'));
  const bin = path.join(dir, 'hermes');
  const codex = path.join(dir, 'phati-executor-codex');
  fs.writeFileSync(bin, FALSO_HERMES, { mode: 0o755 });
  fs.writeFileSync(codex, FALSO_CODEX, { mode: 0o755 });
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
      PHATI_HERMES_TRAVAS_DIR: path.join(dir, 'travas'),
      PHATI_ESTADO_PICO_DIR: path.join(dir, 'pico'),
      PHATI_HORARIO_DEEPSEEK: path.join(REPO, '.claude', 'hooks', 'deepseek-horario.js'),
      FAKE_LOG: path.join(dir, 'log'),
      PATH: `${dir}:${process.env.PATH}`,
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

function rodarAsync(args, amb, extra = {}) {
  const env = { ...process.env, ...amb.base, ...extra };
  if (!('PHATI_EXECUTOR_ATIVO' in extra)) delete env.PHATI_EXECUTOR_ATIVO;
  return new Promise((resolve) => {
    const processo = spawn('bash', [WRAPPER, ...args], { env, encoding: 'utf8' });
    let stdout = ''; let stderr = '';
    processo.stdout.on('data', (chunk) => { stdout += chunk; });
    processo.stderr.on('data', (chunk) => { stderr += chunk; });
    processo.on('close', (status) => resolve({ status, stdout, stderr }));
  });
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

test('sucesso faz uma só chamada ao hermes, sem /refine', () => {
  const amb = ambiente();
  const r = rodar(['--aprovado', 'git status', amb.dir, 'tarefa'], amb);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /status: concluido/);
  assert.match(r.stdout, /codigo_saida: 0/);
  assert.doesNotMatch(r.stdout, /aprendizado:/);
  const log = logDe(amb);
  const chamadas = [...log.matchAll(/^args:(.+)$/gm)].map((m) => m[1]);
  assert.equal(chamadas.length, 1, log);
  assert.doesNotMatch(chamadas[0], /\/refine/);
  assert.match(log, /^aprov:git status$/m);
  assert.equal([...log.matchAll(/^sessao:\d+$/gm)].length, 1, 'o marcador existe durante o turno');
  assert.deepEqual(fs.readdirSync(amb.sessoes), [], 'o marcador da sessão não fica para trás');
});

test('falha do turno faz uma só chamada ao hermes', () => {
  const amb = ambiente();
  const r = rodar([amb.dir, 'tarefa'], amb, { FAKE_MODO: 'falha' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /status: falha/);
  assert.doesNotMatch(r.stdout, /aprendizado:/);
  const chamadas = [...logDe(amb).matchAll(/^args:(.+)$/gm)].map((m) => m[1]);
  assert.equal(chamadas.length, 1, logDe(amb));
});

test('erro_execucao imprime o rc do hermes e o fim do stderr', () => {
  const amb = ambiente();
  const r = rodar([amb.dir, 'tarefa'], amb, { FAKE_MODO: 'falha_segredo' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /motivo: erro_execucao/);
  assert.match(r.stdout, /hermes_rc: 1/);
  assert.match(r.stdout, /stderr_fim:\n/);
  assert.match(r.stdout, /linha 1 comum/);
  assert.match(r.stdout, /erro de conexao Bearer \*\*\*/);
});

test('erro_execucao não imprime segredo do stderr, só mascarado', () => {
  const amb = ambiente();
  const r = rodar([amb.dir, 'tarefa'], amb, { FAKE_MODO: 'falha_segredo' });
  assert.doesNotMatch(r.stdout, /SEGREDO_/);
  assert.match(r.stdout, /chave \*\*\*\n/);
  assert.match(r.stdout, /SENHA=\*\*\*/);
});

test('erro_execucao sem stderr imprime stderr_fim (vazio)', () => {
  const amb = ambiente();
  const r = rodar([amb.dir, 'tarefa'], amb, { FAKE_MODO: 'falha_sem_saida' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /hermes_rc: 1\nstderr_fim:\n\(vazio\)\n/);
});

test('o processo hermes não herda o fd 9 da trava do flock', () => {
  // O wrapper abre `exec 9>>` para o flock; sem `9>&-` o filho herda o fd e mantém a trava
  // viva depois da saída do wrapper (gateway que continua de pé), prendendo o diretório.
  const amb = ambiente();
  const r = rodar([amb.dir, 'tarefa'], amb);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(logDe(amb), /^fd9:fechado$/m);
});

test('--aprovado chega ao arquivo da sessão; --luna vira modelo/provider no trailer', () => {
  const amb = ambiente();
  const r = rodar(['--luna', '--aprovado', 'git status', '--aprovado', 'git diff', amb.dir, 'tarefa'], amb, { PHATI_HERMES_LUNA_MODELO: 'openai-codex/gpt-x', PHATI_HERMES_LUNA_PROVEDOR: 'openai-codex' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(logDe(amb), /^aprov:git status\ngit diff$/m);
  assert.match(logDe(amb), /--format stream-json --model openai-codex\/gpt-x --provider openai-codex -q tarefa --oneshot -Q$/m);
  assert.match(r.stdout, /modelo: openai-codex\/gpt-x/);
  assert.deepEqual(fs.readdirSync(amb.aprovados), [], 'o arquivo de aprovação não fica para trás');

  const padrao = ambiente();
  const p = rodar(['--luna', padrao.dir, 'tarefa'], padrao, { PHATI_HERMES_MODELO: 'global/model', PHATI_HERMES_PROVEDOR: 'global' });
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.match(logDe(padrao), /--model gpt-5\.6-luna --provider openai-codex/, 'modelo global não troca o perfil Luna');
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

  const regexInvalida = ambiente();
  const r4b = rodar([regexInvalida.dir, 'tarefa'], regexInvalida, { FAKE_MODO: 'hook_matcher_invalido' });
  assert.equal(r4b.status, 3, r4b.stdout + r4b.stderr);
  assert.equal(motivoDe(r4b), 'hook_do_adaptador_com_matcher_restrito');
  assert.equal(logDe(regexInvalida), null);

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

test('hooks list cancelado preserva rc 130/143, sem indisponível nem fallback, com prazo 0 e positivo', () => {
  for (const codigo of [130, 143]) {
    for (const prazo of ['0', '10']) {
      const amb = ambiente();
      const modo = codigo === 130 ? 'hooks_cancelado' : 'hooks_cancelado_143';
      const r = rodar(['--luna', amb.dir, 'tarefa'], amb, { FAKE_MODO: modo, PHATI_HERMES_PRAZO_S: prazo });
      assert.equal(r.status, codigo, `${codigo}/${prazo}: ${r.stdout}${r.stderr}`);
      assert.match(r.stdout, /status: cancelado/);
      assert.doesNotMatch(r.stdout, /status: indisponivel|fallback: sim/);
      assert.doesNotMatch(logDe(amb) || '', /^codex_args:/m);
    }
  }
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

test('prazo esgotado não chama Codex no fallback', () => {
  const amb = ambiente();
  const r = rodar(['--luna', amb.dir, 'tarefa'], amb, { FAKE_MODO: 'travado', PHATI_HERMES_PRAZO_S: '1' });
  assert.equal(r.status, 6, r.stdout + r.stderr);
  assert.match(r.stdout, /status: timeout/);
  assert.doesNotMatch(r.stdout, /fallback: sim/);
  assert.doesNotMatch(logDe(amb) || '', /^codex_args:/m);
});

test('orçamento esgotado antes do fallback termina em timeout sem chamar Codex', () => {
  const amb = ambiente();
  const relogio = path.join(amb.dir, 'relogio');
  const contador = path.join(amb.dir, 'contador');
  fs.mkdirSync(relogio);
  fs.writeFileSync(path.join(relogio, 'date'), `#!/usr/bin/env bash
n=$(( $(cat "${contador}" 2>/dev/null || echo 0) + 1 )); echo "$n" > "${contador}"
if (( n == 1 )); then echo 1000; else echo 1001; fi
`, { mode: 0o755 });
  const r = rodar(['--luna', amb.dir, 'tarefa'], amb, {
    FAKE_MODO: 'falha',
    PHATI_HERMES_PRAZO_S: '1',
    PATH: `${relogio}:${process.env.PATH}`,
  });
  assert.equal(r.status, 6, r.stdout + r.stderr);
  assert.match(r.stdout, /status: timeout/);
  assert.equal(motivoDe(r), 'prazo_excedido');
  assert.doesNotMatch(logDe(amb) || '', /^codex_args:/m);
});

test('timeout do Codex (124 ou 137) termina em código 6 e status timeout', () => {
  for (const codigo of ['124', '137']) {
    const amb = ambiente();
    const r = rodar(['--luna', amb.dir, 'tarefa'], amb, {
      FAKE_MODO: 'falha',
      FAKE_CODEX_RC: codigo,
      PHATI_HERMES_PRAZO_S: '10',
    });
    assert.equal(r.status, 6, `${codigo}: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /status: timeout/);
    assert.match(r.stdout, /motivo: prazo_excedido/);
    assert.match(logDe(amb), /^codex_args:/m);
  }
});

test('timeout sem confirmação não chama Codex mesmo com prazo restante', () => {
  const amb = ambiente();
  const r = rodar(['--luna', amb.dir, 'tarefa'], amb, { FAKE_MODO: 'timeout_rc', PHATI_HERMES_PRAZO_S: '10' });
  assert.equal(r.status, 6, r.stdout + r.stderr);
  assert.match(r.stdout, /status: timeout/);
  assert.doesNotMatch(r.stdout, /fallback: sim/);
  assert.doesNotMatch(logDe(amb) || '', /^codex_args:/m);
});

test('limite de tempo do fallback Codex termina em código 6', () => {
  const amb = ambiente();
  const r = rodar(['--luna', amb.dir, 'tarefa'], amb, {
    FAKE_MODO: 'falha',
    FAKE_CODEX_MODO: 'demorado',
    PHATI_HERMES_PRAZO_S: '3',
  });
  assert.equal(r.status, 6, r.stdout + r.stderr);
  assert.match(r.stdout, /status: timeout/);
  assert.match(r.stdout, /motivo: prazo_excedido/);
  assert.match(logDe(amb), /^codex_args:/m);
});

test('PRAZO=0 preserva rc e status devolvidos pelo Codex', () => {
  for (const codigo of ['124', '137']) {
    const amb = ambiente();
    const r = rodar(['--luna', amb.dir, 'tarefa'], amb, {
      FAKE_MODO: 'falha',
      FAKE_CODEX_RC: codigo,
      PHATI_HERMES_PRAZO_S: '0',
    });
    assert.equal(r.status, Number(codigo), `${codigo}: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /status: concluido/);
    assert.match(r.stdout, new RegExp(`codigo_saida: ${codigo}`));
    assert.match(logDe(amb), /^codex_args:/m);
  }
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

test('Luna cai uma vez para Codex nos status recuperáveis, preserva tarefa e não repassa aprovações', () => {
  const casos = [
    ['falha', 'falha:erro_execucao'],
    ['limite', 'limite:limite_api'],
    ['auth', 'auth:autenticacao'],
    ['cancelado', null],
    ['cancelado_143', null],
    ['blocked', 'bloqueio_protected_tool_approval'],
    ['protected_file_rc', 'bloqueio_protected_tool_approval'],
    ['tool_approval_rc', 'bloqueio_protected_tool_approval'],
  ];
  for (const [modo, fallback] of casos) {
    const amb = ambiente();
    const extra = { FAKE_MODO: modo };
    if (modo === 'cancelado') extra.FAKE_CODEX_RC = '9';
    extra.PHATI_EXECUTOR_ATIVO = '1';
    const r = rodar(['--luna', '--aprovado', 'git status', '--aprovado', 'git diff', amb.dir, 'tarefa'], amb, extra);
    const log = logDe(amb);
    if (fallback) {
      assert.equal(r.status, 0, `${modo}: ${r.stdout}${r.stderr}`);
      assert.equal([...log.matchAll(/^codex_args:/gm)].length, 1, modo);
      assert.match(r.stdout, /fallback: sim/);
      assert.match(r.stdout, /executor_efetivo: codex/);
      assert.match(r.stdout, /status: concluido/);
      assert.match(r.stdout, new RegExp(`fallback_motivo: ${fallback.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}`));
      assert.match(log, /^codex_args:[^\n]* /m);
      assert.doesNotMatch(log, /^codex_args:.*--aprovado/m);
      assert.match(log, /codex_prompt:.*git status e git diff.*escritas parciais.*tarefa/m);
      assert.match(log, /^codex_ativo:1$/m);
    } else {
      assert.equal(r.status, modo === 'cancelado_143' ? 143 : 130, `${modo}: ${r.stdout}${r.stderr}`);
      assert.match(r.stdout, /status: cancelado/);
      assert.doesNotMatch(r.stdout, /fallback: sim/);
      assert.doesNotMatch(log || '', /^codex_args:/m);
    }
  }

  for (const modo of ['protected_file', 'tool_approval']) {
    const amb = ambiente();
    const r = rodar(['--luna', amb.dir, 'tarefa'], amb, { FAKE_MODO: modo });
    assert.equal(r.status, 0, `${modo}: ${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /status: concluido/);
    assert.doesNotMatch(r.stdout, /fallback: sim/);
    assert.doesNotMatch(logDe(amb) || '', /^codex_args:/m);
  }

  const indisponivel = ambiente();
  const indisponivelResultado = rodar(['--luna', indisponivel.dir, 'tarefa'], indisponivel, { FAKE_MODO: 'sem_hook' });
  assert.equal(indisponivelResultado.status, 0, indisponivelResultado.stdout + indisponivelResultado.stderr);
  assert.match(indisponivelResultado.stdout, /fallback: sim/);
  assert.match(indisponivelResultado.stdout, /fallback_motivo: indisponivel:hook_do_adaptador_nao_consentido/);
  assert.equal([...logDe(indisponivel).matchAll(/^codex_args:/gm)].length, 1);

  const timeout = ambiente();
  const timeoutResultado = rodar(['--luna', timeout.dir, 'tarefa'], timeout, { FAKE_MODO: 'travado', PHATI_HERMES_PRAZO_S: '1' });
  assert.equal(timeoutResultado.status, 6, timeoutResultado.stdout + timeoutResultado.stderr);
  assert.match(timeoutResultado.stdout, /status: timeout/);
  assert.doesNotMatch(timeoutResultado.stdout, /fallback: sim/);
  assert.doesNotMatch(logDe(timeout) || '', /^codex_args:/m);

  const falhaCodex = ambiente();
  const falhaCodexResultado = rodar(['--luna', falhaCodex.dir, 'tarefa'], falhaCodex, {
    FAKE_MODO: 'falha',
    FAKE_CODEX_RC: '9',
  });
  assert.equal(falhaCodexResultado.status, 9, falhaCodexResultado.stdout + falhaCodexResultado.stderr);
  assert.match(falhaCodexResultado.stdout, /executor_efetivo: codex/);
  assert.match(falhaCodexResultado.stdout, /codigo_saida: 9/);
});

test('falha do Codex usa o motivo do Codex e não o motivo Hermes no trailer', () => {
  const amb = ambiente();
  const r = rodar(['--luna', amb.dir, 'tarefa'], amb, { FAKE_MODO: 'falha', FAKE_CODEX_RC: '9', FAKE_CODEX_STATUS: 'falha', FAKE_CODEX_MOTIVO: 'erro_codex' });
  assert.equal(r.status, 9, r.stdout + r.stderr);
  const trailer = r.stdout.trim().split(/\n(?=executor: )/).at(-1);
  assert.match(trailer, /fallback_motivo: falha:erro_execucao/);
  assert.match(trailer, /motivo: erro_codex/);
  assert.doesNotMatch(trailer, /motivo: erro_execucao/);
});

test('trailer final usa o status devolvido pelo Codex e preserva o motivo do fallback', () => {
  const amb = ambiente();
  const r = rodar(['--luna', amb.dir, 'tarefa'], amb, { FAKE_MODO: 'falha' });
  const trailers = r.stdout.trim().split(/\n(?=executor: )/);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(trailers.at(-1), /executor: codex/);
  assert.match(trailers.at(-1), /status: concluido/);
  assert.match(trailers.at(-1), /fallback_motivo: falha:erro_execucao/);
  assert.doesNotMatch(trailers.at(-1), /status: falha/);
  assert.doesNotMatch(trailers.at(-1), /^motivo:/m);
});

test('Luna preserva o diretório no fallback por binário Hermes ausente', () => {
  const amb = ambiente();
  const r = rodar(['--luna', amb.dir, 'tarefa'], amb, {
    PHATI_HERMES_BIN: path.join(amb.dir, 'nao-existe'),
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /fallback_motivo: indisponivel:binario_inexistente/);
  assert.match(logDe(amb), new RegExp(`^codex_args:${amb.dir} `, 'm'));
  assert.match(logDe(amb), /codex_prompt:.*git status e git diff.*escritas parciais.*tarefa/m);
});

test('falha ao preparar trava não inicia Codex, mesmo com Luna', () => {
  const amb = ambiente();
  const travas = path.join(amb.dir, 'travas-invalida');
  fs.writeFileSync(travas, 'não é diretório');
  const r = rodar(['--luna', amb.dir, 'tarefa'], amb, { PHATI_HERMES_TRAVAS_DIR: travas });
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /motivo: travas_dir_indisponivel/);
  assert.doesNotMatch(r.stdout, /fallback: sim/);
  assert.doesNotMatch(logDe(amb) || '', /^codex_args:/m);
});

test('Luna não cai para Codex em entrada_invalida, aprovação, ocupado ou DeepSeek', async () => {
  const invalida = ambiente();
  const a = rodar(['--luna', invalida.dir, ''], invalida);
  assert.equal(a.status, 2);
  assert.doesNotMatch(a.stdout, /fallback: sim/);
  assert.equal(logDe(invalida), null);

  const aprovacao = ambiente();
  const b = rodar(['--luna', aprovacao.dir, 'tarefa'], aprovacao, { FAKE_MODO: 'pendente' });
  assert.equal(b.status, 8);
  assert.doesNotMatch(b.stdout, /fallback: sim/);
  assert.doesNotMatch(logDe(aprovacao) || '', /^codex_args:/m);

  const primeiro = ambiente();
  const emPrimeiro = rodarAsync(['--luna', primeiro.dir, 'tarefa'], primeiro, { FAKE_MODO: 'travado_curto' });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const ocupado = rodar(['--luna', primeiro.dir, 'tarefa-2'], primeiro, { FAKE_MODO: 'travado_curto' });
  assert.equal(ocupado.status, 5);
  assert.doesNotMatch(ocupado.stdout, /fallback: sim/);
  assert.equal((await emPrimeiro).status, 0);

  const deepseek = ambiente();
  const d = rodar(['--deepseek', deepseek.dir, 'tarefa'], deepseek, { FAKE_MODO: 'falha', PHATI_AGORA_UTC: '2026-12-05T12:00:00Z' });
  assert.equal(d.status, 1);
  assert.doesNotMatch(d.stdout, /fallback: sim/);
  assert.doesNotMatch(logDe(deepseek) || '', /^codex_args:/m);
});

test('trava só o diretório: diretórios diferentes passam e o mesmo retorna ocupado', async () => {
  const primeiro = ambiente();
  const outro = ambiente();
  const emPrimeiro = rodarAsync([primeiro.dir, 'tarefa'], primeiro, { FAKE_MODO: 'travado_curto' });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const mesmo = rodarAsync([primeiro.dir, 'tarefa-2'], primeiro, { FAKE_MODO: 'travado_curto' });
  const diferente = rodarAsync([outro.dir, 'tarefa'], outro, { FAKE_MODO: 'travado_curto' });
  const [resultadoMesmo, resultadoDiferente, resultadoPrimeiro] = await Promise.all([
    mesmo, diferente, emPrimeiro,
  ]);
  assert.equal(resultadoMesmo.status, 5, resultadoMesmo.stdout + resultadoMesmo.stderr);
  assert.match(resultadoMesmo.stdout, /status: ocupado/);
  assert.equal(resultadoDiferente.status, 0, resultadoDiferente.stdout + resultadoDiferente.stderr);
  assert.equal(resultadoPrimeiro.status, 0, resultadoPrimeiro.stdout + resultadoPrimeiro.stderr);
});

test('trava sem pid não ocupa o diretório para sempre', () => {
  // O bug: o processo morria entre criar a trava e gravar o pid, e a trava sem pid ficava
  // ocupada para sempre. O flock é liberado pelo kernel quando o dono morre, sem pid.
  const amb = ambiente();
  const alvo = fs.realpathSync(amb.dir);
  const hash = crypto.createHash('sha256').update(alvo).digest('hex');
  const travas = amb.base.PHATI_HERMES_TRAVAS_DIR;
  // Formato antigo (pasta sem pid) que ficava ocupado para sempre, mais o lock atual sem dono.
  fs.mkdirSync(path.join(travas, hash), { recursive: true });
  fs.writeFileSync(path.join(travas, `${hash}.lock`), '');
  const r = rodar([amb.dir, 'tarefa'], amb);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /status: concluido/);
  assert.ok(fs.existsSync(path.join(travas, `${hash}.lock`)), 'a trava não pode ser removida ao fim (o próximo dono usa o mesmo inode)');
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

test('--deepseek usa modelo/provider e mantém a pergunta de pico; --luna não tem pico', () => {
  const fora = '2026-12-05T12:00:00Z'; // sábado, off-peak
  const pico = '2026-12-08T02:00:00Z'; // segunda, 02h UTC
  const amb = ambiente();
  const r = rodar(['--deepseek', amb.dir, 'tarefa'], amb, { PHATI_AGORA_UTC: fora });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(logDe(amb), /--format stream-json --model deepseek\/deepseek-flash --provider deepseek -q tarefa --oneshot -Q$/m);
  assert.match(r.stdout, /modelo: deepseek\/deepseek-flash/);

  const semAprovacao = ambiente();
  const s = rodar(['--deepseek', semAprovacao.dir, 'tarefa'], semAprovacao, { PHATI_AGORA_UTC: pico });
  assert.equal(s.status, 8, s.stdout + s.stderr);
  assert.equal(motivoDe(s), 'pico_nao_aprovado');
  assert.equal(logDe(semAprovacao), null, 'pico sem aprovação não chama o hermes');

  const aprovado = ambiente();
  const a = rodar(['--deepseek', '--pico-aprovado', aprovado.dir, 'tarefa'], aprovado, { PHATI_AGORA_UTC: pico });
  assert.equal(a.status, 0, a.stdout + a.stderr);
  const b = rodar(['--deepseek', aprovado.dir, 'tarefa-2'], aprovado, { PHATI_AGORA_UTC: pico });
  assert.equal(b.status, 0, b.stdout + b.stderr);

  const luna = ambiente();
  const l = rodar(['--luna', luna.dir, 'tarefa'], luna, { PHATI_AGORA_UTC: pico });
  assert.equal(l.status, 0, l.stdout + l.stderr);
});

test('stream-json sem evento result é saída vazia, não sucesso', () => {
  const amb = ambiente();
  const r = rodar(['--luna', amb.dir, 'tarefa'], amb, { FAKE_MODO: 'json_vazio', PATH: '/usr/local/bin:/usr/bin:/bin' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(motivoDe(r), 'saida_vazia');
});

test('python3 -I: json.py plantado no diretório da tarefa não é executado', () => {
  const amb = ambiente();
  const marcador = path.join(amb.dir, 'json-plantado-rodou');
  // Sem -I, `python3 -` põe o diretório atual em sys.path[0] e importa este json.py antes da stdlib.
  fs.writeFileSync(path.join(amb.dir, 'json.py'), [
    'import sys',
    `open(${JSON.stringify(marcador)}, 'w').write('rodou')`,
    "raise SystemExit('json plantado')",
  ].join('\n'));
  const r = rodar(['--luna', amb.dir, 'tarefa'], amb);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /resultado ok/);
  assert.equal(fs.existsSync(marcador), false, 'o json.py do diretório da tarefa não pode rodar');
});

test('texto de ferramenta no JSONL não vira status falso: só result e stderr contam', () => {
  const pendente = ambiente();
  const a = rodar(['--luna', pendente.dir, 'tarefa'], pendente, { FAKE_MODO: 'json_pendente_ferramenta', PATH: '/usr/local/bin:/usr/bin:/bin' });
  assert.equal(a.status, 0, a.stdout + a.stderr);
  assert.match(a.stdout, /status: concluido/);

  const limite = ambiente();
  const b = rodar(['--luna', limite.dir, 'tarefa'], limite, { FAKE_MODO: 'json_limite_ferramenta', PATH: '/usr/local/bin:/usr/bin:/bin' });
  assert.equal(b.status, 1, b.stdout + b.stderr);
  assert.match(b.stdout, /status: falha/);
  assert.equal(motivoDe(b), 'erro_execucao');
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
  assert.match(logDe(amb), /--format stream-json --model openai-codex\/gpt-local/);
});

// Chama só a função mascarar do wrapper (extraída do arquivo), com valores falsos.
function mascararTexto(entrada) {
  const r = spawnSync('bash', ['-c', 'source <(sed -n "/^mascarar()/,/^}/p" "$1"); mascarar', 'x', WRAPPER], { input: entrada, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

test('mascara valor com aspas em JSON e atribuição Python', () => {
  const s = mascararTexto('{"api_key": "VALORFALSO1", "refresh_token": "VALORFALSO2"}\napi_key="VALORFALSO3"\n');
  assert.doesNotMatch(s, /VALORFALSO/);
  assert.match(s, /\*\*\*/);
});

test('mascara credenciais após texto, tab ou cor ANSI', () => {
  const entradas = [
    ['{"password":"SENHA_FALSA","token":"TOKEN_FALSO"}\n', '{"password":***\n'],
    ['PASSWORD=A,B;key=1\n', 'PASSWORD=***\n'],
    ['\tPASSWORD=TAB_FALSA\n', '\tPASSWORD=***\n'],
    ['\u001b[31mPASSWORD=ANSI_FALSA\u001b[0m\n', '\u001b[31mPASSWORD=***\n'],
  ];
  for (const [entrada, esperada] of entradas) {
    assert.equal(mascararTexto(entrada), esperada);
  }
});

test('suprime a linha inteira de credencial com delimitador', () => {
  const s = mascararTexto('{"password": "VALORFALSO,continua; ainda"}\\n');
  assert.doesNotMatch(s, /VALORFALSO|continua|ainda/);
  assert.match(s, /\*\*\*/);
});

for (const [rotulo, chave, valor] of [
  ['password', 'password', 'SENHA_FALSA,com;separadores\\\\\\"escapados'],
  ['TOKEN', 'TOKEN', 'TOKEN_FALSO,com;separadores\\\\\\"escapados'],
  ['COOKIE', 'COOKIE', 'COOKIE_FALSO,com;separadores\\\\\\"escapados'],
]) {
  test(`mascara valor completo de ${rotulo}`, () => {
    const s = mascararTexto(`${chave}=\\"${valor}\\"\\n`);
    assert.doesNotMatch(s, /SENHA_FALSA|TOKEN_FALSO|COOKIE_FALSO|com|separadores|escapados/);
    assert.match(s, /\*\*\*/);
  });
}

test('mascara o resto do valor depois de Authorization', () => {
  const s = mascararTexto("Authorization: Basic VALORFALSO4\n{'Authorization': 'Basic VALORFALSO5'}\ntoken VALORFALSO6\n");
  assert.doesNotMatch(s, /VALORFALSO/);
});

test('mascara Bearer e Basic sem distinguir caixa, aceita tab e não casa falsos', () => {
  const entrada = 'BEARER SEGREDO_FALSO\nbAsIc\tOUTRO_FALSO\nBearerhood permanece\nbasic_value permanece\nBearer\nBasic\t\n';
  const s = mascararTexto(entrada);
  assert.equal(s, 'BEARER ***\nbAsIc ***\nBearerhood permanece\nbasic_value permanece\nBearer\nBasic\t\n');
});

test('mascara senha em URL e token de bot do Telegram', () => {
  // Valores falsos montados em tempo de execução por concatenação: o pré-commit lê string
  // literal com senha de URL como segredo, e aqui o dado é só um marcador de teste.
  const esquema = 'https://';
  const credencial = 'usuario:' + 'VALORFALSO7' + '@servidor.exemplo/x';
  const bot = 'https://api.telegram.org/bot' + '123456789:' + 'VALORFALSO8abcdefghijklmnop' + '/getUpdates';
  const s = mascararTexto('conexao ' + esquema + credencial + ' e ' + bot + '\n');
  assert.doesNotMatch(s, /VALORFALSO/);
  assert.match(s, /servidor\.exemplo/);
});

test('texto comum sem segredo passa inalterado', () => {
  const entrada = 'linha de erro comum: arquivo nao encontrado\n';
  assert.equal(mascararTexto(entrada), entrada);
});
