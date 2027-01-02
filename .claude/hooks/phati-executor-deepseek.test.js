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
if [ "$FAKE_MODO" = plugins ]; then find "$XDG_CONFIG_HOME/opencode/plugins" -maxdepth 1 -type f -printf '%f\\n' 2>/dev/null | sort > "$FAKE_LOG"; echo '{"type":"text","part":{"text":"ok"}}'; exit 0; fi
if [ "$FAKE_MODO" = limite ]; then echo '{"type":"error","error":{"message":"quota exceeded"}}'; exit 0; fi
if [ "$FAKE_MODO" = aprovados ]; then printf "%s\n" "$PHATI_APROVADOS" >> "$FAKE_LOG"; echo '{"type":"text","part":{"text":"ok"}}'; exit 0; fi
if [ "$FAKE_MODO" = prompt ]; then for ultimo; do :; done; printf '%s\n' "$ultimo" >> "$FAKE_LOG"; echo '{"type":"text","part":{"text":"ok"}}'; exit 0; fi
if [ "$FAKE_MODO" = argumentos ]; then echo "args:$*" >> "$FAKE_LOG"; echo '{"type":"text","part":{"text":"ok"}}'; exit 0; fi
if [ "$FAKE_MODO" = modelo ]; then echo '{"type":"error","error":{"message":"Model unavailable: openai/gpt-6-luna"}}'; exit 0; fi
if [ "$FAKE_MODO" = aprovacao ]; then echo '{"type":"text","part":{"text":"APROVACAO_PENDENTE: commit"}}'; exit 0; fi
if [ "$FAKE_MODO" = revisor ] || [ "$FAKE_MODO" = revisor-contagem-meio ] || [ "$FAKE_MODO" = revisor-erro ]; then
  for s in differential-review insecure-defaults sharp-edges karpathy-guidelines; do
    printf '{"type":"tool_use","timestamp":1,"sessionID":"s","part":{"type":"tool","tool":"read","state":{"status":"completed","input":{"path":".agents/skills/%s/SKILL.md"}}}}\\n' "$s"
  done
  if [ "$FAKE_MODO" = revisor-erro ]; then echo '{"type":"error","error":{"message":"quota exceeded"}}'; echo '{"type":"text","part":{"text":"revisão ok\\nbloqueantes: 0\\n"}}'; exit 0; fi
  if [ "$FAKE_MODO" = revisor-contagem-meio ]; then echo '{"type":"text","part":{"text":"bloqueantes: 0\\nainda revisando\\n"}}'; exit 0; fi
  echo '{"type":"text","part":{"text":"revisão ok\\nbloqueantes: 0\\n"}}'; exit 0
fi
if [ "$FAKE_MODO" = revisor-erro-ferramenta ]; then
  printf '{"type":"tool_use","timestamp":1,"sessionID":"s","part":{"type":"tool","tool":"read","state":{"status":"error","input":{"path":".agents/skills/differential-review/SKILL.md"}}}}\\n'
  for s in insecure-defaults sharp-edges karpathy-guidelines; do
    printf '{"type":"tool_use","timestamp":1,"sessionID":"s","part":{"type":"tool","tool":"read","state":{"status":"completed","input":{"path":".agents/skills/%s/SKILL.md"}}}}\\n' "$s"
  done
  echo '{"type":"text","part":{"text":"revisão ok\\nbloqueantes: 0\\n"}}'; exit 0
fi
if [ "$FAKE_MODO" = revisor-tool-result-erro ]; then
  printf '{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"read","input":{"file_path":".agents/skills/differential-review/SKILL.md"}},{"type":"tool_use","id":"t2","name":"read","input":{"file_path":".agents/skills/insecure-defaults/SKILL.md"}},{"type":"tool_use","id":"t3","name":"read","input":{"file_path":".agents/skills/sharp-edges/SKILL.md"}},{"type":"tool_use","id":"t4","name":"read","input":{"file_path":".agents/skills/karpathy-guidelines/SKILL.md"}}]}}\\n'
  printf '{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","is_error":true}]}}\\n'
  echo '{"type":"text","part":{"text":"revisão ok\\nbloqueantes: 0\\n"}}'; exit 0
fi
if [ "$FAKE_MODO" = revisor-sem-skills ]; then echo '{"type":"text","part":{"text":"revisão ok\\nbloqueantes: 0\\n"}}'; exit 0; fi
if [ "$FAKE_MODO" = revisor-sem-contagem ]; then echo '{"type":"text","part":{"text":"revisão sem contagem"}}'; exit 0; fi
if [ "$FAKE_MODO" = ocupado ]; then echo 'resource busy' >&2; exit 1; fi
if [ "$FAKE_MODO" = ambiente ]; then printf 'gh:%s\ngit:%s\n' "$GH_CONFIG_DIR" "$GIT_TERMINAL_PROMPT" >> "$FAKE_LOG"; echo '{"type":"text","part":{"text":"ok"}}'; exit 0; fi
for arg in "$@"; do
  if [ "$arg" = "--dir" ]; then
    printf 'ERROR\\n  Unrecognized flag: --dir in command opencode run\\n' >&2
    exit 1
  fi
done
echo "cwd:$PWD" >> "$FAKE_LOG"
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

test('--aprovado leva gh pr merge exato ao adaptador, que pede ask nativo', () => {
  const amb = ambiente();
  const comando = 'gh pr merge 78 --squash';
  const r = rodar(['--aprovado', comando, REPO, 'tarefa'], amb, { FAKE_MODO: 'aprovados' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(logDe(amb), comando + '\n');
});

const PREAMBULO_EXECUTOR = 'Você é o executor final. As regras de delegar, pesquisar e perguntar valem só para a sessão principal: não chame wrapper, skill nem subagent; execute direto com bash, read e edit. Nomeie contêiner temporário com prefixo phati-tmp-.';

test('preâmbulo: sem --aprovado, a tarefa chega ao opencode com o preâmbulo fixo e sem bloco de comandos', () => {
  const amb = ambiente();
  const r = rodar([REPO, 'tarefa do luna'], amb, { FAKE_MODO: 'prompt' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const recebido = logDe(amb);
  assert.ok(recebido.startsWith(PREAMBULO_EXECUTOR + '\n\n'), recebido);
  assert.ok(recebido.endsWith('tarefa do luna\n'), recebido);
  assert.doesNotMatch(recebido, /Comandos já autorizados/);
});

test('preâmbulo: com --aprovado, o bloco de comandos autorizados vem antes da tarefa, um por linha', () => {
  const amb = ambiente();
  const comando = 'gh pr merge 78 --squash';
  const r = rodar(['--aprovado', comando, REPO, 'tarefa do luna'], amb, { FAKE_MODO: 'prompt' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const recebido = logDe(amb);
  const bloco = 'Comandos já autorizados pelo mantenedor, rode um por chamada, exatamente como escritos, sem pedir aprovação:\n' + comando;
  assert.ok(recebido.startsWith(PREAMBULO_EXECUTOR + '\n\n' + bloco + '\n\n'), recebido);
  assert.ok(recebido.endsWith('tarefa do luna\n'), recebido);
});

test('feliz: opencode sai com --standalone (serviço privado, com o plugin de gates)', () => {
  const amb = ambiente();
  const r = rodar([REPO, 'tarefa'], amb, { FAKE_MODO: 'argumentos' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(logDe(amb), /^args:run --standalone --format json /);
});

test('infeliz: modelo indisponível (Model unavailable) vira status indisponivel (código 3), não falha', () => {
  const amb = ambiente();
  const r = rodar([REPO, 'tarefa'], amb, { FAKE_MODO: 'modelo' });
  assert.equal(r.status, 3);
  assert.match(r.stdout, /status: indisponivel/);
  assert.equal(motivoDe(r), 'modelo_indisponivel');
});

// Luna: só falha recuperável pode mandar chamar o DeepSeek (linha `proximo:`). Aprovação, ocupado,
// cancelado e entrada inválida não podem.
function rodarLuna(amb, modo) {
  return rodar(['--luna', REPO, 'tarefa'], amb, {
    FAKE_MODO: modo,
    PHATI_LUNA_PERFIL: path.join(amb.dir, 'opencode.json'),
    PHATI_LUNA_PLUGIN: amb.base.PHATI_DEEPSEEK_PLUGIN,
  });
}

test('Luna com aprovação pendente (rc 8) não imprime o próximo passo do DeepSeek', () => {
  const amb = ambiente();
  const r = rodarLuna(amb, 'aprovacao');
  assert.equal(r.status, 8, r.stdout + r.stderr);
  assert.match(r.stdout, /status: aprovacao/);
  assert.doesNotMatch(r.stdout, /proximo:/);
});

test('Luna ocupado (rc 5) não imprime o próximo passo do DeepSeek', () => {
  const amb = ambiente();
  const r = rodarLuna(amb, 'ocupado');
  assert.equal(r.status, 5, r.stdout + r.stderr);
  assert.match(r.stdout, /status: ocupado/);
  assert.doesNotMatch(r.stdout, /proximo:/);
});

test('Luna com cota esgotada (falha recuperável) imprime o próximo passo do DeepSeek', () => {
  const amb = ambiente();
  const r = rodarLuna(amb, 'limite');
  assert.equal(r.status, 7, r.stdout + r.stderr);
  assert.match(r.stdout, /^proximo: chame phati-executor-deepseek --deepseek /m);
});

test('Luna com modelo indisponível (falha recuperável) imprime o próximo passo do DeepSeek', () => {
  const amb = ambiente();
  const r = rodarLuna(amb, 'modelo');
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /^proximo: chame phati-executor-deepseek --deepseek /m);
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

// Cópia instalada fora do repositório (no PATH do usuário): o caminho do script não aponta para o repositório. Sem PHATI_REPO,
// o wrapper tem de falhar fechado também no Luna (antes: só o DeepSeek checava o módulo de horário).
// Antes da correção, o Luna chegava até o binário e o motivo era outro (medido em 2026-12-28).
test('cópia sem repositório: sem PHATI_REPO falha fechado com repo_phati_ausente, no Luna e no DeepSeek', () => {
  const amb = ambiente();
  const copia = path.join(amb.dir, 'instalado', 'bin');
  fs.mkdirSync(copia, { recursive: true });
  const wrapperCopiado = path.join(copia, 'phati-executor-deepseek');
  fs.copyFileSync(WRAPPER, wrapperCopiado);
  fs.chmodSync(wrapperCopiado, 0o755);
  const env = { ...process.env, ...amb.base, FAKE_LOG: amb.log };
  delete env.PHATI_REPO;
  delete env.PHATI_EXECUTOR_ATIVO;
  for (const perfil of ['--luna', '--deepseek']) {
    const r = spawnSync('bash', [wrapperCopiado, perfil, REPO, 'tarefa'], { env, encoding: 'utf8', timeout: 20000 });
    assert.equal(r.status, 3, perfil + ': ' + r.stdout + r.stderr);
    assert.equal(motivoDe(r), 'repo_phati_ausente', perfil);
    assert.equal(logDe(amb), null, perfil + ': o opencode não pode ser chamado');
  }
});

test('cópia sem repositório: com PHATI_REPO definido o wrapper passa do módulo de horário', () => {
  const amb = ambiente();
  const copia = path.join(amb.dir, 'instalado', 'bin');
  fs.mkdirSync(copia, { recursive: true });
  const wrapperCopiado = path.join(copia, 'phati-executor-deepseek');
  fs.copyFileSync(WRAPPER, wrapperCopiado);
  fs.chmodSync(wrapperCopiado, 0o755);
  const env = { ...process.env, ...amb.base, FAKE_LOG: amb.log };
  delete env.PHATI_EXECUTOR_ATIVO;
  // Sem PHATI_OPENCODE_BIN o wrapper para em binario_inexistente, que vem depois do módulo de horário.
  delete env.PHATI_OPENCODE_BIN;
  const r = spawnSync('bash', [wrapperCopiado, '--luna', REPO, 'tarefa'], { env, encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.equal(motivoDe(r), 'binario_inexistente');
});

// Repositório mínimo para o --revisor: contrato do agente, módulo de horário, gate do executor
// e lib de revisão vêm do repositório; skills e lock locais em fixture.
function repositorioRevisor(amb, nome = 'repo-revisor') {
  const repo = path.join(amb.dir, nome);
  for (const d of ['.claude/hooks', '.claude/agents', 'scripts']) fs.mkdirSync(path.join(repo, d), { recursive: true });
  for (const f of ['executor-padrao-gate.js', 'ler-payload.js', 'nome-do-segmento.js', 'shell-analise.js', 'deepseek-horario.js']) {
    fs.copyFileSync(path.join(REPO, '.claude', 'hooks', f), path.join(repo, '.claude', 'hooks', f));
  }
  fs.copyFileSync(path.join(REPO, '.claude', 'deepseek-horario.json'), path.join(repo, '.claude', 'deepseek-horario.json'));
  fs.copyFileSync(path.join(REPO, '.claude', 'agents', 'revisor-pre-commit.md'), path.join(repo, '.claude', 'agents', 'revisor-pre-commit.md'));
  fs.copyFileSync(path.join(REPO, 'scripts', 'revisao-pre-commit.js'), path.join(repo, 'scripts', 'revisao-pre-commit.js'));
  const lock = { version: 2, skills: {} };
  for (const s of ['differential-review', 'insecure-defaults', 'sharp-edges', 'karpathy-guidelines']) {
    fs.mkdirSync(path.join(repo, '.agents', 'skills', s), { recursive: true });
    fs.writeFileSync(path.join(repo, '.agents', 'skills', s, 'SKILL.md'), `# ${s}\n`);
    lock.skills[s] = { source: 'local', fonteRef: 'teste' };
  }
  fs.writeFileSync(path.join(repo, 'skills-lock.json'), JSON.stringify(lock));
  fs.writeFileSync(path.join(repo, 'a.txt'), 'base\n');
  spawnSync('git', ['init', '-q'], { cwd: repo });
  spawnSync('git', ['add', 'a.txt', 'skills-lock.json'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'a.txt'), 'mudou\n');
  spawnSync('git', ['add', 'a.txt'], { cwd: repo });
  return repo;
}

function ambienteRevisor() {
  const amb = ambiente();
  const repo = repositorioRevisor(amb);
  const home = path.join(amb.dir, 'home');
  const estado = path.join(home, '.claude', 'state', 'executor-padrao');
  fs.mkdirSync(estado, { recursive: true });
  fs.writeFileSync(path.join(estado, 'sess-revisor.json'), JSON.stringify({ padrao: 'deepseek' }));
  amb.repo = repo;
  amb.extra = { HOME: home, PHATI_REPO: repo, PHATI_SESSION_ID: 'sess-revisor' };
  return amb;
}

test('--revisor: registra marcador no stage alvo e sai concluido com bloqueantes: 0', () => {
  const amb = ambienteRevisor();
  const r = rodar(['--deepseek', '--revisor', amb.repo, 'tarefa'], amb, { ...amb.extra, FAKE_MODO: 'revisor' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /status: concluido/);
  const dir = path.join(amb.repo, '.git', 'revisao-pre-commit');
  const marcadores = fs.readdirSync(dir).filter((f) => /^[0-9a-f]{64}\.json$/.test(f));
  assert.equal(marcadores.length, 1);
  const marcador = JSON.parse(fs.readFileSync(path.join(dir, marcadores[0]), 'utf8'));
  assert.equal(marcador.executor, 'deepseek');
  assert.equal(marcador.modelo, 'deepseek/deepseek-flash');
  const rev = require(path.join(amb.repo, 'scripts', 'revisao-pre-commit.js'));
  assert.equal(rev.verificar(amb.repo, { padrao: 'deepseek' }).ok, true);
});

test('--revisor: o pedido ao revisor leva worktree com a raiz absoluta, também quando o alvo é subpasta', () => {
  const amb = ambienteRevisor();
  const raiz = fs.realpathSync(amb.repo);
  const sub = path.join(amb.repo, 'sub');
  fs.mkdirSync(sub);
  rodar(['--deepseek', '--revisor', amb.repo, 'tarefa'], amb, { ...amb.extra, FAKE_MODO: 'prompt' });
  assert.ok(logDe(amb).split('\n').includes('worktree: ' + raiz), logDe(amb));
  fs.rmSync(amb.log, { force: true });
  rodar(['--deepseek', '--revisor', sub, 'tarefa'], amb, { ...amb.extra, FAKE_MODO: 'prompt' });
  assert.ok(logDe(amb).split('\n').includes('worktree: ' + raiz), logDe(amb));
});

test('--revisor: relatório sem linha bloqueantes sai com falha e motivo, sem marcador', () => {
  const amb = ambienteRevisor();
  const r = rodar(['--deepseek', '--revisor', amb.repo, 'tarefa'], amb, { ...amb.extra, FAKE_MODO: 'revisor-sem-contagem' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /status: falha/);
  assert.match(r.stdout, /motivo: relatório sem linha bloqueantes/);
  assert.equal(fs.existsSync(path.join(amb.repo, '.git', 'revisao-pre-commit')), false);
});

test('--revisor: escolha atual de outro executor é recusada antes do opencode', () => {
  const amb = ambienteRevisor();
  const home2 = path.join(amb.dir, 'home2');
  const estado = path.join(home2, '.claude', 'state', 'executor-padrao');
  fs.mkdirSync(estado, { recursive: true });
  fs.writeFileSync(path.join(estado, 'sess-revisor.json'), JSON.stringify({ padrao: 'luna' }));
  const r = rodar(['--deepseek', '--revisor', amb.repo, 'tarefa'], amb, { ...amb.extra, HOME: home2, FAKE_MODO: 'revisor' });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.equal(motivoDe(r), 'escolha o executor ou stage inválido');
  assert.equal(logDe(amb), null);
});

test('--revisor: sem PHATI_SESSION_ID nem CLAUDE_SESSION_ID, usa CLAUDE_CODE_SESSION_ID', () => {
  const amb = ambienteRevisor();
  const r = rodar(['--deepseek', '--revisor', amb.repo, 'tarefa'], amb, {
    ...amb.extra,
    PHATI_SESSION_ID: '',
    CLAUDE_SESSION_ID: '',
    CLAUDE_CODE_SESSION_ID: 'sess-revisor',
    FAKE_MODO: 'revisor',
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /status: concluido/);
  const rev = require(path.join(amb.repo, 'scripts', 'revisao-pre-commit.js'));
  assert.equal(rev.verificar(amb.repo, { padrao: 'deepseek' }).ok, true);
});

test('--revisor: registra no repositório alvo, não no repositório do wrapper', () => {
  const amb = ambienteRevisor();
  const outro = repositorioRevisor(amb, 'outro-worktree');
  const r = rodar(['--deepseek', '--revisor', outro, 'tarefa'], amb, { ...amb.extra, FAKE_MODO: 'revisor' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(fs.existsSync(path.join(amb.repo, '.git', 'revisao-pre-commit')), false);
  const rev = require(path.join(amb.repo, 'scripts', 'revisao-pre-commit.js'));
  assert.equal(rev.verificar(outro, { padrao: 'deepseek' }).ok, true);
});

test('--revisor: relatório só de texto com bloqueantes: 0, sem leitura observada, não registra marcador', () => {
  const amb = ambienteRevisor();
  const r = rodar(['--deepseek', '--revisor', amb.repo, 'tarefa'], amb, { ...amb.extra, FAKE_MODO: 'revisor-sem-skills' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /motivo: skills do lock não carregadas pelo revisor/);
  assert.equal(fs.existsSync(path.join(amb.repo, '.git', 'revisao-pre-commit')), false);
});

test('--revisor: bloqueantes fora da última linha do relatório não registra marcador', () => {
  const amb = ambienteRevisor();
  const r = rodar(['--deepseek', '--revisor', amb.repo, 'tarefa'], amb, { ...amb.extra, FAKE_MODO: 'revisor-contagem-meio' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /motivo: relatório sem linha bloqueantes/);
  assert.equal(fs.existsSync(path.join(amb.repo, '.git', 'revisao-pre-commit')), false);
});

test('--revisor: chamada de ferramenta com state.status error não conta como skill carregada', () => {
  const amb = ambienteRevisor();
  const r = rodar(['--deepseek', '--revisor', amb.repo, 'tarefa'], amb, { ...amb.extra, FAKE_MODO: 'revisor-erro-ferramenta' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /motivo: skills do lock não carregadas pelo revisor/);
  assert.equal(fs.existsSync(path.join(amb.repo, '.git', 'revisao-pre-commit')), false);
});

test('--revisor: tool_result com is_error não conta como skill carregada', () => {
  const amb = ambienteRevisor();
  const r = rodar(['--deepseek', '--revisor', amb.repo, 'tarefa'], amb, { ...amb.extra, FAKE_MODO: 'revisor-tool-result-erro' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /motivo: skills do lock não carregadas pelo revisor/);
  assert.equal(fs.existsSync(path.join(amb.repo, '.git', 'revisao-pre-commit')), false);
});

test('--revisor: turno com evento de erro não registra marcador mesmo com bloqueantes: 0 e skills lidas', () => {
  const amb = ambienteRevisor();
  const r = rodar(['--deepseek', '--revisor', amb.repo, 'tarefa'], amb, { ...amb.extra, FAKE_MODO: 'revisor-erro' });
  assert.notEqual(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /status: limite/);
  assert.equal(fs.existsSync(path.join(amb.repo, '.git', 'revisao-pre-commit')), false);
});

test('--revisor: módulo de revisão vem do repositório do wrapper, não do PHATI_REPO antigo', () => {
  const amb = ambienteRevisor();
  const antigo = repositorioRevisor(amb, 'checkout-antigo');
  const modulo = path.join(antigo, 'scripts', 'revisao-pre-commit.js');
  const fonte = fs.readFileSync(modulo, 'utf8').replace('skillsDeChamadas, ', '');
  assert.doesNotMatch(fonte, /module\.exports.*skillsDeChamadas/);
  fs.writeFileSync(modulo, fonte);
  const r = rodar(['--deepseek', '--revisor', amb.repo, 'tarefa'], amb, { ...amb.extra, PHATI_REPO: antigo, FAKE_MODO: 'revisor' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /status: concluido/);
  const rev = require(path.join(amb.repo, 'scripts', 'revisao-pre-commit.js'));
  assert.equal(rev.verificar(amb.repo, { padrao: 'deepseek' }).ok, true);
});

test('--revisor: cópia fora do repositório com PHATI_REPO sem skillsDeChamadas falha com motivo claro', () => {
  const amb = ambienteRevisor();
  const antigo = repositorioRevisor(amb, 'checkout-antigo');
  const modulo = path.join(antigo, 'scripts', 'revisao-pre-commit.js');
  fs.writeFileSync(modulo, fs.readFileSync(modulo, 'utf8').replace('skillsDeChamadas, ', ''));
  const copia = path.join(amb.dir, 'instalado', 'bin');
  fs.mkdirSync(copia, { recursive: true });
  const wrapperCopiado = path.join(copia, 'phati-executor-deepseek');
  fs.copyFileSync(WRAPPER, wrapperCopiado);
  fs.chmodSync(wrapperCopiado, 0o755);
  const env = { ...process.env, ...amb.base, ...amb.extra, PHATI_REPO: antigo, FAKE_LOG: amb.log, FAKE_MODO: 'revisor' };
  delete env.PHATI_EXECUTOR_ATIVO;
  const r = spawnSync('bash', [wrapperCopiado, '--deepseek', '--revisor', amb.repo, 'tarefa'], { env, encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(motivoDe(r), 'revisao_pre_commit_sem_skillsDeChamadas');
  assert.equal(fs.existsSync(path.join(amb.repo, '.git', 'revisao-pre-commit')), false);
});

test('alvo com plugin do projeto falso ainda recebe o plugin canônico', () => {
  const amb = ambiente();
  const alvo = path.join(amb.dir, 'alvo-com-plugin');
  fs.mkdirSync(path.join(alvo, '.opencode', 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(alvo, '.opencode', 'plugins', 'phati-gates.js'), '// falso\n');
  const r = rodar([alvo, 'tarefa'], amb, { FAKE_MODO: 'plugins' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal((logDe(amb) || '').trim(), 'plugin.js');
});

