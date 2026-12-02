// Suíte do executor-padrao-gate. Rodar: `node --test .claude/hooks/executor-padrao-gate.test.js`.
//
// Cobre os dois modos (UserPromptSubmit e PreToolUse), o caminho feliz e o infeliz
// de cada regra, e o estado em disco com HOME temporário. Ponta a ponta pelo stdin,
// que é o que o Claude Code de fato executa.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const gate = require('./executor-padrao-gate.js');

const HOOK = path.join(__dirname, 'executor-padrao-gate.js');
const ID = 'sessao-teste-123';
// Fora do pico por padrão: sem isso a suíte dependeria da hora real.
const AGORA_FORA_PICO = '2026-12-02T12:00:00Z';

function homeTemp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'executor-padrao-'));
}

function rodar(payload, home, envExtra = {}) {
  return spawnSync(process.execPath, [HOOK], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    env: { ...process.env, HOME: home, PHATI_AGORA_UTC: AGORA_FORA_PICO, ...envExtra },
    encoding: 'utf8',
    timeout: 5000,
  });
}

function prompt(home, id, texto) {
  return rodar({ hook_event_name: 'UserPromptSubmit', session_id: id, prompt: texto }, home);
}

function pre(home, id, tool_name, tool_input, envExtra = {}) {
  return rodar({ hook_event_name: 'PreToolUse', session_id: id, tool_name, tool_input }, home, envExtra);
}

function ler(home, id) {
  const p = path.join(home, '.claude', 'state', 'executor-padrao', `${id}.json`);
  if (!fs.existsSync(p)) return null;
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function motivo(r) {
  assert.equal(r.status, 0, r.stderr);
  assert.notEqual(r.stdout.trim(), '', 'esperava um deny e veio vazio');
  const saida = JSON.parse(r.stdout);
  assert.equal(saida.hookSpecificOutput.permissionDecision, 'deny');
  return saida.hookSpecificOutput.permissionDecisionReason;
}

function permitido(r) {
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '', `esperava permitir e veio: ${r.stdout}`);
}

// --- UserPromptSubmit: leitura do padrão ----------------------------------

test('grava padrão deepseek por todas as frases previstas', () => {
  const frases = [
    'use deepseek como padrão',
    'defina deepseek como padrão',
    'deepseek como padrão deste chat',
    'a partir do próximo use deepseek',
    'a partir de agora use deepseek',
  ];
  for (const frase of frases) {
    const home = homeTemp();
    prompt(home, ID, frase);
    assert.deepEqual(ler(home, ID), { padrao: 'deepseek', pedido_tarefa: null }, frase);
  }
});

test('luna e gpt viram codex', () => {
  const comLuna = homeTemp();
  prompt(comLuna, ID, 'use luna como padrão');
  assert.equal(ler(comLuna, ID).padrao, 'codex');

  const comGpt = homeTemp();
  prompt(comGpt, ID, 'use gpt como padrão');
  assert.equal(ler(comGpt, ID).padrao, 'codex');
});

test('desfaz o padrão', () => {
  const home = homeTemp();
  prompt(home, ID, 'use deepseek como padrão');
  assert.equal(ler(home, ID).padrao, 'deepseek');

  prompt(home, ID, 'desfaça o padrão');
  assert.equal(ler(home, ID).padrao, null);

  prompt(home, ID, 'use codex como padrão');
  prompt(home, ID, 'sem padrão');
  assert.equal(ler(home, ID).padrao, null);
});

test('interpretarPrompt separa padrão, pedido, desfazer e silêncio', () => {
  assert.deepEqual(gate.interpretarPrompt('use luna como padrão'), { mudou: true, padrao: 'codex', pedido_tarefa: null });
  assert.deepEqual(gate.interpretarPrompt('use haiku'), { mudou: true, pedido_tarefa: 'haiku' });
  assert.deepEqual(gate.interpretarPrompt('sem padrão'), { mudou: true, padrao: null });
  assert.deepEqual(gate.interpretarPrompt('bom dia'), { mudou: true, pedido_tarefa: null });
  assert.equal(gate.interpretarPrompt('o deepseek falhou').mudou, false);
});

// --- PreToolUse: Agent -----------------------------------------------------

test('Agent executor é negado com padrão deepseek', () => {
  const home = homeTemp();
  prompt(home, ID, 'use deepseek como padrão');

  const razao = motivo(pre(home, ID, 'Agent', { subagent_type: 'executor' }));
  assert.match(razao, /deepseek/);
  assert.match(razao, /phati-executor-deepseek/);
  assert.match(razao, /não troque de executor por conta própria/);

  motivo(pre(home, ID, 'Agent', { subagent_type: 'ajudante-haiku' }));
});

test('Agent de outros subagentes é permitido', () => {
  const home = homeTemp();
  prompt(home, ID, 'use deepseek como padrão');
  for (const sub of ['web-fetch', 'Explore', 'Plan']) {
    permitido(pre(home, ID, 'Agent', { subagent_type: sub }));
  }
});

// --- PreToolUse: Bash ------------------------------------------------------

test('Bash com wrapper errado é negado; wrapper certo passa', () => {
  const home = homeTemp();
  prompt(home, ID, 'use deepseek como padrão');

  const razao = motivo(pre(home, ID, 'Bash', {
    command: 'phati-executor-codex /home/ubuntu/phati-dev "tarefa"',
  }));
  assert.match(razao, /deepseek/);

  permitido(pre(home, ID, 'Bash', {
    command: 'phati-executor-deepseek /home/ubuntu/phati-dev "tarefa"',
  }));
});

test('forma antiga com timeout é negada; forma nova com --aprovado passa', () => {
  const home = homeTemp();
  prompt(home, ID, 'use deepseek como padrão');

  const velho = motivo(pre(home, ID, 'Bash', {
    command: 'phati-executor-deepseek /home/ubuntu/phati-dev 600 "tarefa"',
  }));
  assert.match(velho, /uso: phati-executor-deepseek/);
  assert.match(velho, /\(sem timeout\)/);

  // Negada mesmo quando o wrapper não é o efetivo.
  const velhoCodex = motivo(pre(home, ID, 'Bash', {
    command: 'phati-executor-codex /home/ubuntu/phati-dev 600 "tarefa"',
  }));
  assert.match(velhoCodex, /uso: phati-executor-codex/);

  permitido(pre(home, ID, 'Bash', {
    command: "phati-executor-deepseek --aprovado 'git status' /home/ubuntu/phati-dev \"tarefa\"",
  }));
});

test('analisarInvocacoes respeita --aprovado e detecta o timeout', () => {
  const nova = gate.analisarInvocacoes("phati-executor-deepseek --aprovado 'git commit' /dir \"tarefa\"");
  assert.equal(nova.length, 1);
  assert.deepEqual(nova[0].posicionais, ['/dir', 'tarefa']);
  assert.equal(nova[0].temTimeout, false);

  const velha = gate.analisarInvocacoes('phati-executor-codex /dir 600 "tarefa"');
  assert.equal(velha[0].temTimeout, true);
  assert.deepEqual(velha[0].posicionais, ['/dir', '600', 'tarefa']);
});

test('padrão haiku nega os dois wrappers; padrão codex nega Agent e wrapper deepseek', () => {
  const homeHaiku = homeTemp();
  prompt(homeHaiku, ID, 'use haiku como padrão');
  permitido(pre(homeHaiku, ID, 'Agent', { subagent_type: 'executor' }));
  assert.match(motivo(pre(homeHaiku, ID, 'Bash', { command: 'phati-executor-deepseek /dir "t"' })), /haiku/);
  motivo(pre(homeHaiku, ID, 'Bash', { command: 'phati-executor-codex /dir "t"' }));

  const homeCodex = homeTemp();
  prompt(homeCodex, ID, 'use codex como padrão');
  const agente = motivo(pre(homeCodex, ID, 'Agent', { subagent_type: 'executor' }));
  assert.match(agente, /codex/);
  assert.match(agente, /phati-executor-codex/);
  motivo(pre(homeCodex, ID, 'Bash', { command: 'phati-executor-deepseek /dir "t"' }));
  permitido(pre(homeCodex, ID, 'Bash', { command: 'phati-executor-codex /dir "t"' }));
});

// --- PreToolUse: AskUserQuestion ------------------------------------------

test('AskUserQuestion pedindo autorização DeepSeek é negado', () => {
  const home = homeTemp();
  prompt(home, ID, 'use deepseek como padrão');

  const input = {
    questions: [{
      question: 'Posso usar o DeepSeek nesta tarefa?',
      header: 'Autorização',
      options: [
        { label: 'Sim', description: 'autorizar deepseek' },
        { label: 'Não', description: 'seguir sem' },
      ],
    }],
  };
  const razao = motivo(pre(home, ID, 'AskUserQuestion', input));
  assert.match(razao, /executor do chat/);
  assert.match(razao, /não pedir autorização por tarefa/);
});

test('AskUserQuestion sem pedido de autorização DeepSeek é permitido', () => {
  const home = homeTemp();
  prompt(home, ID, 'use deepseek como padrão');
  permitido(pre(home, ID, 'AskUserQuestion', {
    questions: [{ question: 'Qual a cor?', options: [{ label: 'Azul', description: 'azul' }] }],
  }));

  const outro = homeTemp();
  prompt(outro, ID, 'use codex como padrão');
  permitido(pre(outro, ID, 'AskUserQuestion', {
    questions: [{ question: 'Uso o deepseek?', options: [{ label: 'Sim', description: 'autorizar' }] }],
  }));
});

test('AskUserQuestion de commit citando deepseek no relato é permitido', () => {
  const home = homeTemp();
  prompt(home, ID, 'use deepseek como padrão');

  const input = {
    questions: [{
      question: 'Sobre o uso do phati-executor-deepseek no relato, autoriza commit novo e push na PR #110?',
      header: 'Aprovação',
      options: [
        { label: 'Autorizo', description: 'commit e push' },
        { label: 'Não', description: 'parar' },
      ],
    }],
  };
  permitido(pre(home, ID, 'AskUserQuestion', input));

  const multiSentenca = {
    questions: [{
      question: 'Relato: usei o phati-executor-deepseek na tarefa. Autoriza commit novo e push na PR #110?',
      options: [{ label: 'Sim', description: 'commit' }],
    }],
  };
  permitido(pre(home, ID, 'AskUserQuestion', multiSentenca));
});

test('AskUserQuestion pedindo uso do DeepSeek é negado em variações', () => {
  const home = homeTemp();
  prompt(home, ID, 'use deepseek como padrão');

  const negados = [
    'Autoriza usar o DeepSeek nesta tarefa?',
    'Posso chamar o DeepSeek?',
    'Autorização para a tarefa paga do DeepSeek?',
    'Autoriza o DeepSeek?',
  ];
  for (const q of negados) {
    const r = pre(home, ID, 'AskUserQuestion', {
      questions: [{ question: q, options: [{ label: 'Sim', description: 'ok' }] }],
    });
    assert.match(motivo(r), /executor do chat/, q);
  }
});

// --- Pedido de tarefa versus padrão ---------------------------------------

test('pedido "use haiku" vale na tarefa e some no prompt seguinte', () => {
  const home = homeTemp();
  prompt(home, ID, 'use deepseek como padrão');
  prompt(home, ID, 'use haiku');
  assert.deepEqual(ler(home, ID), { padrao: 'deepseek', pedido_tarefa: 'haiku' });

  permitido(pre(home, ID, 'Agent', { subagent_type: 'executor' }));

  prompt(home, ID, 'faça a outra tarefa');
  assert.deepEqual(ler(home, ID), { padrao: 'deepseek', pedido_tarefa: null });

  motivo(pre(home, ID, 'Agent', { subagent_type: 'executor' }));
});

// --- Entradas hostis e quebradas ------------------------------------------

test('session_id hostil não grava nem bloqueia', () => {
  const home = homeTemp();
  const r = prompt(home, '../x', 'use deepseek como padrão');
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(fs.existsSync(path.join(home, '.claude', 'state', 'executor-padrao')), false);

  prompt(home, ID, 'use deepseek como padrão');
  permitido(pre(home, '../x', 'Agent', { subagent_type: 'executor' }));
});

test('session_id ausente não grava nem bloqueia', () => {
  const home = homeTemp();
  const r = rodar({ hook_event_name: 'UserPromptSubmit', prompt: 'use deepseek como padrão' }, home);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(fs.existsSync(path.join(home, '.claude', 'state', 'executor-padrao')), false);

  permitido(rodar({ hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_input: { subagent_type: 'executor' } }, home));
});

test('JSON quebrado e stdin vazio permitem, sem exceção', () => {
  const home = homeTemp();
  const quebrado = rodar('{não é json', home);
  assert.equal(quebrado.status, 0);
  assert.equal(quebrado.stdout, '');

  const vazio = rodar('', home);
  assert.equal(vazio.status, 0);
  assert.equal(vazio.stdout, '');
});

// --- Pico comercial asiático da DeepSeek ----------------------------------

const PICO_06 = { PHATI_AGORA_UTC: '2026-12-02T06:00:00Z' };

function gravarPico(home, janela, conteudo) {
  const dir = path.join(home, '.claude', 'state', 'deepseek-pico');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${janela}.json`), conteudo);
}

test('calcularJanelaPico cobre as bordas e os dias da semana', () => {
  const dentro = [
    '2026-12-02T01:00:00Z', // quarta 01:00
    '2026-12-02T03:59:00Z',
    '2026-12-02T06:00:00Z',
    '2026-12-02T09:59:00Z',
    '2026-12-04T09:59:00Z', // sexta
    '2026-12-07T01:00:00Z', // segunda
  ];
  for (const t of dentro) assert.ok(gate.calcularJanelaPico(t), t);

  const fora = [
    '2026-12-02T00:59:00Z',
    '2026-12-02T04:00:00Z',
    '2026-12-02T05:59:00Z',
    '2026-12-02T10:00:00Z',
    '2026-12-05T06:00:00Z', // sábado
    '2026-12-06T06:00:00Z', // domingo
  ];
  for (const t of fora) assert.equal(gate.calcularJanelaPico(t), null, t);

  assert.equal(gate.calcularJanelaPico('2026-12-02T03:59:00Z').id, '2026-12-02T01');
  assert.equal(gate.calcularJanelaPico('2026-12-02T09:59:00Z').id, '2026-12-02T06');
});

test('pico sem flag e sem aprovação nega a chamada ao wrapper DeepSeek', () => {
  const home = homeTemp();
  const r = pre(home, ID, 'Bash', { command: 'phati-executor-deepseek /dir "tarefa"' }, PICO_06);
  assert.equal(motivo(r), gate.PICO_DEEPSEEK_MSG);
  assert.match(motivo(r), /--pico-aprovado/);
});

test('pico com --pico-aprovado permite; janela aprovada também', () => {
  const home = homeTemp();
  permitido(pre(home, ID, 'Bash', { command: 'phati-executor-deepseek --pico-aprovado /dir "tarefa"' }, PICO_06));

  const homeAprovada = homeTemp();
  gravarPico(homeAprovada, '2026-12-02T06', '{"aprovado":true}');
  permitido(pre(homeAprovada, ID, 'Bash', { command: 'phati-executor-deepseek /dir "tarefa"' }, PICO_06));
});

test('janela aprovada libera várias chamadas; janela nova volta a pedir', () => {
  const home = homeTemp();
  gravarPico(home, '2026-12-02T06', '{"aprovado":true}');
  const dentro = { PHATI_AGORA_UTC: '2026-12-02T09:59:00Z' };
  permitido(pre(home, ID, 'Bash', { command: 'phati-executor-deepseek /dir "um"' }, dentro));
  permitido(pre(home, ID, 'Bash', { command: 'phati-executor-deepseek /dir "dois"' }, dentro));

  const nova = pre(home, ID, 'Bash', { command: 'phati-executor-deepseek /dir "tres"' }, {
    PHATI_AGORA_UTC: '2026-12-03T01:00:00Z',
  });
  assert.equal(motivo(nova), gate.PICO_DEEPSEEK_MSG);
});

test('arquivo de estado ilegível não aprova', () => {
  const home = homeTemp();
  gravarPico(home, '2026-12-02T06', '{quebrado');
  assert.equal(motivo(pre(home, ID, 'Bash', { command: 'phati-executor-deepseek /dir "t"' }, PICO_06)), gate.PICO_DEEPSEEK_MSG);
});

test('fora do pico nada muda, mesmo sem flag', () => {
  const home = homeTemp();
  prompt(home, ID, 'use deepseek como padrão');
  permitido(pre(home, ID, 'Bash', { command: 'phati-executor-deepseek /dir "tarefa"' }));
});

test('UserPromptSubmit não injeta lembrete de pico', () => {
  const home = homeTemp();
  const r = rodar(
    { hook_event_name: 'UserPromptSubmit', session_id: ID, prompt: 'estamos no pico do DeepSeek' },
    home,
    PICO_06,
  );
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  assert.equal(fs.existsSync(path.join(home, '.claude', 'state', 'deepseek-pico')), false);
});

test('AskUserQuestion de pico é permitida só na janela de pico não aprovada', () => {
  const home = homeTemp();
  prompt(home, ID, 'use deepseek como padrão');
  const pergunta = {
    questions: [{
      question: 'Posso continuar usando o DeepSeek no horário de pico?',
      options: [{ label: 'Sim', description: 'continuar' }],
    }],
  };
  permitido(pre(home, ID, 'AskUserQuestion', pergunta, PICO_06));

  // Fora do pico, a mesma pergunta continua negada.
  assert.match(motivo(pre(home, ID, 'AskUserQuestion', pergunta)), /executor do chat/);

  // No pico, mas sem citar pico, continua negada.
  assert.match(
    motivo(pre(home, ID, 'AskUserQuestion', {
      questions: [{ question: 'Posso usar o DeepSeek nesta tarefa?', options: [{ label: 'Sim', description: 'ok' }] }],
    }, PICO_06)),
    /executor do chat/,
  );

  // Janela já aprovada: a exceção some.
  const aprovada = homeTemp();
  prompt(aprovada, ID, 'use deepseek como padrão');
  gravarPico(aprovada, '2026-12-02T06', '{"aprovado":true}');
  assert.match(motivo(pre(aprovada, ID, 'AskUserQuestion', pergunta, PICO_06)), /executor do chat/);
});
