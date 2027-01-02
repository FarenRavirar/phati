// Suíte do delegar-executor-gate. Rodar: `npm run testes:node -- --filter=@phati/hooks-claude`.
//
// Um gate sem teste ou nega demais (e é desligado na primeira vez que atrapalha) ou
// não nega nada. Por isso a suíte cobre os dois lados, a entrada malformada e o
// caminho ponta a ponta pelo stdin, que é o que o Claude Code de fato executa.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { decidir, bashPermitido, ehWrapperUnico } = require('./delegar-executor-gate.js');

const HOOK = path.join(__dirname, 'delegar-executor-gate.js');
// Raiz sintética do projeto: a regra não depende do disco real.
const RAIZ = path.resolve('/projeto');
const sessaoPrincipal = (tool_name, tool_input) => ({ tool_name, tool_input, cwd: RAIZ });
const dentroDeSubagente = (entrada) => ({ ...entrada, agent_id: 'phati-executor-deepseek' });
const arq = (...partes) => path.join(RAIZ, ...partes);
const bash = (command) => sessaoPrincipal('Bash', { command });

// --- Edit/Write/NotebookEdit: qualquer arquivo do repositório é negado -------

test('sessão principal + Edit em servidor/ é negada e manda ao executor', () => {
  const motivo = decidir(sessaoPrincipal('Edit', { file_path: arq('servidor', 'comum', 'x.py') }), RAIZ);
  assert.ok(motivo, 'deveria negar');
  assert.match(motivo, /executor/);
  assert.match(motivo, /phati-executor-deepseek --luna/);
  assert.match(motivo, /phati-executor-hermes --deepseek/);
  assert.doesNotMatch(motivo, /phati-executor-codex/,
    'a mensagem não manda usar o Codex direto, que é só fallback autorizado');
});

test('sessão principal + Write em navegador/ e scripts/ é negada', () => {
  assert.ok(decidir(sessaoPrincipal('Write', { file_path: arq('navegador', 'app.ts') }), RAIZ));
  assert.ok(decidir(sessaoPrincipal('Edit', { file_path: arq('scripts', 'build.sh') }), RAIZ));
});

test('qualquer arquivo do repositório é negado, não só código', () => {
  for (const alvo of [
    arq('servidor', 'README.md'),
    arq('specs', '005', 'tasks.md'),
    arq('.specify', 'memory', 'x.md'),
    arq('sessoes', 'a.json'),
    arq('docs', 'a.yaml'),
    arq('.claude', 'settings.json'),
    arq('.claude', 'hooks', 'x.js'),
    arq('.agents', 'skills', 'x', 'SKILL.md'),
  ]) {
    assert.ok(decidir(sessaoPrincipal('Edit', { file_path: alvo }), RAIZ), `deveria negar ${alvo}`);
  }
});

test('NotebookEdit em arquivo do repositório é negado', () => {
  const entrada = sessaoPrincipal('NotebookEdit', { notebook_path: arq('servidor', 'a.ipynb') });
  assert.ok(decidir(entrada, RAIZ));
});

test('scratchpad /tmp/claude-* passa para Edit/Write/NotebookEdit', () => {
  assert.equal(decidir(sessaoPrincipal('Edit', { file_path: '/tmp/claude-abc/x.py' }), RAIZ), null);
  assert.equal(decidir(sessaoPrincipal('Write', { file_path: '/tmp/claude-abc/notas.md' }), RAIZ), null);
  assert.equal(decidir(sessaoPrincipal('NotebookEdit', { notebook_path: '/tmp/claude-abc/a.ipynb' }), RAIZ), null);
});

test('subagente (agent_id presente) escreve no repositório: passa', () => {
  const entrada = dentroDeSubagente(sessaoPrincipal('Edit', { file_path: arq('servidor', 'comum', 'x.py') }));
  assert.equal(decidir(entrada, RAIZ), null);
});

test('executor do adaptador (marca de ambiente) edita, commita e dá push: passa', () => {
  const anterior = process.env.PHATI_EXECUTOR_ADAPTADOR;
  process.env.PHATI_EXECUTOR_ADAPTADOR = '1';
  try {
    assert.equal(decidir(sessaoPrincipal('Edit', { file_path: arq('servidor', 'comum', 'x.py') }), RAIZ), null);
    assert.equal(decidir(bash('git commit -m x'), RAIZ), null);
    assert.equal(decidir(bash('git push -u origin feat/x'), RAIZ), null);
    assert.equal(decidir(bash('bash /tmp/opencode/run-commit.sh'), RAIZ), null);
  } finally {
    if (anterior === undefined) delete process.env.PHATI_EXECUTOR_ADAPTADOR;
    else process.env.PHATI_EXECUTOR_ADAPTADOR = anterior;
  }
});

test('a marca do executor não é forjável por comando nem por campo do payload', () => {
  delete process.env.PHATI_EXECUTOR_ADAPTADOR;
  // Variável inline no comando não muda o ambiente do processo do hook.
  assert.ok(decidir(bash('PHATI_EXECUTOR_ADAPTADOR=1 git commit -m x'), RAIZ));
  assert.ok(decidir(bash('PHATI_EXECUTOR_ADAPTADOR=1 npm test'), RAIZ));
  // Campo no payload do agente também não vira marca de ambiente.
  const forjado = { ...bash('npm test'), PHATI_EXECUTOR_ADAPTADOR: '1', __phatiExecutor: true };
  assert.ok(decidir(forjado, RAIZ));
});

test('ferramenta fora de Edit/Write/NotebookEdit/Bash passa', () => {
  assert.equal(decidir(sessaoPrincipal('Read', { file_path: arq('servidor', 'x.py') }), RAIZ), null);
});

// --- Bash: negados -----------------------------------------------------------

test('Bash fora da lista é negado: testes, sed, branch, commit e push', () => {
  for (const comando of [
    'npm run testes',
    'npm test',
    'pytest servidor/',
    'node --test .claude/hooks/x.test.js',
    'rtk node --test .claude/hooks/x.test.js',
    "sed -i 's/a/b/' servidor/x.py",
    'git switch -c feat/x',
    'git checkout -b feat/x',
    'rm -rf /tmp/x',
    'docker exec phati-app-1 sh',
  ]) {
    assert.ok(decidir(bash(comando), RAIZ), `deveria negar: ${comando}`);
  }
});

test('sessão principal roda git commit/push e gh pr comment/merge como comando simples (feliz)', () => {
  for (const comando of [
    'git commit -m x',
    'rtk git commit -F /tmp/claude-msg.txt',
    'rtk git push -u origin feat/x',
    'gh pr comment 12 --body "obrigado"',
    'rtk gh pr merge 12 --squash',
  ]) {
    assert.equal(decidir(bash(comando), RAIZ), null, `deveria passar: ${comando}`);
  }
});

test('sessão principal: encadeado, com prefixo de variável ou com substituição segue negado (infeliz)', () => {
  for (const comando of [
    'git commit -m x && npm test',
    'git commit -m x; rm -rf /tmp/x',
    'git push origin feat/x | tee log',
    'git commit -m x > log',
    'PHATI_EXECUTOR_ADAPTADOR=1 git commit -m x',
    'git commit -m "$(cat msg)"',
    'gh pr view 12',
    'gh pr merge 12 && npm test',
  ]) {
    assert.ok(decidir(bash(comando), RAIZ), `deveria negar: ${comando}`);
  }
});

test('redirecionamento para arquivo é negado', () => {
  assert.ok(decidir(bash('echo > arquivo'), RAIZ));
  assert.ok(decidir(bash('cat arquivo > copia'), RAIZ));
  assert.ok(decidir(bash('ls 2>&1'), RAIZ));
  assert.ok(decidir(bash('npm test > /dev/null'), RAIZ));
});

test('substituição de comando executável é negada', () => {
  assert.ok(decidir(bash('cat $(ls)'), RAIZ));
  assert.ok(decidir(bash('cat `ls`'), RAIZ));
  assert.ok(decidir(bash('rg "$(git status)"'), RAIZ));
});

test('encadear comando fora da lista é negado', () => {
  assert.ok(decidir(bash('ls && npm test'), RAIZ));
  assert.ok(decidir(bash('ls; rm -rf /tmp/x'), RAIZ));
  assert.ok(decidir(bash('git status && pytest'), RAIZ));
});

test('shell por -c é negado, inclusive com env e nome dinâmico', () => {
  assert.ok(decidir(bash("bash -c 'ls'"), RAIZ));
  assert.ok(decidir(bash("sh -c 'git status'"), RAIZ));
  assert.ok(decidir(bash("env bash -c 'ls'"), RAIZ));
  assert.ok(decidir(bash("nice bash -c 'ls'"), RAIZ));
  assert.ok(decidir(bash("timeout 5 bash -c 'ls'"), RAIZ));
  assert.ok(decidir(bash("$SHELL -c 'ls'"), RAIZ));
});

// --- Bash: permitidos --------------------------------------------------------

test('leitura estrita passa, com ou sem rtk e cd', () => {
  for (const comando of [
    'ls',
    'ls -la',
    'rtk ls',
    'cd /tmp && ls',
    'cat arquivo',
    'rtk cat arquivo',
    'head -n 10 arquivo',
    'tail -n 10 arquivo',
    'wc -l arquivo',
    'rg padrao',
    'rtk rg padrao',
    'grep -r padrao .',
    'date',
    'git status',
    'rtk git status',
    'rtk bypass git status',
    'git diff --stat',
    'git log --oneline',
    'docker ps',
    'docker ps -a',
    'ls | grep x',
    'cd /tmp && cat arquivo | head -n 1',
  ]) {
    assert.equal(decidir(bash(comando), RAIZ), null, `deveria permitir: ${comando}`);
  }
});

test('wrappers passam como comando único', () => {
  assert.ok(decidir(bash("phati-executor-codex /projeto 'tarefa'"), RAIZ));
  assert.ok(decidir(bash("phati-executor-deepseek /projeto 'tarefa'"), RAIZ));
  // Par do Claude (spec 018, R19): o Hermes é executor chamado pelo wrapper.
  assert.equal(decidir(bash("phati-executor-hermes /projeto 'tarefa'"), RAIZ), null);
  assert.ok(decidir(bash("/home/ubuntu/.local/bin/phati-executor-codex /projeto 'tarefa'"), RAIZ));
});

test('wrapper direto de fallback exige autorização separada por executor', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'delegar-fallback-'));
  const estado = path.join(home, '.claude', 'state', 'executor-padrao', 'sessao.json');
  fs.mkdirSync(path.dirname(estado), { recursive: true });
  const entrada = { ...bash("phati-executor-codex /projeto 'tarefa'"), session_id: 'sessao' };

  assert.ok(decidir(entrada, RAIZ, home), 'sem estado, wrapper direto é fallback negado');
  fs.writeFileSync(estado, JSON.stringify({ padrao: 'luna', fallbacks: ['deepseek'] }));
  assert.ok(decidir(entrada, RAIZ, home), 'autorização do DeepSeek não libera o Codex');
  fs.writeFileSync(estado, JSON.stringify({ padrao: 'luna', fallbacks: ['codex'] }));
  assert.equal(decidir(entrada, RAIZ, home), null, 'autorização própria libera o fallback');

  const editar = { ...sessaoPrincipal('Edit', { file_path: arq('servidor', 'x.py') }), session_id: 'sessao' };
  assert.match(decidir(editar, RAIZ, home), /phati-executor-deepseek --luna/);
});

test('argumento entre aspas do wrapper é opaco: texto hostil não é negado', () => {
  const hostil = 'npm test; sed -i "s/a/b/" x; git switch -c y && echo > f';
  assert.ok(decidir(bash(`phati-executor-codex /projeto '${hostil}'`), RAIZ));
  assert.ok(decidir(bash(`phati-executor-deepseek /projeto "${hostil}"`), RAIZ));
  assert.equal(decidir(bash(`phati-executor-hermes /projeto '${hostil}'`), RAIZ), null);
  assert.ok(decidir(bash("phati-executor-codex /projeto 'echo $(rm -rf /)'"), RAIZ));
  assert.ok(decidir(bash('phati-executor-codex /projeto "$(rm -rf /)"'), RAIZ));
});

test('substituição fora de aspas no wrapper é negada', () => {
  assert.ok(decidir(bash('phati-executor-codex /projeto `rm -rf /`'), RAIZ));
  assert.ok(decidir(bash('phati-executor-codex /projeto $(rm -rf /)'), RAIZ));
});

test('wrapper encadeado com comando fora da lista é negado', () => {
  assert.ok(decidir(bash("phati-executor-codex /projeto 'tarefa' && npm test"), RAIZ));
  assert.ok(decidir(bash("phati-executor-codex /projeto 'tarefa'; rm x"), RAIZ));
});

test('bashPermitido e ehWrapperUnico reconhecem os casos de borda', () => {
  assert.equal(ehWrapperUnico("phati-executor-codex /projeto 'x'"), false);
  assert.equal(ehWrapperUnico("phati-executor-codex /projeto 'x' && ls"), false);
  assert.equal(bashPermitido('git status'), true);
  assert.equal(bashPermitido('git commit -m x'), false);
});

test('scripts/phati-executor-deepseek --luna passa como wrapper único (Luna é decidido no executor-padrao-gate)', () => {
  assert.equal(ehWrapperUnico('scripts/phati-executor-deepseek --luna /projeto "tarefa"'), true);
  assert.equal(ehWrapperUnico('phati-executor-deepseek --luna /projeto "tarefa"'), true);
  assert.equal(bashPermitido('scripts/phati-executor-deepseek --luna /projeto "tarefa"'), true);
  // Sem --luna e sem DeepSeek como fallback/efetivo, o wrapper direto segue negado.
  assert.equal(ehWrapperUnico('scripts/phati-executor-deepseek /projeto "tarefa"'), false);
  // Encadeamento depois do wrapper continua negado.
  assert.equal(bashPermitido('scripts/phati-executor-deepseek --luna /projeto "t" && git commit -m x'), false);
});

// --- Bot B (Hermes sem marca de executor): `claude -p` como subagente -------

function comBotB(fn) {
  const anterior = process.env.PHATI_ADAPTADOR_BOT_B;
  process.env.PHATI_ADAPTADOR_BOT_B = '1';
  try {
    return fn();
  } finally {
    if (anterior === undefined) delete process.env.PHATI_ADAPTADOR_BOT_B;
    else process.env.PHATI_ADAPTADOR_BOT_B = anterior;
  }
}

test('Bot B passa /usr/bin/claude -p <texto> como comando único', () => {
  comBotB(() => {
    assert.equal(decidir(bash('/usr/bin/claude -p "responda ok"'), RAIZ), null);
    assert.equal(decidir(bash("/usr/bin/claude -p 'responda ok'"), RAIZ), null);
    assert.equal(bashPermitido('/usr/bin/claude -p "responda ok"', { botB: true }), true);
  });
});

test('Bot B: claude sem caminho absoluto (PATH gravável pelo bot) é negado, mesmo com -p', () => {
  // Medido: PATH do Bot B tem /home/ubuntu/.local/bin, gravável pelo mesmo usuário.
  comBotB(() => {
    for (const comando of [
      'claude -p "responda ok"',
      "claude -p 'responda ok'",
      '/home/ubuntu/.local/bin/claude -p "x"',
      '/tmp/claude-1001/claude -p "x"',
      './claude -p "x"',
      '/usr/bin/claude2 -p "x"',
    ]) {
      assert.ok(decidir(bash(comando), RAIZ), `deveria negar: ${comando}`);
    }
  });
});

test('Bot B: /usr/bin/claude com qualquer opção além de -p, sem texto ou com stdin é negado', () => {
  comBotB(() => {
    for (const comando of [
      '/usr/bin/claude -p "x" --dangerously-skip-permissions',
      '/usr/bin/claude --dangerously-skip-permissions -p "x"',
      '/usr/bin/claude -p --dangerously-skip-permissions "x"',
      '/usr/bin/claude -p --permission-mode bypassPermissions "x"',
      '/usr/bin/claude -p --settings /tmp/s.json "x"',
      '/usr/bin/claude -p --print "x"',
      '/usr/bin/claude -p --bare "x"',
      '/usr/bin/claude -p "-x"',
      '/usr/bin/claude -p -',
      '/usr/bin/claude -p',
      '/usr/bin/claude -p ""',
      '/usr/bin/claude -p {x,--dangerously-skip-permissions}',
      "/usr/bin/claude -p $'--dangerously-skip-permissions'",
      '/usr/bin/claude -p x$IFS--bare',
      '/usr/bin/claude -p $X',
      '/usr/bin/claude -p "$HOME"',
      '/usr/bin/claude -p "a" "b"',
      '/usr/bin/claude -p "x" extra',
      '/usr/bin/claude -p "x" < /tmp/entrada',
      'cat /tmp/entrada | /usr/bin/claude -p',
      'FOO=1 /usr/bin/claude -p "x"',
      '/usr/bin/claude -p "x" && npm test',
      '/usr/bin/claude -p "x"; rm -rf /tmp/x',
      '/usr/bin/claude -p "x" | grep y',
      '/usr/bin/claude -p "x" > saida',
      '/usr/bin/claude -p "x" &',
      '/usr/bin/claude -p "$(rm -rf /tmp/x)"',
      '/usr/bin/claude -p `rm -rf /tmp/x`',
      'claude --print "x"',
      'claude "x"',
      'npm test',
    ]) {
      assert.ok(decidir(bash(comando), RAIZ), `deveria negar: ${comando}`);
    }
  });
});

test('sem a marca do Bot B, /usr/bin/claude -p segue negado na sessão principal', () => {
  delete process.env.PHATI_ADAPTADOR_BOT_B;
  assert.ok(decidir(bash('/usr/bin/claude -p "responda ok"'), RAIZ));
  // Variável inline no comando não muda o ambiente do processo do hook.
  assert.ok(decidir(bash('PHATI_ADAPTADOR_BOT_B=1 /usr/bin/claude -p "responda ok"'), RAIZ));
});

// --- Mensagem lê o executor padrão do chat (HOME temporário) ----------------

function homeTemp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'delegar-executor-'));
}

function gravarEstado(home, id, estado) {
  const pasta = path.join(home, '.claude', 'state', 'executor-padrao');
  fs.mkdirSync(pasta, { recursive: true });
  fs.writeFileSync(path.join(pasta, `${id}.json`), JSON.stringify(estado));
}

test('estado deepseek cita phati-executor-deepseek', () => {
  const home = homeTemp();
  gravarEstado(home, 'sessao-ok', { padrao: 'deepseek', pedido_tarefa: null });
  const entrada = { ...sessaoPrincipal('Edit', { file_path: arq('servidor', 'x.py') }), session_id: 'sessao-ok' };
  const motivo = decidir(entrada, RAIZ, home);
  assert.ok(motivo, 'deveria negar');
  assert.match(motivo, /Delegue ao executor do chat: phati-executor-deepseek \/projeto/);
  assert.doesNotMatch(motivo, /phati-executor-hermes|phati-executor-codex/);
});

test('pedido de tarefa deepseek também cita o wrapper', () => {
  const home = homeTemp();
  gravarEstado(home, 'sessao-ok', { padrao: 'haiku', pedido_tarefa: 'deepseek' });
  const entrada = { ...sessaoPrincipal('Edit', { file_path: arq('servidor', 'x.py') }), session_id: 'sessao-ok' };
  assert.match(decidir(entrada, RAIZ, home), /phati-executor-deepseek \/projeto/);
});

test('estado haiku cita o Agent executor, não um wrapper do Hermes', () => {
  const home = homeTemp();
  gravarEstado(home, 'sessao-ok', { padrao: 'haiku', pedido_tarefa: null });
  const entrada = { ...sessaoPrincipal('Edit', { file_path: arq('servidor', 'x.py') }), session_id: 'sessao-ok' };
  const motivo = decidir(entrada, RAIZ, home);
  assert.match(motivo, /Agent subagent_type=executor \(Haiku\)/);
  assert.doesNotMatch(motivo, /phati-executor-hermes/);
});

test('wrapper direto do DeepSeek passa na sessão principal quando o executor do chat é deepseek', () => {
  const home = homeTemp();
  gravarEstado(home, 'sessao-ok', { padrao: 'haiku', pedido_tarefa: 'deepseek' });
  const entrada = { ...bash("phati-executor-deepseek /projeto 'tarefa'"), session_id: 'sessao-ok' };
  assert.equal(decidir(entrada, RAIZ, home), null, 'pedido deepseek libera o wrapper direto');

  gravarEstado(home, 'sessao-ok', { padrao: 'luna', pedido_tarefa: null });
  assert.ok(decidir(entrada, RAIZ, home), 'executor luna sem autorização de fallback nega');

  gravarEstado(home, 'sessao-ok', { padrao: 'luna', pedido_tarefa: null, fallbacks: ['deepseek'] });
  assert.equal(decidir(entrada, RAIZ, home), null, 'autorização de fallback do DeepSeek ainda libera');
});

test('wrapper direto do DeepSeek com redirecionamento segue negado, com a mensagem do executor do chat', () => {
  const home = homeTemp();
  gravarEstado(home, 'sessao-ok', { padrao: 'deepseek', pedido_tarefa: null });
  const entrada = { ...bash("phati-executor-deepseek /projeto 'tarefa' > /tmp/x"), session_id: 'sessao-ok' };
  const motivo = decidir(entrada, RAIZ, home);
  assert.ok(motivo, 'redirecionamento não entra na lista de permissão');
  assert.match(motivo, /phati-executor-deepseek \/projeto/);
});

test('sem estado cita o wrapper Luna do OpenCode e o Hermes do DeepSeek, não o Codex direto', () => {
  const home = homeTemp();
  const entrada = { ...sessaoPrincipal('Edit', { file_path: arq('servidor', 'x.py') }), session_id: 'sessao-sem-estado' };
  const motivo = decidir(entrada, RAIZ, home);
  assert.ok(motivo, 'deveria negar');
  assert.match(motivo, /phati-executor-deepseek --luna/);
  assert.match(motivo, /phati-executor-hermes --deepseek/);
  assert.doesNotMatch(motivo, /phati-executor-codex\b/);
});

test('session_id hostil cai na mensagem padrão', () => {
  const home = homeTemp();
  gravarEstado(home, 'sessao-ok', { padrao: 'deepseek', pedido_tarefa: null });
  const entrada = { ...sessaoPrincipal('Edit', { file_path: arq('servidor', 'x.py') }), session_id: '../x' };
  const motivo = decidir(entrada, RAIZ, home);
  assert.ok(motivo, 'deveria negar');
  assert.match(motivo, /phati-executor-deepseek --luna/);
});

// --- Entrada malformada ------------------------------------------------------

test('entrada malformada não derruba: nula, texto, sem tool_input', () => {
  assert.equal(decidir(null, RAIZ), null);
  assert.equal(decidir('texto', RAIZ), null);
  assert.equal(decidir({ tool_name: 'Read' }, RAIZ), null);
  assert.equal(decidir({ tool_name: 'Bash' }, RAIZ), null);
  assert.equal(decidir({ tool_name: 'Bash', tool_input: { command: 42 } }, RAIZ), null);
  assert.equal(decidir({ tool_name: 'Bash', tool_input: { command: '' } }, RAIZ), null);
});

test('Edit sem caminho falha fechado (nega)', () => {
  assert.ok(decidir({ tool_name: 'Edit', tool_input: {} }, RAIZ));
});

// Ponta a ponta: stdin real, env real. Cobre o que o Claude Code de fato executa.
const rodar = (stdin) => spawnSync(process.execPath, [HOOK], {
  input: stdin,
  env: { ...process.env, CLAUDE_PROJECT_DIR: RAIZ },
  encoding: 'utf8',
  timeout: 5000,
});

test('ponta a ponta: sessão principal + Edit emite deny em JSON e sai 0', () => {
  const r = rodar(JSON.stringify(sessaoPrincipal('Edit', { file_path: arq('servidor', 'x.py') })));
  assert.equal(r.status, 0);
  const saida = JSON.parse(r.stdout);
  assert.equal(saida.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(saida.hookSpecificOutput.permissionDecisionReason, /executor/);
});

test('ponta a ponta: sessão principal + bash fora da lista emite deny', () => {
  const r = rodar(JSON.stringify(bash('npm test')));
  assert.equal(r.status, 0);
  const saida = JSON.parse(r.stdout);
  assert.equal(saida.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(saida.hookSpecificOutput.permissionDecisionReason, /phati-executor/);
});

test('ponta a ponta: subagente + bash fora da lista não emite nada e sai 0', () => {
  const r = rodar(JSON.stringify(dentroDeSubagente(bash('npm test'))));
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});

test('ponta a ponta: wrapper Hermes não emite nada e sai 0', () => {
  const r = rodar(JSON.stringify(bash("phati-executor-hermes --luna /projeto 'tarefa'")));
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});

test('ponta a ponta: wrapper do Hermes não emite nada e sai 0', () => {
  const r = rodar(JSON.stringify(bash("phati-executor-hermes /projeto 'tarefa'")));
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});

test('ponta a ponta: JSON inválido sai 0 sem saída', () => {
  const r = rodar('{não é json');
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});

test('ponta a ponta: stdin vazio sai 0 sem saída', () => {
  const r = rodar('');
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});

test('substituição ativa dentro de aspas duplas no wrapper é negada (phati-executor-deepseek --luna "$(id)")', () => {
  // Antes da correção: bashPermitido devolvia true (medido em 2026-12-28), o shell executava `id`.
  assert.equal(bashPermitido('phati-executor-deepseek --luna /tmp/x "$(id)"'), false);
  assert.equal(bashPermitido('phati-executor-deepseek --luna /tmp/x "`id`"'), false);
  assert.ok(decidir(bash('phati-executor-deepseek --luna /tmp/x "$(id)"'), RAIZ));
  // Dentro de aspas simples o texto é literal: continua opaco, como antes.
  assert.equal(bashPermitido("phati-executor-deepseek --luna /tmp/x '$(id)'"), true);
  // Substituição fora de aspas já era negada e segue negada.
  assert.equal(bashPermitido('phati-executor-deepseek --luna /tmp/x $(id)'), false);
});
