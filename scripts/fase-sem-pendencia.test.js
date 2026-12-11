#!/usr/bin/env node
// Testes do gate de fechamento de fase (scripts/fase-sem-pendencia.js). Caminho feliz e infeliz, com diretórios
// temporários: nenhum tasks.md real entra aqui (o real da 017 é conferido pelo comando do gate, não por fixture).

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const SCRIPT = path.join(__dirname, 'fase-sem-pendencia.js');
const { analisarTasks, executar, argumentoSpec } = require(SCRIPT);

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

// Roda o gate sobre um único tasks.md (spec 017-teste) e devolve { rc, saida }.
function rodarTexto(texto) {
  return executar({ dirSpecs: montarSpecs({ '017-teste': texto }) });
}

// Fase 1 fechada, com a tarefa T1.2 trocada pela linha dada (só ela varia entre os casos).
function faseFechadaCom(linhaT12) {
  return [
    '# Tasks',
    '',
    '## Fase 1 — Esquema',
    '',
    'Fase 1: fechada',
    '',
    '- [x] T1.1 — feito.',
    linhaT12,
    '',
    '## Fase 2 — Regras',
    '',
    '- [ ] T2.1 — aberta sem marca, mas fase 2 não está fechada.',
    '',
  ].join('\n');
}

const FASE_FECHADA_LIMPA = faseFechadaCom('- [x] T1.2 — feito.');

// Fase 1 fechada com T1.10 apontando MOVIDA para o destino dado; a fase 9 traz T9.5 como destino real.
function faseFechadaComMovida(destino) {
  return [
    '## Fase 1 — Esquema',
    'Fase 1: fechada',
    `- [ ] T1.10 — tela. MOVIDA: ${destino}`,
    '',
    '## Fase 9 — Front',
    '- [ ] T9.5 — telas.',
    '',
  ].join('\n');
}

test('fase fechada com todas as tarefas [x] passa com rc 0', () => {
  const r = rodarTexto(FASE_FECHADA_LIMPA);
  assert.equal(r.rc, 0, r.saida);
});

test('tarefa [ ] sem marca em fase fechada reprova com rc 1 e arquivo:linha:motivo', () => {
  const r = rodarTexto(faseFechadaCom('- [ ] T1.2 — ficou para depois.'));
  assert.equal(r.rc, 1);
  assert.match(r.saida, /specs\/017-teste\/tasks\.md:\d+:fase 1 fechada: tarefa T1\.2 está \[ \] sem ORDEM-DO-MANTENEDOR/);
});

test('tarefa [ ] com ORDEM-DO-MANTENEDOR com data passa com rc 0', () => {
  assert.equal(rodarTexto(faseFechadaCom('- [ ] T1.2 — adiada. ORDEM-DO-MANTENEDOR: 2026-12-10')).rc, 0);
});

test('ORDEM-DO-MANTENEDOR sem data no formato AAAA-MM-DD reprova', () => {
  assert.equal(rodarTexto(faseFechadaCom('- [ ] T1.2 — adiada. ORDEM-DO-MANTENEDOR: dezembro')).rc, 1);
});

test('MOVIDA para tarefa que existe no mesmo tasks.md passa com rc 0', () => {
  assert.equal(rodarTexto(faseFechadaComMovida('T9.5')).rc, 0);
});

test('MOVIDA para tarefa inexistente reprova com rc 1', () => {
  const r = rodarTexto(faseFechadaComMovida('T9.99'));
  assert.equal(r.rc, 1);
  assert.match(r.saida, /MOVIDA aponta para T9\.99, que não existe/);
});

test('cada token de pendência em fase fechada reprova com rc 1', () => {
  // Lista escrita à mão, independente da implementação: remover um token de TOKENS_DE_PENDENCIA faz este teste falhar.
  const tokens = ['PENDENTE', 'TODO', 'a decidir', 'pergunta aberta', 'decisão pendente', 'Não alterado'];
  for (const token of tokens) {
    const r = rodarTexto(faseFechadaCom(`- [x] T1.2 — feito. ${token}`));
    assert.equal(r.rc, 1, `token "${token}" deveria reprovar: ${r.saida}`);
    assert.ok(r.saida.includes(`token de pendência "${token}"`), `token "${token}": ${r.saida}`);
  }
});

test('token em tarefa [ ] sem autorização em fase fechada reprova com rc 1', () => {
  const r = rodarTexto(faseFechadaCom('- [ ] T1.2 — PENDENTE, sem marca.'));
  assert.equal(r.rc, 1);
  assert.match(r.saida, /token de pendência "PENDENTE"/);
});

test('tarefa com ID em negrito aberta sem marca em fase fechada reprova (rc 1), não é ignorada', () => {
  const r = rodarTexto(faseFechadaCom('- [ ] **T1.2** — revisar.'));
  assert.equal(r.rc, 1, r.saida);
  assert.match(r.saida, /fase 1 fechada: tarefa T1\.2 está \[ \] sem ORDEM-DO-MANTENEDOR/);
});

test('tarefa com ID em negrito com ORDEM-DO-MANTENEDOR com data passa (rc 0)', () => {
  assert.equal(rodarTexto(faseFechadaCom('- [ ] **T1.2** — revisar. ORDEM-DO-MANTENEDOR: 2026-12-10')).rc, 0);
});

test('ID em negrito conta como tarefa existente para MOVIDA (rc 0)', () => {
  const texto = ['## Fase 1 — Esquema', 'Fase 1: fechada', '- [ ] T1.10 — tela. MOVIDA: T9.5', '', '## Fase 9 — Front', '- [ ] **T9.5** — telas.', ''].join('\n');
  assert.equal(rodarTexto(texto).rc, 0);
});

test('tarefa [ ] sem ID reconhecível em fase fechada reprova (rc 1), não é ignorada', () => {
  const r = rodarTexto(faseFechadaCom('- [ ] — revisar sem ID.'));
  assert.equal(r.rc, 1, r.saida);
  assert.match(r.saida, /tarefa sem ID reconhecível está \[ \]/);
});

test('ORDEM-DO-MANTENEDOR com data na mesma linha isenta o token PENDENTE dessa linha (rc 0)', () => {
  assert.equal(rodarTexto(faseFechadaCom('- [ ] T1.2 — PENDENTE. ORDEM-DO-MANTENEDOR: 2026-12-10')).rc, 0);
});

test('ORDEM sem data válida não isenta o token PENDENTE da linha (rc 1)', () => {
  assert.equal(rodarTexto(faseFechadaCom('- [ ] T1.2 — PENDENTE. ORDEM-DO-MANTENEDOR: dezembro')).rc, 1);
});

test('MOVIDA válida na mesma linha isenta o token PENDENTE dessa linha (rc 0)', () => {
  assert.equal(rodarTexto(faseFechadaComMovida('T9.5').replace('tela.', 'PENDENTE, tela.')).rc, 0);
});

test('MOVIDA para destino inexistente não isenta PENDENTE e reprova (rc 1)', () => {
  const r = rodarTexto(faseFechadaComMovida('T9.99').replace('tela.', 'PENDENTE, tela.'));
  assert.equal(r.rc, 1);
  assert.match(r.saida, /MOVIDA aponta para T9\.99, que não existe/);
  assert.match(r.saida, /token de pendência "PENDENTE"/);
});

test('fase aberta com [ ] sem marca e com token passa com rc 0', () => {
  const texto = [
    '## Fase 4 — Aberta',
    '- [ ] T4.1 — sem marca.',
    '- [ ] T4.2 — decisão pendente e Não alterado e TODO.',
    '',
  ].join('\n');
  assert.equal(rodarTexto(texto).rc, 0);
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
  assert.equal(rodarTexto(texto).rc, 0);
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
  assert.equal(rodarTexto(texto).rc, 0);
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
    '018-suja': faseFechadaCom('- [ ] T1.2 — sem marca.'),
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

// CLI real em subprocesso. O script localiza specs por __dirname/../specs: copiado para uma raiz temporária,
// lê a specs de lá, sem variável nem mudança no código.
function raizComSpecs(arquivos) {
  const raiz = fs.mkdtempSync(path.join(os.tmpdir(), 'fase-sem-pendencia-cli-'));
  for (const [nome, texto] of Object.entries(arquivos)) {
    fs.mkdirSync(path.join(raiz, 'specs', nome), { recursive: true });
    fs.writeFileSync(path.join(raiz, 'specs', nome, 'tasks.md'), texto);
  }
  fs.mkdirSync(path.join(raiz, 'scripts'));
  fs.copyFileSync(SCRIPT, path.join(raiz, 'scripts', 'fase-sem-pendencia.js'));
  return raiz;
}

function cli(raiz, args = []) {
  return spawnSync(process.execPath, [path.join(raiz, 'scripts', 'fase-sem-pendencia.js'), ...args], { encoding: 'utf8' });
}

test('CLI: specs limpas dão rc 0 com resumo no stdout', () => {
  const r = cli(raizComSpecs({ '017-teste': FASE_FECHADA_LIMPA }));
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /fase-sem-pendencia: ok \(1 spec\(s\) lidas\)/);
});

test('CLI: reprovação dá rc 1 e arquivo:linha:motivo no stdout', () => {
  const r = cli(raizComSpecs({ '017-teste': faseFechadaCom('- [ ] T1.2 — sem marca.') }));
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stdout, /specs\/017-teste\/tasks\.md:\d+:fase 1 fechada: tarefa T1\.2 está \[ \] sem ORDEM-DO-MANTENEDOR/);
  assert.match(r.stdout, /fase-sem-pendencia: 1 achado\(s\)/);
});

test('CLI: --spec sem valor dá rc 2 e uso no stderr', () => {
  const r = cli(raizComSpecs({ '017-teste': FASE_FECHADA_LIMPA }), ['--spec']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /uso: node scripts\/fase-sem-pendencia\.js/);
});

test('CLI: --spec com número inexistente dá rc 2 e uso no stdout', () => {
  const r = cli(raizComSpecs({ '017-teste': FASE_FECHADA_LIMPA }), ['--spec', '999']);
  assert.equal(r.status, 2);
  assert.match(r.stdout, /uso: spec 999 não encontrada/);
});

test('CLI: erro de leitura (specs é arquivo, não diretório) dá rc 2 e erro no stderr', () => {
  const raiz = raizComSpecs({});
  fs.writeFileSync(path.join(raiz, 'specs'), 'não é diretório');
  const r = cli(raiz);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /fase-sem-pendencia: erro inesperado: /);
});
