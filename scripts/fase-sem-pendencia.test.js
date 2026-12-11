#!/usr/bin/env node
// Testes do gate de fechamento de fase (scripts/fase-sem-pendencia.js). Caminho feliz e infeliz, com diretórios
// temporários: nenhum tasks.md real entra aqui (o real da 017 é conferido pelo comando do gate, não por fixture).

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { analisarTasks, executar, argumentoSpec, TOKENS_DE_PENDENCIA } = require(path.join(__dirname, 'fase-sem-pendencia.js'));

// Cria specs/<nome>/tasks.md num diretório temporário e devolve o diretório de specs.
function montarSpecs(arquivos) {
  const raiz = fs.mkdtempSync(path.join(os.tmpdir(), 'fase-sem-pendencia-'));
  const dirSpecs = path.join(raiz, 'specs');
  for (const [nome, texto] of Object.entries(arquivos)) {
    fs.mkdirSync(path.join(dirSpecs, nome), { recursive: true });
    fs.writeFileSync(path.join(dirSpecs, nome, 'tasks.md'), texto);
  }
  return dirSpecs;
}

const FASE_FECHADA_LIMPA = [
  '# Tasks',
  '',
  '## Fase 1 — Esquema',
  '',
  'Fase 1: fechada',
  '',
  '- [x] T1.1 — feito.',
  '- [x] T1.2 — feito.',
  '',
  '## Fase 2 — Regras',
  '',
  '- [ ] T2.1 — aberta sem marca, mas fase 2 não está fechada.',
  '',
].join('\n');

test('fase fechada com todas as tarefas [x] passa com rc 0', () => {
  const dirSpecs = montarSpecs({ '017-teste': FASE_FECHADA_LIMPA });
  const r = executar({ dirSpecs });
  assert.equal(r.rc, 0, r.saida);
});

test('tarefa [ ] sem marca em fase fechada reprova com rc 1 e arquivo:linha:motivo', () => {
  const texto = FASE_FECHADA_LIMPA.replace('- [x] T1.2 — feito.', '- [ ] T1.2 — ficou para depois.');
  const dirSpecs = montarSpecs({ '017-teste': texto });
  const r = executar({ dirSpecs });
  assert.equal(r.rc, 1);
  assert.match(r.saida, /specs\/017-teste\/tasks\.md:\d+:fase 1 fechada: tarefa T1\.2 está \[ \] sem ORDEM-DO-MANTENEDOR/);
});

test('tarefa [ ] com ORDEM-DO-MANTENEDOR com data passa com rc 0', () => {
  const texto = FASE_FECHADA_LIMPA.replace('- [x] T1.2 — feito.', '- [ ] T1.2 — adiada. ORDEM-DO-MANTENEDOR: 2026-12-10');
  const dirSpecs = montarSpecs({ '017-teste': texto });
  assert.equal(executar({ dirSpecs }).rc, 0);
});

test('ORDEM-DO-MANTENEDOR sem data no formato AAAA-MM-DD reprova', () => {
  const texto = FASE_FECHADA_LIMPA.replace('- [x] T1.2 — feito.', '- [ ] T1.2 — adiada. ORDEM-DO-MANTENEDOR: dezembro');
  const dirSpecs = montarSpecs({ '017-teste': texto });
  assert.equal(executar({ dirSpecs }).rc, 1);
});

test('MOVIDA para tarefa que existe no mesmo tasks.md passa com rc 0', () => {
  const texto = [
    '## Fase 1 — Esquema',
    'Fase 1: fechada',
    '- [ ] T1.10 — tela. MOVIDA: T9.5',
    '',
    '## Fase 9 — Front',
    '- [ ] T9.5 — telas.',
    '',
  ].join('\n');
  const dirSpecs = montarSpecs({ '017-teste': texto });
  assert.equal(executar({ dirSpecs }).rc, 0);
});

test('MOVIDA para tarefa inexistente reprova com rc 1', () => {
  const texto = [
    '## Fase 1 — Esquema',
    'Fase 1: fechada',
    '- [ ] T1.10 — tela. MOVIDA: T9.99',
    '',
    '## Fase 9 — Front',
    '- [ ] T9.5 — telas.',
    '',
  ].join('\n');
  const dirSpecs = montarSpecs({ '017-teste': texto });
  const r = executar({ dirSpecs });
  assert.equal(r.rc, 1);
  assert.match(r.saida, /MOVIDA aponta para T9\.99, que não existe/);
});

test('cada token de pendência em fase fechada reprova com rc 1', () => {
  for (const token of TOKENS_DE_PENDENCIA) {
    const texto = FASE_FECHADA_LIMPA.replace('- [x] T1.2 — feito.', `- [x] T1.2 — feito. ${token}`);
    const dirSpecs = montarSpecs({ '017-teste': texto });
    const r = executar({ dirSpecs });
    assert.equal(r.rc, 1, `token "${token}" deveria reprovar: ${r.saida}`);
    assert.ok(r.saida.includes(`token de pendência "${token}"`), `token "${token}": ${r.saida}`);
  }
});

test('fase aberta com [ ] sem marca e com token passa com rc 0', () => {
  const texto = [
    '## Fase 4 — Aberta',
    '- [ ] T4.1 — sem marca.',
    '- [ ] T4.2 — decisão pendente e Não alterado e TODO.',
    '',
  ].join('\n');
  const dirSpecs = montarSpecs({ '017-teste': texto });
  assert.equal(executar({ dirSpecs }).rc, 0);
});

test('token fora de fase fechada (texto de cabeçalho ou seção sem fase) passa com rc 0', () => {
  const texto = [
    '**Estado:** decisão pendente e Não alterado no cabeçalho.',
    '',
    '## Tarefas fixas',
    '- [ ] TN.0a — PENDENTE em texto de seção sem fase.',
    '',
    '## Fase 1 — Esquema',
    'Fase 1: fechada',
    '- [x] T1.1 — limpa.',
    '',
  ].join('\n');
  const dirSpecs = montarSpecs({ '017-teste': texto });
  assert.equal(executar({ dirSpecs }).rc, 0);
});

test('marcador de fase fechada vale só para a própria fase', () => {
  const texto = [
    '## Fase 1 — Esquema',
    'Fase 1: fechada',
    '- [x] T1.1 — ok.',
    '',
    '## Fase 2 — Outra',
    '- [ ] T2.1 — aberta, sem marcador de fechada.',
    '',
  ].join('\n');
  const dirSpecs = montarSpecs({ '017-teste': texto });
  assert.equal(executar({ dirSpecs }).rc, 0);
});

test('specs ausentes (CI público, sem symlink) dão rc 0 com aviso', () => {
  const sem = path.join(os.tmpdir(), 'fase-sem-pendencia-inexistente', 'specs');
  const r = executar({ dirSpecs: sem });
  assert.equal(r.rc, 0);
  assert.match(r.saida, /specs não disponíveis/);
});

test('--spec filtra: a spec limpa passa mesmo com outra suja no diretório', () => {
  const dirSpecs = montarSpecs({
    '017-limpa': FASE_FECHADA_LIMPA,
    '018-suja': FASE_FECHADA_LIMPA.replace('- [x] T1.2 — feito.', '- [ ] T1.2 — sem marca.'),
  });
  assert.equal(executar({ dirSpecs, spec: '017' }).rc, 0);
  assert.equal(executar({ dirSpecs, spec: '018' }).rc, 1);
  assert.equal(executar({ dirSpecs }).rc, 1, 'sem filtro varre todas');
});

test('--spec com número que não existe dá rc 2 (uso)', () => {
  const dirSpecs = montarSpecs({ '017-teste': FASE_FECHADA_LIMPA });
  assert.equal(executar({ dirSpecs, spec: '999' }).rc, 2);
});

test('erro de leitura (caminho que não é diretório) estoura, para o chamador negar', () => {
  const raiz = fs.mkdtempSync(path.join(os.tmpdir(), 'fase-sem-pendencia-arq-'));
  const arquivo = path.join(raiz, 'specs');
  fs.writeFileSync(arquivo, 'não é diretório');
  assert.throws(() => executar({ dirSpecs: arquivo }));
});

test('argumentoSpec: sem --spec devolve null; sem valor devolve undefined (uso); com valor devolve o valor', () => {
  assert.equal(argumentoSpec([]), null);
  assert.equal(argumentoSpec(['--spec']), undefined);
  assert.equal(argumentoSpec(['--spec', '--outra']), undefined);
  assert.equal(argumentoSpec(['--spec', '017']), '017');
});

test('analisarTasks: fase com marcador e sem tarefas abertas não gera achado', () => {
  assert.deepEqual(analisarTasks('## Fase 0 — x\nFase 0: fechada\n- [x] T0.1 — ok.\n'), []);
});
