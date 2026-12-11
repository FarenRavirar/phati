#!/usr/bin/env node
// Testes do fase-sem-pendencia-gate. Metade negativa obrigatória: comando de leitura e texto dado passam; o gate
// nega commit e PR só quando o script reprova (rc 1) ou quebra (qualquer outro rc, ausência, erro de execução).
// Os scripts falsos são arquivos reais em diretório temporário (executados de verdade, não simulados).

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { decidir, acharGatilho } = require(path.join(__dirname, 'fase-sem-pendencia-gate.js'));
const HOOK = path.join(__dirname, 'fase-sem-pendencia-gate.js');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'fase-gate-'));

// Script falso que sai com o rc e imprime a saída dadas.
function scriptFalso(nome, rc, saida = '') {
  const arquivo = path.join(DIR, nome);
  fs.writeFileSync(arquivo, `process.stdout.write(${JSON.stringify(saida)});\nprocess.exit(${rc});\n`);
  return arquivo;
}

const REPROVA = scriptFalso('reprova.js', 1, 'specs/017-x/tasks.md:12:fase 1 fechada: tarefa T1.2 está [ ] sem ORDEM-DO-MANTENEDOR');
const PASSA = scriptFalso('passa.js', 0, 'fase-sem-pendencia: ok');
const QUEBRA = scriptFalso('quebra.js', 2, 'uso: erro');

test('comando de leitura passa sem rodar o script, mesmo com script que reprova', () => {
  assert.equal(decidir('git status', { script: REPROVA }), null);
  assert.equal(decidir('ls -la', { script: REPROVA }), null);
  assert.equal(decidir('gh pr view 12', { script: REPROVA }), null);
  assert.equal(decidir('', { script: REPROVA }), null);
});

test('texto citado como dado (echo) não dispara o gatilho', () => {
  assert.equal(decidir('echo "git commit -m x"', { script: REPROVA }), null);
});

test('git commit com script que reprova nega e mostra o que falta', () => {
  const r = decidir('git commit -m "x"', { script: REPROVA });
  assert.ok(r, 'deveria negar');
  assert.match(r.motivo, /fase de spec fechada com pendência/);
  assert.match(r.motivo, /specs\/017-x\/tasks\.md:12/);
});

test('formas com rtk, -C, gh pr create e gh pr merge também negam quando o script reprova', () => {
  for (const cmd of [
    'rtk git commit -m x',
    'git -C /x commit -m x',
    'gh pr create --title x --body y',
    'gh pr merge 12 --squash',
    'bash -lc "git commit -m x"',
  ]) {
    assert.ok(decidir(cmd, { script: REPROVA }), `deveria negar: ${cmd}`);
  }
});

test('script com rc 0 passa (fase limpa ou specs ausentes no CI)', () => {
  assert.equal(decidir('git commit -m x', { script: PASSA }), null);
  assert.equal(decidir('gh pr create --title x', { script: PASSA }), null);
});

test('script que quebra (rc 2) nega por segurança, sem confundir com reprovação', () => {
  const r = decidir('git commit -m x', { script: QUEBRA });
  assert.ok(r);
  assert.match(r.motivo, /saiu com rc 2/);
  assert.match(r.motivo, /Negado por segurança/);
});

test('script ausente nega por segurança', () => {
  const r = decidir('git commit -m x', { script: path.join(DIR, 'nao-existe.js') });
  assert.ok(r);
  assert.match(r.motivo, /ausente/);
});

test('erro de execução do processo (r.error) nega por segurança', () => {
  const rodar = () => ({ error: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }), status: null });
  const r = decidir('git commit -m x', { script: PASSA, rodar });
  assert.ok(r);
  assert.match(r.motivo, /ETIMEDOUT/);
});

test('acharGatilho: commit e PR sim; status, pr view e dado não', () => {
  assert.equal(acharGatilho('git commit -m x'), true);
  assert.equal(acharGatilho('gh pr create'), true);
  assert.equal(acharGatilho('gh pr merge 1'), true);
  assert.equal(acharGatilho('git log --oneline'), false);
  assert.equal(acharGatilho('gh pr list'), false);
  assert.equal(acharGatilho('echo "gh pr create"'), false);
});

test('CLI com payload ilegível sai com rc 0 e sem saída', () => {
  const r = spawnSync(process.execPath, [HOOK], { input: 'não é json', encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});

test('CLI com comando de leitura sai com rc 0 e sem saída', () => {
  const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ tool_input: { command: 'git status' } }), encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});
