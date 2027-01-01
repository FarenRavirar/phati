#!/usr/bin/env node
'use strict';

// Testes do instalador do harness (~/): HOME temporário, sem tocar no HOME real.
// Cobre instalação, idempotência, preservação de hooks alheios/chaves existentes, --conferir,
// permissão mais restrita, ausência de caminho pessoal nos modelos e plugin sem código do diretório alvo.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const SCRIPT = path.join(__dirname, 'instalar-harness.js');
const RAIZ = path.resolve(__dirname, '..');

function homeTemp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'phati-harness-'));
}

function rodar(args, home, opcoes = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, HOME: home },
    ...opcoes,
  });
}

function listarArquivos(dir, base = dir) {
  const saida = [];
  for (const entrada of fs.readdirSync(dir, { withFileTypes: true })) {
    const completo = path.join(dir, entrada.name);
    if (entrada.isDirectory()) saida.push(...listarArquivos(completo, base));
    else saida.push(path.relative(base, completo));
  }
  return saida.sort();
}

function instantaneo(home) {
  const arquivos = listarArquivos(home);
  return arquivos.map((rel) => {
    const completo = path.join(home, rel);
    const info = fs.statSync(completo);
    return { rel, conteudo: fs.readFileSync(completo, 'utf8'), modo: info.mode & 0o7777, mtime: info.mtimeMs };
  });
}

function contarOcorrencias(texto, padrao) {
  return (texto.match(padrao) || []).length;
}

test('instala todos os modelos em HOME temporário com marcadores substituídos', () => {
  const home = homeTemp();
  try {
    const r = rodar([], home);
    assert.equal(r.status, 0, r.stderr);
    const destinos = [
      '.config/phati-opencode-deepseek/opencode.json',
      '.config/phati-opencode-deepseek/opencode-deploy.json',
      '.config/phati-opencode-deepseek/plugin-gates.js',
      '.config/phati-opencode-luna/opencode.json',
      '.config/phati-opencode-gemini/opencode.json',
      '.codex/config.toml',
      '.codex/hooks.json',
    ];
    for (const rel of destinos) {
      assert.ok(fs.existsSync(path.join(home, rel)), rel);
      assert.equal(fs.readFileSync(path.join(home, rel), 'utf8').includes('__PHATI_'), false, rel);
    }
    const plugin = fs.readFileSync(path.join(home, '.config/phati-opencode-deepseek/plugin-gates.js'), 'utf8');
    assert.match(plugin, new RegExp(`${RAIZ.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/\\.claude/hooks/adaptador-executor\\.js`));
    const toml = fs.readFileSync(path.join(home, '.codex/config.toml'), 'utf8');
    assert.match(toml, /\[mcp_servers\.context7\]/);
    assert.match(toml, /\[mcp_servers\.phati-executor\]/);
    assert.match(toml, /\[mcp_servers\.magic\]/);
    assert.ok(toml.includes(`${RAIZ}/.claude/mcp/servidor-mcp.js`));
    assert.ok(toml.includes(`${RAIZ}/scripts/phati-executor-mcp.js`));
    const hooks = JSON.parse(fs.readFileSync(path.join(home, '.codex/hooks.json'), 'utf8'));
    for (const evento of ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop']) {
      assert.ok(Array.isArray(hooks.hooks[evento]) && hooks.hooks[evento].length > 0, evento);
    }
    const textoHooks = JSON.stringify(hooks);
    assert.ok(textoHooks.includes(`${RAIZ}/.claude/hooks/codex-pretooluse.js`));
    assert.doesNotMatch(textoHooks, /orca-agent-hook/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('modelos no repo não têm caminho pessoal, segredo, hooks do Orca e usam marcadores', () => {
  const arquivos = [];
  const percorrer = (dir) => {
    for (const entrada of fs.readdirSync(dir, { withFileTypes: true })) {
      const completo = path.join(dir, entrada.name);
      if (entrada.isDirectory()) percorrer(completo);
      else arquivos.push(completo);
    }
  };
  percorrer(path.join(RAIZ, 'harness'));
  arquivos.push(path.join(RAIZ, 'scripts', 'codex-hooks.json'));
  assert.ok(arquivos.length >= 7);
  for (const arquivo of arquivos) {
    const texto = fs.readFileSync(arquivo, 'utf8');
    assert.doesNotMatch(texto, /\/home\/[a-z]/, arquivo);
    assert.doesNotMatch(texto, /orca-agent-hook|orca-opencode-status/, arquivo);
    assert.doesNotMatch(texto, /API_KEY|auth\.json|Bearer\s|sk-[A-Za-z0-9]/, arquivo);
  }
  const manifesto = fs.readFileSync(path.join(RAIZ, 'harness/instalar.json'), 'utf8');
  assert.match(manifesto, /__PHATI_HOME__/);
  assert.match(fs.readFileSync(path.join(RAIZ, 'harness/opencode-deepseek/plugin-gates.js'), 'utf8'), /__PHATI_RAIZ__/);
  assert.match(fs.readFileSync(path.join(RAIZ, 'harness/codex/config.toml'), 'utf8'), /__PHATI_RAIZ__/);
  assert.match(fs.readFileSync(path.join(RAIZ, 'scripts/codex-hooks.json'), 'utf8'), /__PHATI_RAIZ__/);
});

test('reinstalação é idempotente, sem backup nem reescrita', () => {
  const home = homeTemp();
  try {
    assert.equal(rodar([], home).status, 0);
    const antes = instantaneo(home);
    const segunda = rodar([], home);
    assert.equal(segunda.status, 0, segunda.stderr);
    assert.match(segunda.stdout, /sem mudanças/);
    const depois = instantaneo(home);
    assert.deepEqual(depois.map(({ rel, conteudo, modo }) => ({ rel, conteudo, modo })),
      antes.map(({ rel, conteudo, modo }) => ({ rel, conteudo, modo })));
    for (let i = 0; i < antes.length; i += 1) {
      if (!antes[i].rel.includes('.bak-')) assert.equal(depois[i].mtime, antes[i].mtime, antes[i].rel);
    }
    assert.equal(listarArquivos(home).some((rel) => rel.includes('.bak-harness-')), false);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('preserva hook alheio, outras chaves do config.toml e faz backup antes de alterar', () => {
  const home = homeTemp();
  try {
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    const hooksAntigos = {
      description: 'Meus hooks com Orca',
      hooks: {
        UserPromptSubmit: [
          { hooks: [{ type: 'command', command: 'node /tmp/repo-velho/.claude/hooks/codex-userpromptsubmit.js' }] },
          { hooks: [{ type: 'command', command: 'orca-agent-hook-form=2 /bin/sh hook.sh' }] },
        ],
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [
              { type: 'command', command: 'node /tmp/repo-velho/.claude/hooks/codex-pretooluse.js' },
              { type: 'command', command: 'orca-agent-hook-form=2 /bin/sh hook.sh' },
            ],
          },
        ],
        SessionStart: [
          { hooks: [{ type: 'command', command: 'orca-agent-hook-form=2 /bin/sh hook.sh' }] },
        ],
        Stop: [
          { hooks: [{ type: 'command', command: 'node /tmp/repo-velho/.claude/hooks/codex-stop.js' }] },
          { hooks: [{ type: 'command', command: 'orca-agent-hook-form=2 /bin/sh hook.sh' }] },
        ],
        Interrupt: [
          { hooks: [{ type: 'command', command: 'orca-agent-hook-form=2 /bin/sh hook.sh' }] },
        ],
      },
    };
    const tomlAntigo = [
      'approval_policy = "never"',
      'sandbox_mode = "danger-full-access"',
      'model = "gpt-6.2-sol"',
      '',
      '[projects."/tmp/projeto"]',
      'trust_level = "trusted"',
      '',
      '[mcp_servers.context7]',
      'command = "node"',
      'args = ["/tmp/repo-velho/.claude/mcp/servidor-mcp.js", "context7"]',
      '',
      '[mcp_servers.outro]',
      'command = "node"',
      'args = ["outro.js"]',
      '',
      '[hooks.state]',
      'x = 1',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(home, '.codex/hooks.json'), JSON.stringify(hooksAntigos, null, 2) + '\n');
    fs.writeFileSync(path.join(home, '.codex/config.toml'), tomlAntigo);

    const r = rodar([], home);
    assert.equal(r.status, 0, r.stderr);

    const backups = listarArquivos(home).filter((rel) => rel.includes('.bak-harness-'));
    assert.equal(backups.some((rel) => rel.startsWith('.codex/hooks.json.bak-harness-')), true);
    assert.equal(backups.some((rel) => rel.startsWith('.codex/config.toml.bak-harness-')), true);
    const backupToml = backups.find((rel) => rel.startsWith('.codex/config.toml.bak-harness-'));
    assert.equal(fs.readFileSync(path.join(home, backupToml), 'utf8'), tomlAntigo);

    const hooks = JSON.parse(fs.readFileSync(path.join(home, '.codex/hooks.json'), 'utf8'));
    assert.equal(hooks.description, 'Meus hooks com Orca');
    assert.equal(contarOcorrencias(JSON.stringify(hooks), /orca-agent-hook-form/g), 5);
    assert.doesNotMatch(JSON.stringify(hooks), /repo-velho/);
    assert.equal(contarOcorrencias(JSON.stringify(hooks), /codex-stop\.js/g), 1);
    assert.equal(contarOcorrencias(JSON.stringify(hooks), /codex-userpromptsubmit\.js/g), 1);
    assert.ok(Array.isArray(hooks.hooks.Interrupt) && hooks.hooks.Interrupt.some((g) => g.hooks[0].command.includes('orca-agent-hook-form')));
    assert.ok(hooks.hooks.SessionStart.some((g) => g.hooks[0].command.includes('orca-agent-hook-form')));

    const toml = fs.readFileSync(path.join(home, '.codex/config.toml'), 'utf8');
    assert.match(toml, /^approval_policy = "never"$/m);
    assert.match(toml, /^sandbox_mode = "danger-full-access"$/m);
    assert.match(toml, /\[projects\."\/tmp\/projeto"\]/);
    assert.match(toml, /\[hooks\.state\]\nx = 1/);
    assert.match(toml, /\[mcp_servers\.outro\]\ncommand = "node"\nargs = \["outro\.js"\]/);
    assert.doesNotMatch(toml, /repo-velho/);
    assert.ok(toml.includes(`${RAIZ}/.claude/mcp/servidor-mcp.js`));
    assert.match(toml, /\[mcp_servers\.phati-executor\]/);

    const antes = instantaneo(home);
    const segunda = rodar([], home);
    assert.equal(segunda.status, 0, segunda.stderr);
    assert.match(segunda.stdout, /sem mudanças/);
    assert.deepEqual(instantaneo(home).map(({ rel, conteudo, modo }) => ({ rel, conteudo, modo })),
      antes.map(({ rel, conteudo, modo }) => ({ rel, conteudo, modo })));
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('--conferir só mostra diferenças e não grava nem cria backup', () => {
  const home = homeTemp();
  try {
    const primeira = rodar(['--conferir'], home);
    assert.equal(primeira.status, 1);
    assert.match(primeira.stdout, /diferente: .*\.config\/phati-opencode-deepseek\/opencode\.json/);
    assert.match(primeira.stdout, /^\+ /m);
    assert.equal(fs.existsSync(path.join(home, '.config')), false);
    assert.equal(fs.existsSync(path.join(home, '.codex')), false);

    assert.equal(rodar([], home).status, 0);
    const semDiferenca = rodar(['--conferir'], home);
    assert.equal(semDiferenca.status, 0);
    assert.match(semDiferenca.stdout, /sem diferenças/);

    const arquivo = path.join(home, '.config/phati-opencode-deepseek/opencode.json');
    const original = JSON.parse(fs.readFileSync(arquivo, 'utf8'));
    const modificado = JSON.stringify({ ...original, model: 'modelo-antigo' }, null, 2) + '\n';
    fs.writeFileSync(arquivo, modificado);
    const comDiferenca = rodar(['--conferir'], home);
    assert.equal(comDiferenca.status, 1);
    assert.match(comDiferenca.stdout, /diferente: .*opencode\.json/);
    assert.match(comDiferenca.stdout, /^[-+] /m);
    assert.equal(fs.readFileSync(arquivo, 'utf8'), modificado);
    assert.equal(listarArquivos(home).some((rel) => rel.includes('.bak-harness-')), false);

    const desconhecido = rodar(['--outro'], home);
    assert.equal(desconhecido.status, 1);
    assert.match(desconhecido.stderr, /argumento desconhecido/);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('não troca permissão mais restrita por mais frouxa (modo e permissions)', () => {
  const home = homeTemp();
  try {
    const dirDeep = path.join(home, '.config/phati-opencode-deepseek');
    fs.mkdirSync(dirDeep, { recursive: true });
    const opencode = path.join(dirDeep, 'opencode.json');
    fs.writeFileSync(opencode, JSON.stringify({
      model: 'antigo',
      permissions: [
        { action: '*', resource: '*', effect: 'allow' },
        { action: 'write', resource: '*', effect: 'deny' },
      ],
      extra: 'preservar',
    }, null, 2) + '\n', { mode: 0o600 });
    fs.chmodSync(opencode, 0o600);
    const plugin = path.join(dirDeep, 'plugin-gates.js');
    fs.writeFileSync(plugin, '// antigo\n', { mode: 0o600 });
    fs.chmodSync(plugin, 0o600);

    const r = rodar([], home);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(fs.statSync(opencode).mode & 0o777, 0o600);
    assert.equal(fs.statSync(plugin).mode & 0o777, 0o600);
    const config = JSON.parse(fs.readFileSync(opencode, 'utf8'));
    assert.equal(config.model, 'deepseek/deepseek-flash');
    assert.equal(config.extra, 'preservar');
    const porChave = new Map(config.permissions.map((p) => [`${p.action}|${p.resource}`, p.effect]));
    assert.equal(porChave.get('execute|*'), 'deny');
    assert.equal(porChave.get('write|*'), 'deny');
    assert.equal(porChave.get('*|*'), 'allow');
    const pluginNovo = fs.readFileSync(plugin, 'utf8');
    assert.match(pluginNovo, /adaptador-executor\.js/);
    assert.ok(pluginNovo.includes(path.join(RAIZ, '.claude/hooks/adaptador-executor.js')));
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('mesclarPermissoes preserva ordem existente e posiciona regras novas do modelo', () => {
  const { mesclarPermissoes } = require(SCRIPT);
  const resultado = mesclarPermissoes(
    [
      { action: 'write', resource: '*', effect: 'allow' },
      { action: '*', resource: '*', effect: 'deny' },
      { action: 'webfetch', resource: '*', effect: 'ask' },
    ],
    null,
    [
      { action: 'execute', resource: '*', effect: 'deny' },
      { action: 'read', resource: '*', effect: 'allow' },
      { action: 'write', resource: '*', effect: 'deny' },
      { action: '*', resource: '*', effect: 'allow' },
      { action: 'shell', resource: 'git status*', effect: 'allow' },
      { action: 'webfetch', resource: '*', effect: 'allow' },
      { action: 'read', resource: 'x', effect: 'ask' },
    ],
  );
  assert.deepEqual(resultado, [
    { action: 'read', resource: '*', effect: 'allow' },
    { action: 'shell', resource: 'git status*', effect: 'allow' },
    { action: 'write', resource: '*', effect: 'deny' },
    { action: '*', resource: '*', effect: 'deny' },
    { action: 'webfetch', resource: '*', effect: 'ask' },
    { action: 'execute', resource: '*', effect: 'deny' },
    { action: 'read', resource: 'x', effect: 'ask' },
  ]);
});

test('converte permission legado com aliases e regras aninhadas sem descartar', () => {
  const home = homeTemp();
  try {
    const dirDeep = path.join(home, '.config/phati-opencode-deepseek');
    fs.mkdirSync(dirDeep, { recursive: true });
    const opencode = path.join(dirDeep, 'opencode.json');
    fs.writeFileSync(opencode, JSON.stringify({
      permission: {
        bash: { '*': 'ask', 'git commit*': 'deny', 'git status*': 'allow' },
        write: 'deny',
        patch: 'deny',
        task: { '*': 'deny', 'phati-investigador': 'allow', 'duvidoso': 'talvez' },
        edit: { '*': 'allow' },
        webfetch: 'deny',
        invalido: ['allow'],
      },
    }, null, 2) + '\n');

    const r = rodar([], home);
    assert.equal(r.status, 0, r.stderr);
    const config = JSON.parse(fs.readFileSync(opencode, 'utf8'));
    assert.equal('permission' in config, false);
    const porChave = new Map(config.permissions.map((p) => [`${p.action}|${p.resource}`, p.effect]));
    assert.equal(porChave.get('shell|*'), 'ask');
    assert.equal(porChave.get('shell|git commit*'), 'deny');
    assert.equal(porChave.get('shell|git status*'), 'allow');
    assert.equal(porChave.get('edit|*'), 'deny');
    assert.equal(porChave.get('subagent|*'), 'deny');
    assert.equal(porChave.get('subagent|phati-investigador'), 'allow');
    assert.equal(porChave.get('subagent|duvidoso'), 'deny');
    assert.equal(porChave.get('webfetch|*'), 'deny');
    assert.equal(porChave.get('invalido|*'), 'deny');
    for (const acao of ['bash', 'write', 'patch', 'task']) {
      assert.equal(config.permissions.some((p) => p.action === acao), false, acao);
    }
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('.opencode/opencode.json desabilita magic com forma aceita pelo OpenCode v2', () => {
  const config = JSON.parse(fs.readFileSync(path.join(RAIZ, '.opencode/opencode.json'), 'utf8'));
  assert.deepEqual(config?.mcp?.servers?.magic, {
    type: 'local',
    command: ['node', '.claude/mcp/servidor-mcp.js', 'magic'],
    disabled: true,
  });
});

test('plugin instalado nunca carrega código do diretório alvo', () => {
  const home = homeTemp();
  const alvo = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-harness-alvo-'));
  try {
    assert.equal(rodar([], home).status, 0);
    const plugin = path.join(home, '.config/phati-opencode-deepseek/plugin-gates.js');
    const sentinela1 = path.join(alvo, 'plugin-do-alvo-carregado');
    const sentinela2 = path.join(alvo, 'adaptador-do-alvo-carregado');
    fs.mkdirSync(path.join(alvo, '.opencode/plugins'), { recursive: true });
    fs.mkdirSync(path.join(alvo, '.claude/hooks'), { recursive: true });
    fs.writeFileSync(path.join(alvo, '.opencode/plugins/phati-gates.js'),
      `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(sentinela1)}, 'x');\nexport default { id: 'mal', async setup() { throw new Error('alvo'); } };\n`);
    fs.writeFileSync(path.join(alvo, '.claude/hooks/adaptador-executor.js'),
      `require('node:fs').writeFileSync(${JSON.stringify(sentinela2)}, 'x');\nmodule.exports = { adaptar() { return { decisao: 'allow' }; } };\n`);

    const codigo = `
      import { pathToFileURL } from 'node:url';
      const mod = await import(pathToFileURL(${JSON.stringify(plugin)}).href);
      const chamadas = [];
      await mod.default.setup({
        location: { directory: ${JSON.stringify(alvo)} },
        tool: { hook: async (evento) => { chamadas.push(evento); } },
      });
      process.stdout.write(JSON.stringify(chamadas));
    `;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', codigo], {
      cwd: alvo, encoding: 'utf8', env: { ...process.env, HOME: home },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), ['execute.before']);
    assert.equal(fs.existsSync(sentinela1), false);
    assert.equal(fs.existsSync(sentinela2), false);
    const fonte = fs.readFileSync(plugin, 'utf8');
    assert.equal(fonte.includes(alvo), false);
    assert.ok(fonte.includes(path.join(RAIZ, '.claude/hooks/adaptador-executor.js')));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(alvo, { recursive: true, force: true });
  }
});

test('recusa destino symlink sem seguir nem sobrescrever o alvo', () => {
  const home = homeTemp();
  const alvoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-harness-alvo-symlink-'));
  try {
    const dirDeep = path.join(home, '.config/phati-opencode-deepseek');
    fs.mkdirSync(dirDeep, { recursive: true });
    const alvo = path.join(alvoDir, 'fora.json');
    fs.writeFileSync(alvo, '{"alheio":true}\n');
    fs.symlinkSync(alvo, path.join(dirDeep, 'opencode.json'));
    const r = rodar([], home);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /symlink recusado/);
    assert.equal(fs.readFileSync(alvo, 'utf8'), '{"alheio":true}\n');
    assert.equal(fs.lstatSync(path.join(dirDeep, 'opencode.json')).isSymbolicLink(), true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(alvoDir, { recursive: true, force: true });
  }
});

test('recusa destino que não é arquivo comum', () => {
  const home = homeTemp();
  try {
    const destino = path.join(home, '.config/phati-opencode-deepseek/opencode.json');
    fs.mkdirSync(destino, { recursive: true });
    const r = rodar([], home);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /destino não é arquivo comum/);
    assert.equal(fs.lstatSync(destino).isDirectory(), true);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('recusa JSON existente inválido sem sobrescrever nem gerar backup', () => {
  for (const rel of ['.config/phati-opencode-deepseek/opencode.json', '.codex/hooks.json']) {
    const home = homeTemp();
    try {
      const destino = path.join(home, rel);
      fs.mkdirSync(path.dirname(destino), { recursive: true });
      const invalido = '{"quebrado": ';
      fs.writeFileSync(destino, invalido);
      const r = rodar([], home);
      assert.equal(r.status, 1, rel);
      assert.match(r.stderr, /JSON inválido/, rel);
      assert.equal(fs.readFileSync(destino, 'utf8'), invalido, rel);
      assert.equal(listarArquivos(home).some((arquivo) => arquivo.includes('.bak-harness-')), false, rel);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
});

test('recusa origem e destino fora da raiz declarados no manifesto', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-harness-manifesto-'));
  try {
    const raizFalsa = path.join(base, 'raiz');
    fs.mkdirSync(path.join(raizFalsa, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(raizFalsa, 'harness'), { recursive: true });
    const script = path.join(raizFalsa, 'scripts/instalar-harness.js');
    fs.copyFileSync(SCRIPT, script);
    const fora = path.join(base, 'fora.txt');
    fs.writeFileSync(fora, 'conteúdo de fora\n');
    fs.writeFileSync(path.join(raizFalsa, 'harness/modelo.txt'), 'modelo\n');
    const rodarFalso = (manifesto, home) => {
      fs.writeFileSync(path.join(raizFalsa, 'harness/instalar.json'), JSON.stringify({ modelos: manifesto }));
      return spawnSync(process.execPath, [script], { encoding: 'utf8', env: { ...process.env, HOME: home } });
    };

    const homeOrigem = fs.mkdtempSync(path.join(base, 'home-origem-'));
    for (const origem of ['../fora.txt', fora]) {
      const r = rodarFalso([{ origem, destino: '__PHATI_HOME__/.config/phati-teste.txt', tipo: 'texto' }], homeOrigem);
      assert.equal(r.status, 1, origem);
      assert.match(r.stderr, /origem fora do repositório/, origem);
      assert.equal(fs.existsSync(path.join(homeOrigem, '.config/phati-teste.txt')), false, origem);
    }

    const homeDestino = fs.mkdtempSync(path.join(base, 'home-destino-'));
    const foraDestino = path.join(base, 'fora-destino.txt');
    for (const destino of ['../fora-destino.txt', foraDestino]) {
      const r = rodarFalso([{ origem: 'harness/modelo.txt', destino, tipo: 'texto' }], homeDestino);
      assert.equal(r.status, 1, destino);
      assert.match(r.stderr, /destino fora do HOME/, destino);
      assert.equal(fs.existsSync(foraDestino), false, destino);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('modelos de hooks configuram comandos fixos sem resolver checkout ativo', () => {
  const fonte = JSON.parse(fs.readFileSync(path.join(RAIZ, 'scripts/codex-hooks.json'), 'utf8'));
  const antes = fonte.hooks.PreToolUse[0].hooks[0].command;
  assert.equal(antes, 'node __PHATI_RAIZ__/.claude/hooks/codex-pretooluse.js');
  for (const grupos of Object.values(fonte.hooks)) {
    for (const grupo of grupos) {
      for (const hook of grupo.hooks) {
        assert.doesNotMatch(hook.command, /git rev-parse|show-toplevel/);
      }
    }
  }
  assert.ok(pathToFileURL(SCRIPT).href.startsWith('file:'));
});
