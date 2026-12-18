#!/usr/bin/env node
// Suíte do lembrete-suite-teste. Cobre os três desfechos (restrito passa, completo
// lembra, duvidoso lembra), as formas que o shell-analise entrega (rtk, rtk bypass,
// bash/sh -c, cd encadeado) e a garantia central: nenhum caminho devolve ask nem deny.
//
// Rodar só este arquivo: `node --test .claude/hooks/lembrete-suite-teste.test.js`.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { analisarComando } = require('./lembrete-suite-teste.js');

const HOOK = path.join(__dirname, 'lembrete-suite-teste.js');
const RAIZ = fs.mkdtempSync(path.join(os.tmpdir(), 'lembrete-suite-'));

fs.mkdirSync(path.join(RAIZ, 'a'), { recursive: true });
fs.mkdirSync(path.join(RAIZ, 'tests'), { recursive: true });
fs.mkdirSync(path.join(RAIZ, 'scripts', 'turbo'), { recursive: true });
fs.writeFileSync(path.join(RAIZ, 'a', 'test_x.py'), '');
fs.writeFileSync(path.join(RAIZ, 'a', 'b.test.js'), '');
fs.writeFileSync(path.join(RAIZ, 'a', 'e.spec.js'), '');
fs.writeFileSync(path.join(RAIZ, 'scripts', 'turbo', 'testes-python.sh'), '');
fs.writeFileSync(path.join(RAIZ, 'scripts', 'turbo', 'testes-navegador.sh'), '');
fs.writeFileSync(path.join(RAIZ, 'scripts', 'turbo', 'tipos.sh'), '');

function rodar(comando, extras = {}) {
  const entrada = { tool_name: 'Bash', tool_input: { command: comando }, cwd: RAIZ, ...extras };
  const processo = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(entrada), encoding: 'utf8' });
  assert.equal(processo.status, 0, `hook deve sair com 0 em: ${comando}`);
  const saida = processo.stdout.trim();
  return saida ? JSON.parse(saida) : null;
}

function desfecho(comando) {
  const saida = rodar(comando);
  const especifico = saida?.hookSpecificOutput;
  if (!especifico) return 'passa';
  if (especifico.permissionDecision === 'ask') return 'pergunta';
  if (especifico.additionalContext) return 'lembra';
  return `outro:${JSON.stringify(especifico)}`;
}

const RESTRITOS = [
  ['cargo nextest por crate', 'cargo nextest run -p web'],
  ['cargo test por crate', 'cargo test --doc -p web'],
  ['pytest por arquivo', 'pytest a/test_x.py'],
  ['pytest por caso', 'pytest a/test_x.py::test_x'],
  ['pytest por -k', 'pytest -k test_x'],
  ['pytest com --cov e arquivo', 'pytest --cov a a/test_x.py'],
  ['node --test por arquivo', 'node --test a/b.test.js'],
  ['node --test por vários arquivos', 'node --test a/b.test.js a/b.test.js'],
  ['playwright por arquivo', 'npx playwright test a/e.spec.js'],
  ['playwright por caso com --grep', 'npx playwright test --grep login'],
  ['node --test por caso', "node --test --test-name-pattern 'soma'"],
  ['npm com alvo depois de --', 'npm run testes:python -- -- a/test_x.py'],
  ['turbo com alvo depois de --', 'turbo run testes:python -- -- a/test_x.py'],
  ['rtk pytest', 'rtk pytest a/test_x.py'],
  ['rtk bypass pytest', 'rtk bypass pytest a/test_x.py'],
  ['bash -c', "bash -c 'pytest a/test_x.py'"],
  ['sh -c com cd', 'sh -c "cd a && pytest test_x.py"'],
  ['cd encadeado', 'cd a && pytest test_x.py'],
  ['npm run build não é teste', 'npm run build'],
  ['echo pytest é dado, não comando', 'echo pytest'],
  ['rg pytest é dado, não comando', 'rg pytest .'],
];

const COMPLETOS = [
  ['cargo nextest sem alvo', 'cargo nextest run'],
  ['cargo test sem alvo', 'cargo test'],
  ['pytest sem alvo', 'pytest'],
  ['pytest com flags e sem alvo', 'pytest -q'],
  ['node --test sem alvo', 'node --test'],
  ['node --test com todos os globs', "node --test '*.test.js'"],
  ['playwright test sem arquivo', 'npx playwright test'],
  ['npm run testes', 'npm run testes'],
  ['npm run testes:python', 'npm run testes:python'],
  ['npm test', 'npm test'],
  ['pnpm test', 'pnpm test'],
  ['turbo run testes:node', 'turbo run testes:node'],
  ['turbo run testes', 'turbo run testes'],
  ['npx turbo run testes', 'npx turbo run testes'],
  ['npm com alvo . depois de --', 'npm run testes:python -- -- .'],
  ['npm com alvo ./ depois de --', 'npm run testes:python -- -- ./'],
  ['npm com alvo .. depois de --', 'npm run testes:python -- -- ..'],
  ['npm com alvo ../ depois de --', 'npm run testes:python -- -- ../'],
  ['turbo com alvo . depois de --', 'turbo run testes:python -- -- .'],
  ['turbo com alvo ../ depois de --', 'turbo run testes:python -- -- ../'],
  ['bash em scripts/turbo', 'bash scripts/turbo/testes-python.sh'],
  ['execução direta em scripts/turbo', './scripts/turbo/testes-python.sh'],
  ['sh em scripts/turbo', 'sh scripts/turbo/testes-python.sh'],
  ['rtk bypass npm run testes', 'rtk bypass npm run testes'],
  ['bash -lc', "bash -lc 'pytest'"],
  ['rtk bypass bash -c', "rtk bypass bash -c 'pytest'"],
  ['cd encadeado com pytest sem alvo', 'cd a && pytest'],
];

test('runner Rust com alvo explícito é restrito e sem alvo é completo', () => {
  assert.equal(analisarComando('bash scripts/turbo/testes-navegador-rust.sh navegador/rust-mapa-ui.spec.js', RAIZ)?.decisao, 'restrito');
  assert.equal(analisarComando('bash scripts/turbo/testes-navegador-rust.sh', RAIZ)?.decisao, 'completa');
});

test('runner Rust com glob não conta como alvo explícito', () => {
  assert.equal(
    analisarComando('bash scripts/turbo/testes-navegador-rust.sh navegador/rust-*.spec.js', RAIZ)?.decisao,
    'completa',
  );
});

test('runner Rust com alvo seguido de suíte completa não fica restrito', () => {
  for (const teste of ['pytest', 'cargo test', 'npx playwright test']) {
    for (const separador of ['&&', ';', '|', '||', '&', '\n']) {
      assert.equal(
        analisarComando(`bash scripts/turbo/testes-navegador-rust.sh navegador/rust-mapa-ui.spec.js ${separador} ${teste}`, RAIZ)?.decisao,
        'completa',
        `${teste} com ${JSON.stringify(separador)}`,
      );
    }
  }
});

test('runner Rust com alvo seguido de runner Django completo não fica restrito', () => {
  for (const separador of ['&&', ';', '|', '||', '&', '\n']) {
    assert.equal(
      analisarComando(`bash scripts/turbo/testes-navegador-rust.sh navegador/rust-mapa-ui.spec.js ${separador} bash scripts/turbo/testes-navegador.sh`, RAIZ)?.decisao,
      'completa',
      JSON.stringify(separador),
    );
  }
});

test('runner Rust aceita os dois alvos Rust explícitos', () => {
  for (const alvo of ['navegador/rust-acesso.spec.js', 'navegador/rust-mapa-ui.spec.js']) {
    assert.equal(
      analisarComando(`bash scripts/turbo/testes-navegador-rust.sh ${alvo}`, RAIZ)?.decisao,
      'restrito',
      alvo,
    );
  }
});

const DUVIDOSOS = [
  ['pytest com pasta', 'pytest a'],
  ['pytest com pasta com barra', 'pytest tests/'],
  ['pytest com glob', 'pytest *'],
  ['node --test com glob parcial', "node --test 'a/*.test.js'"],
  ['playwright com pasta', 'npx playwright test a'],
  ['npm com filtro por pacote', 'npm run testes -- --filter=@phati/estaticos'],
  ['npm com afetado', "npm run testes -- --filter='...[origin/dev]'"],
  ['turbo com filtro por pacote', 'turbo run testes:node --filter=@phati/estaticos'],
  ['pnpm com filtro por pacote', 'pnpm --filter @phati/x test'],
  ['playwright com filtro de projeto', 'pnpm playwright test --project=chromium'],
];

for (const [nome, comando] of RESTRITOS) {
  test(`restrito passa sem nada: ${nome}`, () => {
    assert.equal(desfecho(comando), 'passa');
    const resultado = analisarComando(comando, RAIZ);
    assert.ok(resultado === null || resultado.decisao === 'restrito');
  });
}

for (const [nome, comando] of COMPLETOS) {
  test(`completo lembra: ${nome}`, () => {
    assert.equal(desfecho(comando), 'lembra');
    assert.equal(analisarComando(comando, RAIZ)?.decisao, 'completa');
  });
}

for (const [nome, comando] of DUVIDOSOS) {
  test(`duvidoso lembra: ${nome}`, () => {
    assert.equal(desfecho(comando), 'lembra');
    assert.equal(analisarComando(comando, RAIZ)?.decisao, 'duvida');
  });
}

test('o lembrete de suíte completa diz a regra (CI da PR) e o arquivo alterado', () => {
  const contexto = rodar('pytest').hookSpecificOutput.additionalContext;
  assert.match(contexto, /suíte completa/);
  assert.match(contexto, /CI da PR/);
  assert.match(contexto, /arquivo alterado/);
});

test('o lembrete manda perguntar ao mantenedor na dúvida', () => {
  const contexto = rodar('pytest a').hookSpecificOutput.additionalContext;
  assert.match(contexto, /suíte completa/);
  assert.match(contexto, /CI da PR/);
  assert.match(contexto, /mantenedor/);
});

test('nenhum caminho devolve ask nem deny', () => {
  for (const [, comando] of [...RESTRITOS, ...COMPLETOS, ...DUVIDOSOS]) {
    const especifico = rodar(comando)?.hookSpecificOutput;
    assert.notEqual(especifico?.permissionDecision, 'ask', `ask indevido em: ${comando}`);
    assert.notEqual(especifico?.permissionDecision, 'deny', `deny indevido em: ${comando}`);
  }
});

test('entrada malformada, ferramenta errada e comando vazio não atrapalham', () => {
  for (const entrada of ['{nao é json', JSON.stringify({ tool_name: 'Read' }), JSON.stringify({ tool_name: 'Bash', tool_input: {} })]) {
    const processo = spawnSync(process.execPath, [HOOK], { input: entrada, encoding: 'utf8' });
    assert.equal(processo.status, 0);
    assert.equal(processo.stdout.trim(), '');
  }
});

test('payload de gancho de outro evento não vira deny', () => {
  const processo = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: 'x' }),
    encoding: 'utf8',
  });
  assert.equal(processo.status, 0);
  assert.equal(processo.stdout.trim(), '');
});

fs.rmSync(RAIZ, { recursive: true, force: true });
