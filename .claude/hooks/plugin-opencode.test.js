'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const plugin = require('./plugin-opencode.js');

const RAIZ = path.join(__dirname, '..', '..');

function fakeCtx(directory) {
  const hooks = {};
  const ctx = {
    location: { directory },
    tool: { hook: async (nome, cb) => { hooks[`tool:${nome}`] = cb; return { async dispose() {} }; } },
    session: {
      hook: async (nome, cb) => { hooks[`session:${nome}`] = cb; return { async dispose() {} }; },
      context: async () => [],
      synthetic: async () => {},
      _synthetic: [],
    },
    hooks,
  };
  return ctx;
}

function comEnv(env, fn) {
  const antigos = new Map(Object.keys(env).map((chave) => [chave, process.env[chave]]));
  for (const [chave, valor] of Object.entries(env)) {
    if (valor === undefined) delete process.env[chave];
    else process.env[chave] = valor;
  }
  try { return fn(); } finally {
    for (const [chave, valor] of antigos) {
      if (valor === undefined) delete process.env[chave];
      else process.env[chave] = valor;
    }
  }
}

test('instala os cinco hooks v2 e não registra em duplicidade no mesmo diretório', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-opencode-'));
  try {
    const ctx1 = fakeCtx(dir);
    const limpar1 = await plugin.instalar(ctx1);
    assert.deepEqual(Object.keys(ctx1.hooks).sort(), [
      'session:context', 'session:experimental.idle', 'session:prompt',
      'tool:execute.after', 'tool:execute.before',
    ]);
    const ctx2 = fakeCtx(dir);
    await plugin.instalar(ctx2);
    assert.deepEqual(Object.keys(ctx2.hooks), []);
    await limpar1();
    const ctx3 = fakeCtx(dir);
    await plugin.instalar(ctx3);
    assert.equal(Object.keys(ctx3.hooks).length, 5);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('PreToolUse nega edição do orquestrador e libera a do executor (PHATI_EXECUTOR_ATIVO=1)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-opencode-gate-'));
  try {
    for (const ativo of [undefined, '1']) {
      const ctx = fakeCtx(RAIZ);
      const limpar = await plugin.instalar(ctx);
      try {
        const evento = { tool: 'edit', input: { path: path.join(dir, 'x.txt'), oldString: 'a', newString: 'b' }, sessionID: 'ses_teste' };
        if (ativo === '1') {
          comEnv({ PHATI_EXECUTOR_ATIVO: '1' }, () => undefined);
          process.env.PHATI_EXECUTOR_ATIVO = '1';
          await ctx.hooks['tool:execute.before'](evento);
        } else {
          delete process.env.PHATI_EXECUTOR_ATIVO;
          await assert.rejects(() => ctx.hooks['tool:execute.before'](evento), /gate/);
        }
      } finally {
        delete process.env.PHATI_EXECUTOR_ATIVO;
        await limpar();
      }
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('PreToolUse envia hook_event_name e session_id real, sem inventar sessão', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-opencode-sessao-'));
  try {
    const chamadas = [];
    const ctx = fakeCtx(dir);
    const limpar = await plugin.instalar(ctx, {
      adaptar: (entrada) => { chamadas.push(entrada); return { decisao: 'allow' }; },
    });
    const antigos = {
      PHATI_SESSION_ID: process.env.PHATI_SESSION_ID,
      PHATI_EXECUTOR_ATIVO: process.env.PHATI_EXECUTOR_ATIVO,
    };
    const restaurar = () => {
      for (const [chave, valor] of Object.entries(antigos)) {
        if (valor === undefined) delete process.env[chave];
        else process.env[chave] = valor;
      }
    };
    try {
      delete process.env.PHATI_EXECUTOR_ATIVO;
      process.env.PHATI_SESSION_ID = 'sess-wrapper';
      await ctx.hooks['tool:execute.before']({ tool: 'edit', input: {}, sessionID: 'ses-opencode' });
      assert.equal(chamadas[0].hook_event_name, 'PreToolUse');
      assert.equal(chamadas[0].session_id, 'sess-wrapper');
      delete process.env.PHATI_SESSION_ID;
      await ctx.hooks['tool:execute.before']({ tool: 'edit', input: {}, sessionID: 'ses-opencode' });
      assert.equal(chamadas[1].session_id, 'ses-opencode');
      await ctx.hooks['tool:execute.before']({ tool: 'edit', input: {} });
      assert.equal(chamadas[2].session_id, null);
    } finally {
      restaurar();
      await limpar();
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('ferramenta sem mapeamento nega (falha fechada)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-opencode-ferramenta-'));
  try {
    const ctx = fakeCtx(dir);
    await plugin.instalar(ctx, { adaptar: () => ({ decisao: 'allow' }) });
    await assert.rejects(
      () => ctx.hooks['tool:execute.before']({ tool: 'ferramenta-desconhecida', input: {}, sessionID: 's1' }),
      /sem gate/,
    );
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('PostToolUse, UserPromptSubmit e context injetam contexto pendente', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-opencode-eventos-'));
  try {
    const ctx = fakeCtx(dir);
    const chamadas = [];
    let resposta = { decisao: 'allow', motivo: null, additionalContext: 'ctx-post' };
    await plugin.instalar(ctx, {
      adaptar: () => ({ decisao: 'allow' }),
      adaptarEvento: (evento, payload) => { chamadas.push([evento, payload]); return resposta; },
    });
    await ctx.hooks['tool:execute.after']({
      tool: 'question', status: 'completed', sessionID: 's1',
      input: { questions: [{ question: 'Qual?', header: 'Q', options: [{ label: 'A', description: 'a' }] }] },
      result: { answers: { 'Qual?': 'A' } },
    });
    assert.equal(chamadas[0][0], 'PostToolUse');
    assert.equal(chamadas[0][1].tool_name, 'AskUserQuestion');
    assert.deepEqual(chamadas[0][1].tool_response, { answers: { 'Qual?': 'A' } });
    const ev = { sessionID: 's1', system: [] };
    await ctx.hooks['session:context'](ev);
    assert.match(ev.system[0].text, /ctx-post/);
    const ev2 = { sessionID: 's1', system: [] };
    await ctx.hooks['session:context'](ev2);
    assert.deepEqual(ev2.system, []);

    resposta = { decisao: 'allow', motivo: null, additionalContext: 'ctx-prompt' };
    await ctx.hooks['session:prompt']({ sessionID: 's2', prompt: { text: 'oi' } });
    assert.equal(chamadas[1][0], 'UserPromptSubmit');
    const ev3 = { sessionID: 's2', system: [] };
    await ctx.hooks['session:context'](ev3);
    assert.equal(ev3.system[0].text, 'ctx-prompt');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Stop usa experimental.idle: bloqueio admite synthetic uma vez e prompt rearma', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-opencode-stop-'));
  try {
    const ctx = fakeCtx(dir);
    const sinteticos = [];
    ctx.session.synthetic = async (x) => { sinteticos.push(x); };
    ctx.session.context = async () => ([
      { type: 'assistant', content: [{ type: 'text', text: 'resposta longa' }] },
    ]);
    const chamadas = [];
    let resposta = { decisao: 'block', motivo: 'reescreva', additionalContext: '' };
    await plugin.instalar(ctx, {
      adaptar: () => ({ decisao: 'allow' }),
      adaptarEvento: (evento, payload) => { chamadas.push([evento, payload]); return resposta; },
    });
    await ctx.hooks['session:experimental.idle']({ sessionID: 's1' });
    assert.equal(chamadas[0][0], 'Stop');
    assert.equal(chamadas[0][1].last_assistant_message, 'resposta longa');
    assert.equal(chamadas[0][1].stop_hook_active, false);
    assert.deepEqual(sinteticos, [{ sessionID: 's1', text: 'reescreva' }]);
    await ctx.hooks['session:experimental.idle']({ sessionID: 's1' });
    assert.equal(chamadas[1][1].stop_hook_active, true);
    assert.equal(sinteticos.length, 1);
    await ctx.hooks['session:prompt']({ sessionID: 's1', prompt: { text: 'novo' } });
    resposta = { decisao: 'allow', motivo: null, additionalContext: '' };
    await ctx.hooks['session:experimental.idle']({ sessionID: 's1' });
    assert.equal(chamadas.at(-1)[1].stop_hook_active, false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('mapeia MCP context7/phati-executor e pergunta OpenCode para AskUserQuestion', () => {
  assert.equal(plugin.mapearFerramenta('context7_resolve_library_id'), 'mcp__context7__resolve_library_id');
  assert.equal(plugin.mapearFerramenta('phati-executor_phati_executor'), 'mcp__phati-executor__phati_executor');
  assert.equal(plugin.mapearFerramenta('question'), 'AskUserQuestion');
  assert.equal(plugin.mapearFerramenta('desconhecida'), null);
  assert.deepEqual(plugin.converterRespostaPergunta({ question: 'Q', options: [] }, { answers: { Q: 'A' } }), { answers: { Q: 'A' } });
});
