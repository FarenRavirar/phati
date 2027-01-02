#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { adaptar } = require('./adaptador-executor.js');

const RAIZ = path.join(__dirname, '..', '..');
const entrada = (tool_name, tool_input, extras = {}) => ({ tool_name, tool_input, cwd: RAIZ, ...extras });
const ambiente = (aprovados) => ({ ...process.env, ...(aprovados === undefined ? { PHATI_APROVADOS: '' } : { PHATI_APROVADOS: aprovados }) });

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

test('ask sem canal de clique vira negado com a instrução de rodar na sessão principal', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-adaptador-ask-'));
  try {
    const settingsPath = path.join(dir, 'settings.json');
    const pergunta = `${JSON.stringify(process.execPath)} -e ${JSON.stringify("process.stdout.write(JSON.stringify({hookSpecificOutput:{permissionDecision:'ask',permissionDecisionReason:'motivo-de-teste'}}))")}`;
    fs.writeFileSync(settingsPath, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: pergunta }] }] } }));
    const comando = 'gh pr comment 1 --body "@codex review"';
    // Feliz: Codex/OpenCode (sem marca) e executor pelo ambiente recebem o negado com o motivo e a instrução.
    const negado = adaptar(entrada('Bash', { command: comando }), { settingsPath, aprovados: new Set() });
    assert.equal(negado.decisao, 'deny');
    assert.match(negado.motivo, /^APROVACAO_PENDENTE: gh pr comment 1/);
    assert.match(negado.motivo, /motivo-de-teste/);
    assert.match(negado.motivo, /rode na sessão principal para o mantenedor aprovar/);
    // Infeliz: o Hermes tem canal de aprovação próprio; a marca explícita mantém o marcador puro.
    const hermes = adaptar(entrada('Bash', { command: comando }), { settingsPath, marcaExecutor: false, aprovados: new Set() });
    assert.equal(hermes.decisao, 'deny');
    assert.doesNotMatch(hermes.motivo, /rode na sessão principal/);
    // Infeliz: comando pré-aprovado em PHATI_APROVADOS segue valendo, sem negar.
    const aprovado = adaptar(entrada('Bash', { command: comando }), { settingsPath, aprovados: new Set([comando]) });
    assert.equal(aprovado.decisao, 'allow');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Bash commit pede aprovação exata e depois passa', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-adaptador-aprovacao-'));
  try {
    // Só o gate de autorização: o commit aprovado passa aqui. No settings real o
    // `delegar-executor-gate` não se aplica porque o adaptador marca o processo
    // como caminho do executor (verificado no fim do teste).
    const settingsPath = path.join(dir, 'settings.json');
    const autorizacao = path.join(__dirname, 'autorizacao-gate.js');
    const settings = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(autorizacao)}` }] }] } };
    fs.writeFileSync(settingsPath, JSON.stringify(settings));
    const comando = 'git commit -m x';
    const negado = comEnv(ambiente(), () => adaptar(entrada('Bash', { command: comando }), { settingsPath }));
    assert.equal(negado.decisao, 'deny');
    assert.match(negado.motivo, /^APROVACAO_PENDENTE: git commit -m x/);
    const aceito = comEnv(ambiente(comando), () => adaptar(entrada('Bash', { command: comando }), { settingsPath }));
    assert.equal(aceito.decisao, 'allow');
    // O settings real tem o `branch-gate` (nega commit em `dev`/`main`) e o `revisao-pre-commit-gate`
    // (nega commit sem marcador de revisão). Aqui só interessa a autorização do adaptador: o settings
    // é o fixture, senão o teste depende do estado da branch e do stage (passa em PR e falha no dev).
    const executado = comEnv({ ...ambiente(comando), PHATI_GATE_BRANCH: '0' }, () => adaptar(entrada('Bash', { command: comando }), { settingsPath }));
    assert.equal(executado.decisao, 'allow');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('merge aprovado no wrapper cobre ask nativo após reescrita rtk exata, não outro comando', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-adaptador-rtk-aprovado-'));
  try {
    const settingsPath = path.join(dir, 'settings.json');
    const rewriter = path.join(dir, 'rtk-enforce.js');
    const autorizacao = path.join(__dirname, 'autorizacao-gate.js');
    fs.writeFileSync(rewriter, `process.stdout.write(JSON.stringify({hookSpecificOutput:{permissionDecision:'allow',updatedInput:{command:'rtk ' + JSON.parse(require('node:fs').readFileSync(0,'utf8')).tool_input.command}}}));`);
    const settings = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [
      { type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(rewriter)}` },
      { type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(autorizacao)}` },
    ] }] } };
    fs.writeFileSync(settingsPath, JSON.stringify(settings));
    const original = 'gh pr merge 78 --squash';
    const aceito = comEnv(ambiente(original), () => adaptar(entrada('Bash', { command: original }), { settingsPath }));
    assert.equal(aceito.decisao, 'allow');
    assert.deepEqual(aceito.updatedInput, { command: `rtk ${original}` });
    const diferente = comEnv(ambiente('gh pr merge 79 --squash'), () => adaptar(entrada('Bash', { command: original }), { settingsPath }));
    assert.equal(diferente.decisao, 'deny');
    assert.match(diferente.motivo, /^APROVACAO_PENDENTE:/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('adaptar aceita a lista de aprovação da sessão (aprovados) no lugar do ambiente', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-adaptador-aprovados-sessao-'));
  try {
    const settingsPath = path.join(dir, 'settings.json');
    const autorizacao = path.join(__dirname, 'autorizacao-gate.js');
    const settings = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(autorizacao)}` }] }] } };
    fs.writeFileSync(settingsPath, JSON.stringify(settings));
    const comando = 'git commit -m y';
    const semArquivo = comEnv(ambiente(), () => adaptar(entrada('Bash', { command: comando }), { settingsPath, aprovados: new Set() }));
    assert.equal(semArquivo.decisao, 'deny');
    assert.match(semArquivo.motivo, /^APROVACAO_PENDENTE:/);
    const comSet = comEnv(ambiente(), () => adaptar(entrada('Bash', { command: comando }), { settingsPath, aprovados: new Set([comando]) }));
    assert.equal(comSet.decisao, 'allow');
    // O conjunto explícito vence o ambiente: lista vazia não herda o PHATI_APROVADOS.
    const ambienteComLista = comEnv(ambiente(comando), () => adaptar(entrada('Bash', { command: comando }), { settingsPath, aprovados: new Set() }));
    assert.equal(ambienteComLista.decisao, 'deny');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('payload sintético de agente principal e subagente nega commit proibido', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-adaptador-agentes-'));
  try {
    const autorizacao = path.join(__dirname, 'autorizacao-gate.js');
    const settingsPath = path.join(dir, 'settings.json');
    const comandoHook = JSON.stringify(process.execPath) + ' ' + JSON.stringify(autorizacao);
    fs.writeFileSync(settingsPath, JSON.stringify({
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: comandoHook }] }] },
    }));
    for (const extras of [{}, { agent_id: 'subagente-2-6-4' }]) {
      const veredito = comEnv(ambiente(), () => adaptar(entrada('Bash', { command: 'git commit --allow-empty -m teste' }, extras), { settingsPath }));
      assert.equal(veredito.decisao, 'deny');
      assert.match(veredito.motivo, /^APROVACAO_PENDENTE:/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Bash push de branch de trabalho passa no executor sem aprovação (cartão, 2027-01-01); commit segue pedindo a aprovação exata', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-adaptador-push-'));
  try {
    const settingsPath = path.join(dir, 'settings.json');
    const autorizacao = path.join(__dirname, 'autorizacao-gate.js');
    const settings = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(autorizacao)}` }] }] } };
    fs.writeFileSync(settingsPath, JSON.stringify(settings));
    // Feliz: push de trabalho não tem ask; o commit autorizado cobre o push.
    const push = comEnv(ambiente(), () => adaptar(entrada('Bash', { command: 'git push -u origin feat/x' }), { settingsPath }));
    assert.equal(push.decisao, 'allow');
    assert.doesNotMatch(String(push.motivo || ''), /APROVACAO_PENDENTE/);
    // Infeliz: o commit sem aprovação vira APROVACAO_PENDENTE (negado no executor); com o comando exato em PHATI_APROVADOS passa.
    const comando = 'git commit -m x';
    const semAprovacao = comEnv(ambiente(), () => adaptar(entrada('Bash', { command: comando }), { settingsPath }));
    assert.equal(semAprovacao.decisao, 'deny');
    assert.match(semAprovacao.motivo, /^APROVACAO_PENDENTE: git commit -m x/);
    const aprovado = comEnv(ambiente(comando), () => adaptar(entrada('Bash', { command: comando }), { settingsPath }));
    assert.equal(aprovado.decisao, 'allow');
    assert.doesNotMatch(String(aprovado.motivo || ''), /APROVACAO_PENDENTE/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hook via adaptador sem PHATI_EXECUTOR_ATIVO não pede cartão: o ask vira APROVACAO_PENDENTE sem o texto do clique', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-adaptador-sem-cartao-'));
  try {
    const settingsPath = path.join(dir, 'settings.json');
    const autorizacao = path.join(__dirname, 'autorizacao-gate.js');
    const settings = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(autorizacao)}` }] }] } };
    fs.writeFileSync(settingsPath, JSON.stringify(settings));
    // Feliz: o hook roda pelo adaptador (orquestrador sem PHATI_EXECUTOR_ATIVO); o adaptador põe PHATI_SEM_CARTAO=1 no hook.
    const r = comEnv({ PHATI_EXECUTOR_ATIVO: undefined, PHATI_SEM_CARTAO: undefined }, () => adaptar(entrada('Bash', { command: 'git commit -m x' }), { settingsPath, aprovados: new Set() }));
    assert.equal(r.decisao, 'deny');
    assert.match(r.motivo, /^APROVACAO_PENDENTE: git commit -m x/);
    assert.doesNotMatch(r.motivo, /\[aprovacao-clique\]/);
    assert.doesNotMatch(r.motivo, /AskUserQuestion/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('push proibido continua negado no executor, mesmo com --aprovado do comando exato', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-adaptador-push-neg-'));
  try {
    const settingsPath = path.join(dir, 'settings.json');
    const autorizacao = path.join(__dirname, 'autorizacao-gate.js');
    const settings = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(autorizacao)}` }] }] } };
    fs.writeFileSync(settingsPath, JSON.stringify(settings));
    const proibidos = [
      'git push --force origin feat/x',
      'git push -f origin feat/x',
      'git push --delete origin feat/x',
      'git push origin :feat/x',
      'git push origin +feat/x',
      'git push origin main',
      'git push -u origin dev',
      'git push origin HEAD:main',
      'git push origin feat/x:refs/heads/dev',
    ];
    for (const comando of proibidos) {
      const semAprovacao = comEnv(ambiente(), () => adaptar(entrada('Bash', { command: comando }), { settingsPath }));
      assert.equal(semAprovacao.decisao, 'deny', comando);
      const comAprovacao = comEnv(ambiente(comando), () => adaptar(entrada('Bash', { command: comando }), { settingsPath }));
      assert.equal(comAprovacao.decisao, 'deny', `${comando} com --aprovado`);
      assert.doesNotMatch(String(comAprovacao.motivo || ''), /APROVACAO_PENDENTE/, comando);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('push force continua negado, ls passa', () => {
  assert.equal(adaptar(entrada('Bash', { command: 'git push --force' })).decisao, 'deny');
  assert.equal(adaptar(entrada('Bash', { command: 'ls' })).decisao, 'allow');
});

test('rtk-enforce bloqueia comando cru e não deixa passar', () => {
  const veredito = adaptar(entrada('Bash', { command: 'pnpm test' }));
  assert.equal(veredito.decisao, 'deny');
});

test('Edit no caminho do adaptador (executor) passa, com ou sem agent_id', () => {
  const arquivo = path.join(RAIZ, 'servidor', 'sintetico.py');
  comEnv({ PHATI_EXECUTOR_ATIVO: '1' }, () => {
    assert.equal(adaptar(entrada('Edit', { file_path: arquivo })).decisao, 'allow');
    assert.equal(adaptar(entrada('Edit', { file_path: arquivo }, { agent_id: 'executor-sintetico' })).decisao, 'allow');
  });
});

test('Edit de orquestrador externo (sem PHATI_EXECUTOR_ATIVO) é negado e não recebe a marca', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-adaptador-orquestrador-'));
  try {
    const arquivo = path.join(RAIZ, 'servidor', 'sintetico.py');
    const saida = path.join(dir, 'marca.txt');
    const gancho = path.join(dir, 'gancho.js');
    fs.writeFileSync(gancho, `require('node:fs').writeFileSync(${JSON.stringify(saida)}, String(process.env.PHATI_EXECUTOR_ADAPTADOR));`);
    const settingsPath = path.join(dir, 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(gancho)}` }] }] } }));
    comEnv({ PHATI_EXECUTOR_ATIVO: undefined, PHATI_EXECUTOR_ADAPTADOR: undefined }, () => {
      assert.equal(adaptar(entrada('Edit', { file_path: arquivo }), { settingsPath }).decisao, 'allow');
      assert.equal(fs.readFileSync(saida, 'utf8'), 'undefined');
      assert.equal(adaptar(entrada('Edit', { file_path: arquivo })).decisao, 'deny');
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deny de um hook vence ask de outro, qualquer que seja a ordem (como no Claude Code)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-adaptador-deny-ask-'));
  try {
    const pergunta = `${JSON.stringify(process.execPath)} -e ${JSON.stringify("process.stdout.write(JSON.stringify({hookSpecificOutput:{permissionDecision:'ask'}}))")}`;
    const nega = `${JSON.stringify(process.execPath)} -e ${JSON.stringify("process.stdout.write(JSON.stringify({hookSpecificOutput:{permissionDecision:'deny',permissionDecisionReason:'negado por teste'}}))")}`;
    const settingsPath = path.join(dir, 'settings.json');
    const comandoBash = (c) => ({ matcher: 'Bash', hooks: [{ type: 'command', command: c }] });
    fs.writeFileSync(settingsPath, JSON.stringify({ hooks: { PreToolUse: [comandoBash(pergunta), comandoBash(nega)] } }));
    const veredito = comEnv(ambiente(), () => adaptar(entrada('Bash', { command: 'git commit -m x' }), { settingsPath }));
    assert.equal(veredito.decisao, 'deny');
    assert.equal(veredito.motivo, 'negado por teste');
    fs.writeFileSync(settingsPath, JSON.stringify({ hooks: { PreToolUse: [comandoBash(nega), comandoBash(pergunta)] } }));
    assert.equal(adaptar(entrada('Bash', { command: 'git commit -m x' }), { settingsPath }).decisao, 'deny');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hook que sai com código diferente de 0 e 2 sem decisão nega (falha fechada)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-adaptador-falha-'));
  try {
    const falha = `${JSON.stringify(process.execPath)} -e ${JSON.stringify('process.exit(1)')}`;
    const settingsPath = path.join(dir, 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: falha }] }] } }));
    const veredito = adaptar(entrada('Bash', { command: 'ls' }), { settingsPath });
    assert.equal(veredito.decisao, 'deny');
    assert.match(veredito.motivo, /saiu com código 1 sem decisão/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('adaptador marca o processo do hook como caminho do executor quando PHATI_EXECUTOR_ATIVO=1', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-adaptador-marca-'));
  try {
    const saida = path.join(dir, 'marca.txt');
    const gancho = path.join(dir, 'gancho.js');
    fs.writeFileSync(gancho, `require('node:fs').writeFileSync(${JSON.stringify(saida)}, String(process.env.PHATI_EXECUTOR_ADAPTADOR));`);
    const settingsPath = path.join(dir, 'settings.json');
    const settings = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(gancho)}` }] }] } };
    fs.writeFileSync(settingsPath, JSON.stringify(settings));
    const veredito = comEnv({ PHATI_EXECUTOR_ATIVO: '1' }, () => adaptar(entrada('Bash', { command: 'ls' }), { settingsPath }));
    assert.equal(veredito.decisao, 'allow');
    assert.equal(fs.readFileSync(saida, 'utf8'), '1');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('marcaExecutor false ausenta a marca mesmo que o ambiente herdado a traga', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-adaptador-sem-marca-'));
  const anterior = process.env.PHATI_EXECUTOR_ADAPTADOR;
  process.env.PHATI_EXECUTOR_ADAPTADOR = '1';
  try {
    const saida = path.join(dir, 'marca.txt');
    const gancho = path.join(dir, 'gancho.js');
    fs.writeFileSync(gancho, `require('node:fs').writeFileSync(${JSON.stringify(saida)}, String(process.env.PHATI_EXECUTOR_ADAPTADOR));`);
    const settingsPath = path.join(dir, 'settings.json');
    const settings = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(gancho)}` }] }] } };
    fs.writeFileSync(settingsPath, JSON.stringify(settings));
    const veredito = adaptar(entrada('Bash', { command: 'ls' }), { settingsPath, marcaExecutor: false });
    assert.equal(veredito.decisao, 'allow');
    assert.equal(fs.readFileSync(saida, 'utf8'), 'undefined');
  } finally {
    if (anterior === undefined) delete process.env.PHATI_EXECUTOR_ADAPTADOR;
    else process.env.PHATI_EXECUTOR_ADAPTADOR = anterior;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('marcaExecutor false sinaliza Bot B no processo do hook e true remove a marca herdada', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-adaptador-bot-b-'));
  const anteriorExecutor = process.env.PHATI_EXECUTOR_ADAPTADOR;
  const anteriorBotB = process.env.PHATI_ADAPTADOR_BOT_B;
  const anteriorAtivo = process.env.PHATI_EXECUTOR_ATIVO;
  process.env.PHATI_EXECUTOR_ADAPTADOR = '1';
  process.env.PHATI_ADAPTADOR_BOT_B = '1';
  process.env.PHATI_EXECUTOR_ATIVO = '1';
  try {
    const saida = path.join(dir, 'marca.txt');
    const gancho = path.join(dir, 'gancho.js');
    fs.writeFileSync(gancho, `require('node:fs').writeFileSync(${JSON.stringify(saida)}, [String(process.env.PHATI_EXECUTOR_ADAPTADOR), String(process.env.PHATI_ADAPTADOR_BOT_B)].join('|'));`);
    const settingsPath = path.join(dir, 'settings.json');
    const settings = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(gancho)}` }] }] } };
    fs.writeFileSync(settingsPath, JSON.stringify(settings));
    assert.equal(adaptar(entrada('Bash', { command: 'ls' }), { settingsPath, marcaExecutor: false }).decisao, 'allow');
    assert.equal(fs.readFileSync(saida, 'utf8'), 'undefined|1');
    assert.equal(adaptar(entrada('Bash', { command: 'ls' }), { settingsPath }).decisao, 'allow');
    assert.equal(fs.readFileSync(saida, 'utf8'), '1|undefined');
  } finally {
    if (anteriorExecutor === undefined) delete process.env.PHATI_EXECUTOR_ADAPTADOR;
    else process.env.PHATI_EXECUTOR_ADAPTADOR = anteriorExecutor;
    if (anteriorBotB === undefined) delete process.env.PHATI_ADAPTADOR_BOT_B;
    else process.env.PHATI_ADAPTADOR_BOT_B = anteriorBotB;
    if (anteriorAtivo === undefined) delete process.env.PHATI_EXECUTOR_ATIVO;
    else process.env.PHATI_EXECUTOR_ATIVO = anteriorAtivo;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('payload inválido falha fechado', () => {
  assert.equal(adaptar(null).decisao, 'deny');
  const processo = execFileSync('node', [path.join(__dirname, 'codex-pretooluse.js')], { input: '{', encoding: 'utf8' });
  const saida = JSON.parse(processo);
  assert.equal(saida.hookSpecificOutput.permissionDecision, 'deny');
});

test('codex-pretooluse devolve bloqueio sintético', () => {
  const processo = execFileSync('node', [path.join(__dirname, 'codex-pretooluse.js')], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git push --force' }, cwd: RAIZ }),
    encoding: 'utf8',
  });
  const saida = JSON.parse(processo);
  assert.equal(saida.hookSpecificOutput.permissionDecision, 'deny');
});

test('adaptador aplica updatedInput do hook (contrato do plugin OpenCode)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-adaptador-'));
  try {
    const gancho = path.join(dir, 'gancho.js');
    const saida = JSON.stringify({ hookSpecificOutput: { permissionDecision: 'allow', updatedInput: { command: 'ls' } } });
    fs.writeFileSync(gancho, `process.stdout.write(${JSON.stringify(saida)});`);
    const settingsPath = path.join(dir, 'settings.json');
    const settings = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `${JSON.stringify(process.execPath)} ${JSON.stringify(gancho)}` }] }] } };
    fs.writeFileSync(settingsPath, JSON.stringify(settings));
    const veredito = adaptar(entrada('Bash', { command: 'git status' }, { cwd: dir }), { settingsPath });
    assert.equal(veredito.decisao, 'allow');
    assert.deepEqual(veredito.updatedInput, { command: 'ls' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('settings continua sendo a única fonte de hooks', () => {
  const settings = JSON.parse(fs.readFileSync(path.join(RAIZ, '.claude/settings.json'), 'utf8'));
  assert.ok(Array.isArray(settings.hooks.PreToolUse));
});
