'use strict';

// Testes do plugin instalado em ~/.config/phati-opencode-deepseek/plugin-gates.js.
// O marcador __PHATI_RAIZ__ é trocado num diretório temporário para isolar o adaptador.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');

const PLUGIN = path.join(__dirname, 'plugin-gates.js');
const RAIZ = path.join(__dirname, '..', '..');

async function comEnvAsync(env, fn) {
  const antigos = new Map(Object.keys(env).map((chave) => [chave, process.env[chave]]));
  for (const [chave, valor] of Object.entries(env)) {
    if (valor === undefined) delete process.env[chave];
    else process.env[chave] = valor;
  }
  try { return await fn(); } finally {
    for (const [chave, valor] of antigos) {
      if (valor === undefined) delete process.env[chave];
      else process.env[chave] = valor;
    }
  }
}

async function carregarComStub(dir) {
  const raiz = path.join(dir, 'raiz');
  const hooksDir = path.join(raiz, '.claude/hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  fs.writeFileSync(path.join(hooksDir, 'adaptador-executor.js'), `
'use strict';
module.exports = {
  adaptar(entrada) {
    if (typeof globalThis.__phatiStubAdaptar !== 'function') throw new Error('stub ausente');
    return globalThis.__phatiStubAdaptar(entrada);
  },
};
`);
  const fonte = fs.readFileSync(PLUGIN, 'utf8').split('__PHATI_RAIZ__').join(JSON.stringify(raiz));
  const arquivo = path.join(raiz, 'plugin-gates.mjs');
  fs.writeFileSync(arquivo, fonte);
  return import(`${pathToFileURL(arquivo).href}?t=${Date.now()}-${Math.random()}`);
}

async function carregarReal(dir) {
  const fonte = fs.readFileSync(PLUGIN, 'utf8').split('__PHATI_RAIZ__').join(JSON.stringify(RAIZ));
  const arquivo = path.join(dir, 'plugin-real.mjs');
  fs.writeFileSync(arquivo, fonte);
  return import(`${pathToFileURL(arquivo).href}?t=${Date.now()}-${Math.random()}`);
}

async function montar(mod, directory) {
  const hooks = {};
  await mod.default.setup({
    location: { directory },
    tool: {
      hook: async (nome, cb) => {
        hooks[nome] = cb;
        return { async dispose() {} };
      },
    },
  });
  return hooks;
}

async function montarComSessao(mod, directory) {
  const hooks = {};
  const hooksSessao = {};
  await mod.default.setup({
    location: { directory },
    tool: {
      hook: async (nome, cb) => {
        hooks[nome] = cb;
        return { async dispose() {} };
      },
    },
    session: {
      hook: async (nome, cb) => {
        hooksSessao[nome] = cb;
        return { async dispose() {} };
      },
    },
  });
  return { hooks, hooksSessao };
}

test('execute.before nega e permite com hook_event_name e a sessão real fornecida', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-plugin-harness-'));
  try {
    const mod = await carregarComStub(dir);
    const hooks = await montar(mod, dir);
    const chamadas = [];
    let resposta = { decisao: 'deny', motivo: 'negado no gate' };
    globalThis.__phatiStubAdaptar = (entrada) => {
      chamadas.push(entrada);
      return resposta;
    };

    await comEnvAsync({ PHATI_SESSION_ID: 'sess-wrapper' }, async () => {
      await assert.rejects(
        async () => hooks['execute.before']({
          tool: 'edit',
          input: { path: path.join(dir, 'x.txt'), oldString: 'a', newString: 'b' },
          sessionID: 'ses-opencode',
        }),
        /negado no gate/,
      );
    });
    assert.equal(chamadas[0].hook_event_name, 'PreToolUse');
    assert.equal(chamadas[0].session_id, 'sess-wrapper');
    assert.equal(chamadas[0].tool_name, 'Edit');
    assert.equal(chamadas[0].tool_input.file_path, path.join(dir, 'x.txt'));

    resposta = { decisao: 'allow', updatedInput: { command: 'rtk ls' } };
    const evento = { tool: 'shell', input: { command: 'ls', description: 'listar' }, sessionID: 'ses-opencode' };
    await comEnvAsync({ PHATI_SESSION_ID: undefined }, async () => {
      await hooks['execute.before'](evento);
    });
    assert.equal(chamadas[1].hook_event_name, 'PreToolUse');
    assert.equal(chamadas[1].session_id, 'ses-opencode');
    assert.equal(chamadas[1].tool_name, 'Bash');
    assert.equal(evento.input.command, 'rtk ls');

    resposta = { decisao: 'allow' };
    await comEnvAsync({ PHATI_SESSION_ID: undefined }, async () => {
      await hooks['execute.before']({ tool: 'shell', input: { command: 'ls' } });
    });
    assert.equal(chamadas[2].session_id, null);

    await assert.rejects(
      async () => hooks['execute.before']({ tool: 'ferramenta-desconhecida', input: {}, sessionID: 'ses-opencode' }),
      /sem gate/,
    );
  } finally {
    delete globalThis.__phatiStubAdaptar;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('execute.before trata question como AskUserQuestion e mapeia o formato das perguntas', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-plugin-harness-question-'));
  try {
    const mod = await carregarComStub(dir);
    const hooks = await montar(mod, dir);
    const chamadas = [];
    let resposta = { decisao: 'deny', motivo: 'pergunta negada no gate' };
    globalThis.__phatiStubAdaptar = (entrada) => {
      chamadas.push(entrada);
      return resposta;
    };

    const pergunta = { question: 'Qual a cor?', header: 'Cor', options: [{ label: 'Azul', description: 'azul' }], multiple: false };
    await comEnvAsync({ PHATI_SESSION_ID: 'sess-question' }, async () => {
      await assert.rejects(
        async () => hooks['execute.before']({
          tool: 'question',
          input: { questions: [pergunta] },
          sessionID: 'ses-opencode',
        }),
        /pergunta negada no gate/,
      );
    });
    assert.equal(chamadas[0].hook_event_name, 'PreToolUse');
    assert.equal(chamadas[0].session_id, 'sess-question');
    assert.equal(chamadas[0].tool_name, 'AskUserQuestion');
    assert.deepEqual(chamadas[0].tool_input, { questions: [pergunta] });

    resposta = { decisao: 'allow' };
    await comEnvAsync({ PHATI_SESSION_ID: undefined }, async () => {
      await hooks['execute.before']({
        tool: 'question',
        input: { question: 'Pergunta única?', header: 'Única', options: [{ label: 'Sim', description: 'sim' }] },
        sessionID: 'ses-opencode',
      });
    });
    assert.equal(chamadas[1].tool_name, 'AskUserQuestion');
    assert.deepEqual(chamadas[1].tool_input, { questions: [{
      question: 'Pergunta única?', header: 'Única', options: [{ label: 'Sim', description: 'sim' }],
    }] });

    await comEnvAsync({ PHATI_SESSION_ID: undefined }, async () => {
      await hooks['execute.before']({
        tool: 'question',
        input: [pergunta],
        sessionID: 'ses-opencode',
      });
    });
    assert.equal(chamadas[2].tool_name, 'AskUserQuestion');
    assert.deepEqual(chamadas[2].tool_input, { questions: [pergunta] });
  } finally {
    delete globalThis.__phatiStubAdaptar;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('execute.before integrado nega edição sem executor e permite com executor ativo', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-plugin-harness-integracao-'));
  try {
    const mod = await carregarReal(dir);
    const hooks = await montar(mod, RAIZ);
    const evento = {
      tool: 'edit',
      input: { path: path.join(dir, 'x.txt'), oldString: 'a', newString: 'b' },
      sessionID: 'ses-integracao',
    };
    await comEnvAsync({ PHATI_EXECUTOR_ATIVO: undefined }, async () => {
      await assert.rejects(async () => hooks['execute.before'](evento), /gate/);
    });
    await comEnvAsync({ PHATI_EXECUTOR_ATIVO: '1', PHATI_SESSION_ID: 'sess-integracao' }, async () => {
      await hooks['execute.before'](evento);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('execute.before entrega additionalContext no hook context da sessão', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-plugin-harness-contexto-'));
  try {
    const mod = await carregarComStub(dir);
    const { hooks, hooksSessao } = await montarComSessao(mod, dir);
    globalThis.__phatiStubAdaptar = () => ({ decisao: 'allow', additionalContext: 'lembrete do gate' });
    await hooks['execute.before']({ tool: 'shell', input: { command: 'node --test' }, sessionID: 'ses-ctx' });
    assert.equal(typeof hooksSessao.context, 'function');
    const ev = { sessionID: 'ses-ctx', system: [] };
    await hooksSessao.context(ev);
    assert.equal(ev.system.length, 1);
    assert.equal(ev.system[0].type, 'text');
    assert.match(ev.system[0].text, /lembrete do gate/);
    const ev2 = { sessionID: 'ses-ctx', system: [] };
    await hooksSessao.context(ev2);
    assert.deepEqual(ev2.system, []);
    const evOutra = { sessionID: 'ses-outra', system: [] };
    await hooksSessao.context(evOutra);
    assert.deepEqual(evOutra.system, []);
  } finally {
    delete globalThis.__phatiStubAdaptar;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('execute.before integrado entrega o lembrete-suite-teste ao contexto da sessão', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-plugin-harness-lembrete-'));
  try {
    const mod = await carregarReal(dir);
    const { hooks, hooksSessao } = await montarComSessao(mod, RAIZ);
    await comEnvAsync({
      PHATI_EXECUTOR_ATIVO: '1',
      PHATI_SESSION_ID: undefined,
      PHATI_SUITE_LOCAL: 'mantenedor',
      PHATI_APROVADOS: 'node --test',
    }, async () => {
      await hooks['execute.before']({ tool: 'shell', input: { command: 'node --test' }, sessionID: 'ses-lembrete' });
    });
    const ev = { sessionID: 'ses-lembrete', system: [] };
    await hooksSessao.context(ev);
    assert.ok(ev.system.some((bloco) => /suíte completa/.test(bloco.text)), JSON.stringify(ev.system));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
