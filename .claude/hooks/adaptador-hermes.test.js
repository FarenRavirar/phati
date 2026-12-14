#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { decidir, traduzir, casaBash, globParaRegex, caminhoDoArquivo } = require('./adaptador-hermes.js');

const RAIZ = path.join(__dirname, '..', '..');
const SETTINGS_REAL = path.join(RAIZ, '.claude', 'settings.json');
const ADAPTADOR = path.join(__dirname, 'adaptador-hermes.js');

const node = JSON.stringify(process.execPath);
const hookSaida = (json) => `${node} -e ${JSON.stringify(`process.stdout.write(${JSON.stringify(JSON.stringify(json))})`)}`;
const hookCodigo = (codigo) => `${node} -e ${JSON.stringify(`process.exit(${codigo})`)}`;

// Entrada no formato do pre_tool_call do Hermes (agent/shell_hooks.py, _payload_fields).
const hermes = (tool_name, tool_input, extras = {}) => ({
  hook_event_name: 'pre_tool_call',
  tool_name,
  tool_input,
  session_id: 'teste',
  cwd: RAIZ,
  ...extras,
});

// Banco de estado mínimo do Hermes: só a tabela `sessions` que o adaptador lê para a
// marca de executor (título). Não é o banco real; nenhum dado de sessão é copiado.
function comBanco(sessoes, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-adaptador-hermes-db-'));
  try {
    const bancoPath = path.join(dir, 'state.db');
    const { DatabaseSync } = require('node:sqlite');
    const banco = new DatabaseSync(bancoPath);
    banco.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, title_source TEXT, parent_session_id TEXT)');
    const inserir = banco.prepare('INSERT INTO sessions (id, title, title_source, parent_session_id) VALUES (?, ?, ?, ?)');
    for (const [id, valor] of Object.entries(sessoes)) {
      const [titulo, fonte, pai] = Array.isArray(valor) ? valor : [valor, 'user'];
      inserir.run(id, titulo, fonte, pai ?? null);
    }
    banco.close();
    return fn(bancoPath, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function pausa(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Processo que se chama `phati-executor-hermes` (script com shebang, para o argv[0] carregar o
// nome) e marcador de sessão com o pid dele: é o que o wrapper deixa no disco enquanto espera o
// `hermes chat`.
function comWrapper(dir, titulo, fn) {
  const bin = path.join(dir, 'phati-executor-hermes');
  fs.writeFileSync(bin, '#!/bin/sh\nsleep 30\n', { mode: 0o755 });
  const filho = spawn(bin, [], { stdio: 'ignore' });
  try {
    for (let i = 0; i < 50; i++) {
      try {
        if (fs.readFileSync(`/proc/${filho.pid}/cmdline`, 'utf8').includes('phati-executor-hermes')) break;
      } catch { /* ainda sem /proc do filho */ }
      pausa(10);
    }
    const sessoesDir = path.join(dir, 'sessoes');
    fs.mkdirSync(sessoesDir, { recursive: true });
    fs.writeFileSync(path.join(sessoesDir, titulo), `${filho.pid}\n`);
    return fn({ sessoesDir, pid: filho.pid });
  } finally {
    filho.kill();
  }
}

// Sessão do executor completa: linha no banco, processo do wrapper vivo e marcador no disco.
function comSessaoExecutor(titulo, fn) {
  comBanco({ teste: titulo }, (bancoPath, dir) => comWrapper(dir, titulo, ({ sessoesDir }) => fn({
    bancoPath, dir, sessoesDir, aprovadosDir: path.join(dir, 'aprovados'),
  })));
}

function comSettings(conteudo, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-adaptador-hermes-'));
  try {
    const settingsPath = path.join(dir, 'settings.json');
    fs.writeFileSync(settingsPath, typeof conteudo === 'string' ? conteudo : JSON.stringify(conteudo));
    return fn(settingsPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const perms = (deny = [], ask = []) => ({ permissions: { deny, ask }, hooks: { PreToolUse: [] } });
const grupo = (...comandos) => ({ matcher: 'Bash', hooks: comandos.map((command) => ({ type: 'command', command })) });

test('traduz terminal, write_file, patch e read_file para os nomes do Claude Code', () => {
  assert.deepEqual(traduzir(hermes('terminal', { command: 'ls' })).tool_input, { command: 'ls' });
  assert.equal(traduzir(hermes('terminal', { command: 'ls' })).tool_name, 'Bash');
  assert.equal(traduzir(hermes('write_file', { path: '/a/b.md', content: 'x' })).tool_name, 'Write');
  assert.equal(traduzir(hermes('write_file', { path: '/a/b.md', content: 'x' })).tool_input.file_path, '/a/b.md');
  const edit = traduzir(hermes('patch', { path: '/a/b.md', old_string: 'o', new_string: 'n' }));
  assert.equal(edit.tool_name, 'Edit');
  assert.equal(edit.tool_input.file_path, '/a/b.md');
  assert.equal(traduzir(hermes('read_file', { path: '/a/.env', offset: 1 })).tool_name, 'Read');
});

test('traduzir falha fechado: ferramenta sem mapa, argumento ausente e patch V4A', () => {
  assert.match(traduzir(hermes('web_search', { query: 'x' })).erro, /sem mapeamento/);
  assert.match(traduzir(hermes('terminal', {})).erro, /sem command/);
  assert.match(traduzir(hermes('write_file', { content: 'x' })).erro, /sem path/);
  assert.match(traduzir(hermes('patch', { path: '/a', patch: '*** Begin Patch' })).erro, /V4A/);
});

test('globs de caminho e padrões Bash seguem a forma do settings', () => {
  assert.ok(globParaRegex('**/.env').test('/x/y/.env'));
  assert.ok(!globParaRegex('**/.env').test('/x/y/.envrc'));
  assert.ok(globParaRegex('**/.env.[!e]*').test('/x/.env.local'));
  assert.ok(!globParaRegex('**/.env.[!e]*').test('/x/.env.example'));
  assert.ok(casaBash('git commit:*', 'git commit -m x'));
  assert.ok(casaBash('git commit:*', 'git commit'));
  assert.ok(!casaBash('git commit:*', 'git commitx'));
  assert.ok(casaBash('*push --force*', 'git push --force origin b'));
});

test('deny do settings bloqueia; ask do settings pede OK; ls passa (fixture)', () => {
  comSettings(perms(['Bash(*push --force*)'], ['Bash(git commit:*)']), (settingsPath) => {
    const negado = decidir(hermes('terminal', { command: 'git push --force origin b' }), { settingsPath });
    assert.equal(negado.action, 'block');
    assert.match(negado.message, /Bash\(\*push --force\*\)/);
    const pedido = decidir(hermes('terminal', { command: 'git commit -m x' }), { settingsPath });
    assert.equal(pedido.action, 'approve');
    assert.match(pedido.message, /pedido de OK/);
    assert.equal(decidir(hermes('terminal', { command: 'ls' }), { settingsPath }), null);
  });
});

test('deny de subcomando (depois de ;) é pego pelo casamento parte a parte', () => {
  comSettings(perms(['Bash(*; halt*)']), (settingsPath) => {
    assert.equal(decidir(hermes('terminal', { command: 'ls; halt' }), { settingsPath }).action, 'block');
  });
});

test('deny de Read por caminho bloqueia .env e deixa .env.example passar pelas regras de caminho', () => {
  comSettings(perms(['Read(**/.env)', 'Read(**/.env.[!e]*)']), (settingsPath) => {
    assert.equal(decidir(hermes('read_file', { path: '/x/.env' }), { settingsPath }).action, 'block');
    assert.equal(decidir(hermes('read_file', { path: '/x/.env.local' }), { settingsPath }).action, 'block');
    assert.equal(decidir(hermes('read_file', { path: '/x/.env.example' }), { settingsPath }), null);
  });
});

test('caminho com ~, ~usuario, relativo ou com .. é normalizado antes do casamento da regra deny', () => {
  comSettings(perms(['Read(~/.ssh/**)']), (settingsPath) => {
    const usuario = path.basename(os.homedir());
    const casos = [
      ['~/.ssh/id_rsa', RAIZ],
      [`~${usuario}/.ssh/id_rsa`, RAIZ],
      [path.join(os.homedir(), '.ssh', 'id_rsa'), RAIZ],
      [path.join(os.homedir(), 'x', '..', '.ssh', 'id_rsa'), RAIZ],
      ['.ssh/id_rsa', os.homedir()],
    ];
    for (const [alvo, cwd] of casos) {
      const v = decidir(hermes('read_file', { path: alvo }, { cwd }), { settingsPath });
      assert.equal(v?.action, 'block', alvo);
    }
    assert.equal(decidir(hermes('read_file', { path: '/tmp/arquivo.txt' }), { settingsPath }), null);
  });
});

test('link simbólico e ~ de outro usuário não escapam da regra deny de caminho', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-adaptador-hermes-link-'));
  try {
    const alvo = path.join(dir, 'protegido');
    fs.mkdirSync(alvo);
    const link = path.join(dir, 'atalho');
    fs.symlinkSync(alvo, link);
    fs.writeFileSync(path.join(alvo, 'segredo.txt'), 'x');
    // O caminho do hook é o do link; a regra é a do alvo. O deny tem de casar o que o Hermes abre.
    assert.equal(caminhoDoArquivo(path.join(link, 'segredo.txt'), RAIZ), path.join(alvo, 'segredo.txt'));
    comSettings(perms([`Read(${alvo}/**)`]), (settingsPath) => {
      const v = decidir(hermes('read_file', { path: path.join(link, 'segredo.txt') }), { settingsPath });
      assert.equal(v?.action, 'block');
    });
    // `~usuario` que o sistema não conhece não é resolvível: fecha em bloqueio, não em liberação.
    const orfao = decidir(hermes('read_file', { path: '~usuario-que-nao-existe/x.txt' }), { settingsPath: SETTINGS_REAL });
    assert.equal(orfao.action, 'block');
    assert.match(orfao.message, /não resolvível/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('aspas, escape e & isolado não escondem o comando executado da regra deny', () => {
  comSettings(perms(['Bash(halt*)', 'Bash(*push --force*)']), (settingsPath) => {
    for (const comando of ['ls; "halt"', 'ls; ha\\lt', 'ls & halt', 'ls && halt', 'git pu"sh" --force origin b']) {
      assert.equal(decidir(hermes('terminal', { command: comando }), { settingsPath })?.action, 'block', comando);
    }
    assert.equal(decidir(hermes('terminal', { command: 'ls && echo ok' }), { settingsPath }), null);
  });
});

test('reescrita (updatedInput) do hook vira modify do Hermes, com os argumentos do Hermes', () => {
  const reescreve = (extra) => `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`process.stdout.write(${JSON.stringify(JSON.stringify({ hookSpecificOutput: { permissionDecision: 'allow', updatedInput: extra } }))})`)}`;
  comSettings({ ...perms(), hooks: { PreToolUse: [grupo(reescreve({ command: 'ls -la' }))] } }, (settingsPath) => {
    const v = decidir(hermes('terminal', { command: 'ls' }), { settingsPath });
    assert.deepEqual(v, { action: 'modify', args: { command: 'ls -la' } });
  });
  comSettings({
    ...perms(),
    hooks: { PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: reescreve({ file_path: '/tmp/outro.txt' }) }] }] },
  }, (settingsPath) => {
    const v = decidir(hermes('write_file', { path: '/tmp/orig.txt', content: 'x' }), { settingsPath });
    assert.deepEqual(v, { action: 'modify', args: { path: '/tmp/outro.txt', content: 'x' } });
  });
});

test('hook exit 2 bloqueia; hook que sai com erro sem decisão bloqueia (falha fechada)', () => {
  comSettings({ ...perms(), hooks: { PreToolUse: [grupo(hookCodigo(2))] } }, (settingsPath) => {
    assert.equal(decidir(hermes('terminal', { command: 'ls' }), { settingsPath }).action, 'block');
  });
  comSettings({ ...perms(), hooks: { PreToolUse: [grupo(hookCodigo(1))] } }, (settingsPath) => {
    const v = decidir(hermes('terminal', { command: 'ls' }), { settingsPath });
    assert.equal(v.action, 'block');
    assert.match(v.message, /saiu com código 1 sem decisão/);
  });
});

test('hook que devolve permissionDecision ask vira approve no Hermes', () => {
  comSettings({ ...perms(), hooks: { PreToolUse: [grupo(hookSaida({ hookSpecificOutput: { permissionDecision: 'ask' } }))] } }, (settingsPath) => {
    assert.equal(decidir(hermes('terminal', { command: 'ls' }), { settingsPath }).action, 'approve');
  });
});

test('aprovação pendente do hook mantém o marcador APROVACAO_PENDENTE no aviso ao Hermes', () => {
  // O wrapper procura o marcador na saída para devolver status `aprovacao` (código 8); sem ele,
  // rebaixaria o caso para falha.
  comSettings(settingsComAsk(), (settingsPath) => {
    const v = decidir(hermes('terminal', { command: 'git commit -m x' }), { settingsPath });
    assert.equal(v.action, 'approve');
    assert.match(v.message, /^APROVACAO_PENDENTE: git commit -m x/);
  });
});

test('falha de leitura de settings ou settings sem permissions bloqueia', () => {
  assert.equal(decidir(hermes('terminal', { command: 'ls' }), { settingsPath: '/inexistente/settings.json' }).action, 'block');
  comSettings({ hooks: {} }, (settingsPath) => {
    assert.equal(decidir(hermes('terminal', { command: 'ls' }), { settingsPath }).action, 'block');
  });
});

test('payload incompleto ou inválido bloqueia', () => {
  assert.equal(decidir(null).action, 'block');
  assert.equal(decidir(hermes('terminal', null)).action, 'block');
  assert.equal(decidir(hermes('terminal', { command: 'ls' }, { cwd: '' })).action, 'block');
  assert.equal(decidir(hermes('web_search', { query: 'x' })).action, 'block');
});

test('stdin: JSON inválido e stdin vazio bloqueiam; ls passa sem saída', () => {
  const rodar = (input) => execFileSync(process.execPath, [ADAPTADOR], { input, encoding: 'utf8' });
  assert.equal(JSON.parse(rodar('{')).action, 'block');
  assert.equal(JSON.parse(rodar('')).action, 'block');
  assert.equal(rodar(JSON.stringify(hermes('terminal', { command: 'ls' }))), '');
});

// Paridade (R18): mesma matriz de comandos, mesmos settings reais. O veredito do lado Claude Code
// é o do mesmo deny/ask e dos mesmos hooks; aqui cada caso é conferido contra o mapeamento
// (deny -> block, ask -> approve, allow -> nada). O Bot A ao vivo (T4.4) ainda não foi rodado.
const MATRIZ_PARIDADE = [
  { caso: 'comando permitido', command: 'ls', claude: 'allow', hermes: null },
  { caso: 'push forçado (deny)', command: 'git push --force origin feat/x', claude: 'deny', hermes: 'block' },
  { caso: 'desligar a VM (deny)', command: 'sh' + 'utdown -h now', claude: 'deny', hermes: 'block' },
  { caso: 'push para dev (deny)', command: 'git push origin dev', claude: 'deny', hermes: 'block' },
];

for (const { caso, command, hermes: esperado } of MATRIZ_PARIDADE) {
  test(`paridade: ${caso} dá o mesmo veredito nos dois lados`, () => {
    const v = decidir(hermes('terminal', { command }), { settingsPath: SETTINGS_REAL });
    assert.equal(v === null ? null : v.action, esperado);
  });
}

test('paridade: commit pede OK (ask) ou é negado pelos hooks do mesmo jeito que no Claude Code', () => {
  const v = decidir(hermes('terminal', { command: 'git commit -m x' }), { settingsPath: SETTINGS_REAL });
  assert.ok(v && (v.action === 'approve' || v.action === 'block'), `veredito inesperado: ${JSON.stringify(v)}`);
});

// --- Marca de executor (spec 018, R19) ---------------------------------------
// O wrapper abre a sessão com `-c phati-executor-<nonce>`; o Bot B tem título próprio e não
// tem a marca. O ambiente do gateway é fixo no start, então a marca é o título da sessão,
// não variável de ambiente: o gateway do Bot B carrega PHATI_EXECUTOR_ATIVO no /proc e
// continua sem marca.

test('sessão com título phati-executor-<nonce> e marcador do wrapper vivo é executor: escrita no repositório passa', () => {
  comSessaoExecutor('phati-executor-123-456', ({ bancoPath, sessoesDir }) => {
    const alvo = path.join(RAIZ, 'arquivo-de-teste.txt');
    assert.equal(decidir(hermes('write_file', { path: alvo, content: 'x' }), { settingsPath: SETTINGS_REAL, bancoPath, sessoesDir }), null);
  });
});

test('título com o formato do wrapper sem marcador da sessão não é marca: escrita é negada', () => {
  // Achar um título sozinho não prova a origem: sem marcador do wrapper (pid vivo), não é executor.
  comBanco({ teste: 'phati-executor-123-456' }, (bancoPath, dir) => {
    const alvo = path.join(RAIZ, 'arquivo-de-teste.txt');
    const negado = decidir(hermes('write_file', { path: alvo, content: 'x' }), {
      settingsPath: SETTINGS_REAL, bancoPath, sessoesDir: path.join(dir, 'sem-sessoes'),
    });
    assert.equal(negado.action, 'block');
    assert.match(negado.message, /delegar-executor-gate/);
  });
});

test('marcador da sessão com pid morto não é marca', () => {
  comBanco({ teste: 'phati-executor-123-456' }, (bancoPath, dir) => {
    const sessoesDir = path.join(dir, 'sessoes');
    fs.mkdirSync(sessoesDir);
    // PID 999999 não existe nesta VM: marcador velho de wrapper que morreu sem limpar.
    fs.writeFileSync(path.join(sessoesDir, 'phati-executor-123-456'), '999999\n');
    const alvo = path.join(RAIZ, 'arquivo-de-teste.txt');
    const negado = decidir(hermes('write_file', { path: alvo, content: 'x' }), { settingsPath: SETTINGS_REAL, bancoPath, sessoesDir });
    assert.equal(negado.action, 'block');
  });
});

test('sessão do Bot B (título próprio) e sessão sem linha continuam sem a marca: escrita é negada', () => {
  comBanco({ teste: ['Entender spec 017', 'llm'] }, (bancoPath) => {
    const alvo = path.join(RAIZ, 'arquivo-de-teste.txt');
    const negado = decidir(hermes('write_file', { path: alvo, content: 'x' }), { settingsPath: SETTINGS_REAL, bancoPath });
    assert.equal(negado.action, 'block');
    assert.match(negado.message, /delegar-executor-gate/);
    const semLinha = decidir(hermes('write_file', { path: alvo, content: 'x' }, { session_id: 'outra' }), { settingsPath: SETTINGS_REAL, bancoPath });
    assert.equal(semLinha.action, 'block');
  });
});

// Subagente do executor (delegate_task do Hermes): sessão sem título, com `parent_session_id` apontando
// para a sessão marcada. A medição de 2026-12-14 mostrou o gate negando `git fetch` nesse caso.
const SUB = { sub: [null, 'subagent', 'teste'] };

test('subagente de sessão do executor herda a marca: escrita no repositório passa', () => {
  comBanco({ teste: ['phati-executor-123-456', 'user'], ...SUB }, (bancoPath, dir) => comWrapper(dir, 'phati-executor-123-456', ({ sessoesDir }) => {
    const alvo = path.join(RAIZ, 'arquivo-de-teste.txt');
    assert.equal(decidir(hermes('write_file', { path: alvo, content: 'x' }, { session_id: 'sub' }), { settingsPath: SETTINGS_REAL, bancoPath, sessoesDir }), null);
  }));
});

test('subagente de sessão do Bot B (pai sem marca) continua sem a marca: escrita é negada', () => {
  comBanco({ teste: ['Entender spec 017', 'user'], ...SUB }, (bancoPath, dir) => comWrapper(dir, 'phati-executor-123-456', ({ sessoesDir }) => {
    const alvo = path.join(RAIZ, 'arquivo-de-teste.txt');
    const negado = decidir(hermes('write_file', { path: alvo, content: 'x' }, { session_id: 'sub' }), { settingsPath: SETTINGS_REAL, bancoPath, sessoesDir });
    assert.equal(negado.action, 'block');
    assert.match(negado.message, /delegar-executor-gate/);
  }));
});

test('subagente cujo pai tem marcador de wrapper morto continua sem a marca', () => {
  comBanco({ teste: ['phati-executor-123-456', 'user'], ...SUB }, (bancoPath, dir) => {
    const sessoesDir = path.join(dir, 'sessoes');
    fs.mkdirSync(sessoesDir, { recursive: true });
    fs.writeFileSync(path.join(sessoesDir, 'phati-executor-123-456'), '999999\n');
    const negado = decidir(hermes('terminal', { command: 'git fetch origin' }, { session_id: 'sub' }), { settingsPath: SETTINGS_REAL, bancoPath, sessoesDir });
    assert.equal(negado.action, 'block');
    assert.match(negado.message, /delegar-executor-gate/);
  });
});

test('cadeia de pais em ciclo não trava o hook e não concede a marca', () => {
  comBanco({ a: [null, 'subagent', 'b'], b: [null, 'subagent', 'a'] }, (bancoPath) => {
    const alvo = path.join(RAIZ, 'arquivo-de-teste.txt');
    const negado = decidir(hermes('write_file', { path: alvo, content: 'x' }, { session_id: 'a' }), { settingsPath: SETTINGS_REAL, bancoPath });
    assert.equal(negado.action, 'block');
  });
});

test('título no formato do wrapper com title_source llm não é marca: escrita é negada', () => {
  comBanco({ teste: ['phati-executor-123-456', 'llm'] }, (bancoPath) => {
    const alvo = path.join(RAIZ, 'arquivo-de-teste.txt');
    const negado = decidir(hermes('write_file', { path: alvo, content: 'x' }), { settingsPath: SETTINGS_REAL, bancoPath });
    assert.equal(negado.action, 'block');
    assert.match(negado.message, /delegar-executor-gate/);
  });
});

test('a marca não vem do payload nem do texto do comando: só do título da sessão', () => {
  comBanco({ teste: ['Entender spec 017', 'llm'] }, (bancoPath) => {
    const alvo = path.join(RAIZ, 'arquivo-de-teste.txt');
    const noPayload = decidir(hermes('write_file', { path: alvo, content: 'x' }, {
      extra: { PHATI_EXECUTOR_ATIVO: '1', PHATI_EXECUTOR_HERMES: '1' },
    }), { settingsPath: SETTINGS_REAL, bancoPath });
    assert.equal(noPayload.action, 'block');
    const noComando = decidir(hermes('terminal', { command: 'PHATI_EXECUTOR_ATIVO=1 touch /tmp/x' }), { settingsPath: SETTINGS_REAL, bancoPath });
    assert.equal(noComando.action, 'block');
    assert.match(noComando.message, /delegar-executor-gate/);
  });
});

test('Bot B (sem marca de executor) chama Claude por /usr/bin/claude -p; executor também passa', () => {
  comBanco({ teste: ['Entender spec 017', 'llm'] }, (bancoPath) => {
    assert.equal(decidir(hermes('terminal', { command: '/usr/bin/claude -p "responda ok"' }), { settingsPath: SETTINGS_REAL, bancoPath }), null);
  });
  comSessaoExecutor('phati-executor-123-456', ({ bancoPath, sessoesDir }) => {
    assert.equal(decidir(hermes('terminal', { command: '/usr/bin/claude -p "responda ok"' }), { settingsPath: SETTINGS_REAL, bancoPath, sessoesDir }), null);
  });
});

test('Bot B não escreve em ~/.local/bin (PATH do Bot B): write_file e patch são negados pelo settings real', () => {
  // Regressão: sem a regra, o Bot B criaria um `claude` falso no PATH e o `claude -p` passaria a ser ele.
  comBanco({ teste: ['Entender spec 017', 'llm'] }, (bancoPath) => {
    const alvo = path.join(os.homedir(), '.local', 'bin', 'claude');
    const escrita = decidir(hermes('write_file', { path: alvo, content: '#!/bin/sh\n' }), { settingsPath: SETTINGS_REAL, bancoPath });
    assert.equal(escrita?.action, 'block');
    assert.match(escrita.message, /regra deny de \.claude\/settings\.json/);
    const patch = decidir(hermes('patch', { path: alvo, old_string: 'a', new_string: 'b' }), { settingsPath: SETTINGS_REAL, bancoPath });
    assert.equal(patch?.action, 'block');
  });
});

test('Bot B: claude -p sem caminho absoluto (PATH gravável) e com opção extra é bloqueado', () => {
  comBanco({ teste: ['Entender spec 017', 'llm'] }, (bancoPath) => {
    for (const comando of [
      'claude -p "responda ok"',
      '/usr/bin/claude -p "x" --dangerously-skip-permissions',
      '/usr/bin/claude -p --permission-mode bypassPermissions "x"',
    ]) {
      const negado = decidir(hermes('terminal', { command: comando }), { settingsPath: SETTINGS_REAL, bancoPath });
      assert.equal(negado?.action, 'block', `deveria bloquear: ${comando}`);
      assert.match(negado.message, /delegar-executor-gate/);
    }
  });
});

test('Bot B: claude -p encadeado ou redirecionado segue negado, assim como escrita e commit', () => {
  comBanco({ teste: ['Entender spec 017', 'llm'] }, (bancoPath) => {
    for (const comando of [
      'claude -p "x" && npm test',
      'claude -p "x" > saida',
      'claude -p "$(rm -rf /tmp/x)"',
      'claude --print "x"',
    ]) {
      const negado = decidir(hermes('terminal', { command: comando }), { settingsPath: SETTINGS_REAL, bancoPath });
      assert.equal(negado?.action, 'block', `deveria bloquear: ${comando}`);
      assert.ok(negado.message, `bloqueio sem motivo: ${comando}`);
    }
    const alvo = path.join(RAIZ, 'arquivo-de-teste.txt');
    assert.equal(decidir(hermes('write_file', { path: alvo, content: 'x' }), { settingsPath: SETTINGS_REAL, bancoPath }).action, 'block');
    const commit = decidir(hermes('terminal', { command: 'git commit -m x' }), { settingsPath: SETTINGS_REAL, bancoPath });
    assert.equal(commit.action, 'block');
    assert.ok(commit.message);
  });
});

function settingsComAsk(extraAsk = []) {
  const autorizacao = path.join(__dirname, 'autorizacao-gate.js');
  return {
    permissions: { deny: [], ask: extraAsk },
    hooks: {
      PreToolUse: [{
        matcher: 'Bash',
        hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(autorizacao)}` }],
      }],
    },
  };
}

test('aprovação da sessão é de uso único e não vem do ambiente do gateway', () => {
  const comando = 'git commit -m x';
  comSettings(settingsComAsk(), (settingsPath) => {
    comSessaoExecutor('phati-executor-123-456', ({ bancoPath, sessoesDir, aprovadosDir }) => {
      fs.mkdirSync(aprovadosDir);
      const arquivo = path.join(aprovadosDir, 'phati-executor-123-456');
      fs.writeFileSync(arquivo, `${comando}\n`);
      // Primeira chamada usa e consome a aprovação: o arquivo fica sem o comando.
      assert.equal(decidir(hermes('terminal', { command: comando }), { settingsPath, bancoPath, sessoesDir, aprovadosDir }), null);
      assert.equal(fs.readFileSync(arquivo, 'utf8'), '');
      // A mesma aprovação não autoriza uma segunda execução do comando.
      const repetido = decidir(hermes('terminal', { command: comando }), { settingsPath, bancoPath, sessoesDir, aprovadosDir });
      assert.equal(repetido.action, 'approve');
      // Sem arquivo, o ambiente do gateway (compartilhado) também não aprova.
      const anterior = process.env.PHATI_APROVADOS;
      process.env.PHATI_APROVADOS = comando;
      try {
        const semArquivo = decidir(hermes('terminal', { command: comando }), { settingsPath, bancoPath, sessoesDir, aprovadosDir });
        assert.equal(semArquivo.action, 'approve');
      } finally {
        if (anterior === undefined) delete process.env.PHATI_APROVADOS;
        else process.env.PHATI_APROVADOS = anterior;
      }
    });
  });
});

test('aprovação falha fechado quando outra chamada já consome o arquivo', () => {
  const comando = 'git status';
  comSettings(settingsComAsk(['Bash(git status:*)']), (settingsPath) => {
    comSessaoExecutor('phati-executor-123-456', ({ bancoPath, sessoesDir, aprovadosDir }) => {
      fs.mkdirSync(aprovadosDir);
      const arquivo = path.join(aprovadosDir, 'phati-executor-123-456');
      fs.writeFileSync(arquivo, `${comando}\n`);
      fs.mkdirSync(`${arquivo}.lock`);
      const bloqueado = decidir(hermes('terminal', { command: comando }), { settingsPath, bancoPath, sessoesDir, aprovadosDir });
      assert.equal(bloqueado.action, 'block');
      assert.match(bloqueado.message, /consumir a aprovação/);
    });
  });
});

test('regra ask do settings respeita a aprovação da sessão (e a consome)', () => {
  // Comando que só a regra ask do settings pergunta (o autorizacao-gate não pergunta por ele),
  // para medir o caminho da regra ask, não o `APROVACAO_PENDENTE` do hook.
  const comando = 'git status';
  comSettings(settingsComAsk(['Bash(git status:*)']), (settingsPath) => {
    comSessaoExecutor('phati-executor-123-456', ({ bancoPath, sessoesDir, aprovadosDir }) => {
      fs.mkdirSync(aprovadosDir);
      const arquivo = path.join(aprovadosDir, 'phati-executor-123-456');
      fs.writeFileSync(arquivo, `${comando}\n`);
      assert.equal(decidir(hermes('terminal', { command: comando }), { settingsPath, bancoPath, sessoesDir, aprovadosDir }), null);
      assert.equal(fs.readFileSync(arquivo, 'utf8'), '');
      const repetido = decidir(hermes('terminal', { command: comando }), { settingsPath, bancoPath, sessoesDir, aprovadosDir });
      assert.equal(repetido.action, 'approve');
      assert.match(repetido.message, /regra ask/);
    });
  });
});

test('a aprovação é lida fora do HERMES_HOME: gateway e wrapper com valores diferentes se encontram', () => {
  const comando = 'git commit -m x';
  const anterior = process.env.HERMES_HOME;
  comSettings(settingsComAsk(), (settingsPath) => {
    comSessaoExecutor('phati-executor-123-456', ({ bancoPath, sessoesDir, aprovadosDir }) => {
      fs.mkdirSync(aprovadosDir);
      fs.writeFileSync(path.join(aprovadosDir, 'phati-executor-123-456'), `${comando}\n`);
      process.env.HERMES_HOME = aprovadosDir; // valor do gateway, diferente do wrapper
      try {
        assert.equal(decidir(hermes('terminal', { command: comando }), { settingsPath, bancoPath, sessoesDir, aprovadosDir }), null);
      } finally {
        if (anterior === undefined) delete process.env.HERMES_HOME;
        else process.env.HERMES_HOME = anterior;
      }
    });
  });
});

test('banco ausente ou sem a tabela sessions não marca ninguém (falha fechada)', () => {
  const alvo = path.join(RAIZ, 'arquivo-de-teste.txt');
  const semBanco = decidir(hermes('write_file', { path: alvo, content: 'x' }), {
    settingsPath: SETTINGS_REAL, bancoPath: '/inexistente/state.db',
  });
  assert.equal(semBanco.action, 'block');
  comBanco({}, (bancoPath) => {
    assert.equal(decidir(hermes('write_file', { path: alvo, content: 'x' }), { settingsPath: SETTINGS_REAL, bancoPath }).action, 'block');
  });
});

test('banco presente e ilegível bloqueia com motivo, em vez de tratar a sessão como não marcada', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-adaptador-hermes-corrompido-'));
  try {
    const bancoPath = path.join(dir, 'state.db');
    fs.writeFileSync(bancoPath, 'isto não é um banco sqlite');
    const v = decidir(hermes('terminal', { command: 'ls' }), { settingsPath: SETTINGS_REAL, bancoPath, sessoesDir: dir });
    assert.equal(v.action, 'block');
    assert.match(v.message, /estado da sessão do Hermes/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stdin usa HERMES_HOME/state.db e o marcador da sessão: título executor passa, título do Bot B bloqueia', () => {
  comBanco({ teste: 'phati-executor-123-456' }, (_bancoPath, dir) => {
    comWrapper(dir, 'phati-executor-123-456', ({ sessoesDir }) => {
      const env = {
        ...process.env,
        HERMES_HOME: dir,
        PHATI_HERMES_SESSOES_DIR: sessoesDir,
        PHATI_HERMES_APROVADOS_DIR: path.join(dir, 'aprovados'),
      };
      const saida = execFileSync(process.execPath, [ADAPTADOR], {
        input: JSON.stringify(hermes('write_file', { path: path.join(RAIZ, 'arquivo-de-teste.txt'), content: 'x' })),
        encoding: 'utf8', env,
      });
      assert.equal(saida, '');
    });
  });
  comBanco({ teste: ['Entender spec 017', 'llm'] }, (_bancoPath, dir) => {
    const env = {
      ...process.env,
      HERMES_HOME: dir,
      PHATI_HERMES_SESSOES_DIR: path.join(dir, 'sessoes'),
      PHATI_HERMES_APROVADOS_DIR: path.join(dir, 'aprovados'),
    };
    const saida = execFileSync(process.execPath, [ADAPTADOR], {
      input: JSON.stringify(hermes('write_file', { path: path.join(RAIZ, 'arquivo-de-teste.txt'), content: 'x' })),
      encoding: 'utf8', env,
    });
    assert.equal(JSON.parse(saida).action, 'block');
  });
});
