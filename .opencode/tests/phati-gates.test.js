'use strict';

// Testes do plugin OpenCode do projeto, em .opencode/plugins/phati-gates.js.
// O plugin é ESM e delega ao núcleo .claude/hooks/plugin-opencode.js; o teste cobre o export real
// (id e setup) e o gate de edição pelo adaptador real.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');

const PLUGIN = path.join(__dirname, '..', 'plugins', 'phati-gates.js');
const RAIZ = path.join(__dirname, '..', '..');

async function carregar() {
  const url = `${pathToFileURL(PLUGIN).href}?t=${Date.now()}-${Math.random()}`;
  return (await import(url)).default;
}

function fakeCtx(directory) {
  const hooks = {};
  return {
    hooks,
    location: { directory },
    tool: {
      hook: async (nome, cb) => {
        hooks[`tool:${nome}`] = cb;
        return { async dispose() {} };
      },
    },
    session: {
      hook: async (nome, cb) => {
        hooks[`session:${nome}`] = cb;
        return { async dispose() {} };
      },
      context: async () => [],
      synthetic: async () => {},
    },
  };
}

test('plugin exporta id e setup instala os hooks v2', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-gates-'));
  const mod = await carregar();
  assert.equal(mod.id, 'phati.gates');
  const ctx = fakeCtx(dir);
  const limpar = await mod.setup(ctx);
  try {
    assert.deepEqual(Object.keys(ctx.hooks).sort(), [
      'session:context', 'session:experimental.idle', 'session:prompt',
      'tool:execute.after', 'tool:execute.before',
    ]);
  } finally {
    await limpar();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('execute.before nega edição sem executor ativo e libera com PHATI_EXECUTOR_ATIVO=1', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-gates-gate-'));
  const mod = await carregar();
  const ctx = fakeCtx(RAIZ);
  const limpar = await mod.setup(ctx);
  const antigo = process.env.PHATI_EXECUTOR_ATIVO;
  try {
    delete process.env.PHATI_EXECUTOR_ATIVO;
    const evento = { tool: 'edit', input: { path: path.join(dir, 'x.txt'), oldString: 'a', newString: 'b' }, sessionID: 'ses_teste' };
    await assert.rejects(() => ctx.hooks['tool:execute.before'](evento), /gate/);

    process.env.PHATI_EXECUTOR_ATIVO = '1';
    await ctx.hooks['tool:execute.before'](evento);

    await assert.rejects(
      () => ctx.hooks['tool:execute.before']({ tool: 'desconhecida', input: {}, sessionID: 'ses_teste' }),
      /sem gate/,
    );
  } finally {
    if (antigo === undefined) delete process.env.PHATI_EXECUTOR_ATIVO;
    else process.env.PHATI_EXECUTOR_ATIVO = antigo;
    await limpar();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
