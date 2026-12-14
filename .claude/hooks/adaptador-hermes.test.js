#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { decidir, traduzir, casaBash, globParaRegex } = require('./adaptador-hermes.js');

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
    banco.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL, title_source TEXT NOT NULL)');
    const inserir = banco.prepare('INSERT INTO sessions (id, title, title_source) VALUES (?, ?, ?)');
    for (const [id, valor] of Object.entries(sessoes)) {
      const [titulo, fonte] = Array.isArray(valor) ? valor : [valor, 'user'];
      inserir.run(id, titulo, fonte);
    }
    banco.close();
    return fn(bancoPath, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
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

test('sessão com título phati-executor-<nonce> é executor: escrita no repositório passa', () => {
  comBanco({ teste: 'phati-executor-123-456' }, (bancoPath) => {
    const alvo = path.join(RAIZ, 'arquivo-de-teste.txt');
    assert.equal(decidir(hermes('write_file', { path: alvo, content: 'x' }), { settingsPath: SETTINGS_REAL, bancoPath }), null);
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

test('Hermes executor chama Claude por claude -p (passa pelo adaptador); Bot B é negado pelo gate de delegação', () => {
  comBanco({ teste: 'phati-executor-123-456' }, (bancoPath) => {
    assert.equal(decidir(hermes('terminal', { command: 'claude -p "responda ok"' }), { settingsPath: SETTINGS_REAL, bancoPath }), null);
  });
  comBanco({ teste: ['Entender spec 017', 'llm'] }, (bancoPath) => {
    const negado = decidir(hermes('terminal', { command: 'claude -p "responda ok"' }), { settingsPath: SETTINGS_REAL, bancoPath });
    assert.equal(negado.action, 'block');
    assert.match(negado.message, /delegar-executor-gate/);
  });
});

test('aprovação da sessão do executor vem do arquivo por título; ambiente do gateway não vale', () => {
  const autorizacao = path.join(__dirname, 'autorizacao-gate.js');
  const settings = {
    permissions: { deny: [], ask: [] },
    hooks: {
      PreToolUse: [{
        matcher: 'Bash',
        hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(autorizacao)}` }],
      }],
    },
  };
  const comando = 'git commit -m x';
  comSettings(settings, (settingsPath) => {
    comBanco({ teste: 'phati-executor-123-456' }, (bancoPath, dir) => {
      const aprovadosDir = path.join(dir, 'aprovados');
      fs.mkdirSync(aprovadosDir);
      const arquivo = path.join(aprovadosDir, 'phati-executor-123-456');
      fs.writeFileSync(arquivo, `${comando}\n`);
      assert.equal(decidir(hermes('terminal', { command: comando }), { settingsPath, bancoPath, aprovadosDir }), null);
      // Sem o arquivo, o ambiente do gateway não aprova.
      fs.rmSync(arquivo);
      const anterior = process.env.PHATI_APROVADOS;
      process.env.PHATI_APROVADOS = comando;
      try {
        const semArquivo = decidir(hermes('terminal', { command: comando }), { settingsPath, bancoPath, aprovadosDir });
        assert.equal(semArquivo.action, 'approve');
      } finally {
        if (anterior === undefined) delete process.env.PHATI_APROVADOS;
        else process.env.PHATI_APROVADOS = anterior;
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

test('stdin usa HERMES_HOME/state.db: título executor passa, título do Bot B bloqueia', () => {
  comBanco({ teste: 'phati-executor-123-456' }, (_bancoPath, dir) => {
    const env = { ...process.env, HERMES_HOME: dir };
    const saida = execFileSync(process.execPath, [ADAPTADOR], {
      input: JSON.stringify(hermes('write_file', { path: path.join(RAIZ, 'arquivo-de-teste.txt'), content: 'x' })),
      encoding: 'utf8', env,
    });
    assert.equal(saida, '');
  });
  comBanco({ teste: ['Entender spec 017', 'llm'] }, (_bancoPath, dir) => {
    const env = { ...process.env, HERMES_HOME: dir };
    const saida = execFileSync(process.execPath, [ADAPTADOR], {
      input: JSON.stringify(hermes('write_file', { path: path.join(RAIZ, 'arquivo-de-teste.txt'), content: 'x' })),
      encoding: 'utf8', env,
    });
    assert.equal(JSON.parse(saida).action, 'block');
  });
});
