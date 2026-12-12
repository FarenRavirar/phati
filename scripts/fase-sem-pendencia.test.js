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

// Diretório temporário novo com o prefixo dado.
function tmp(prefixo) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefixo));
}

// Grava specs/<nome>/tasks.md dentro de dirSpecs.
function gravarSpecs(dirSpecs, arquivos) {
  for (const [nome, texto] of Object.entries(arquivos)) {
    fs.mkdirSync(path.join(dirSpecs, nome), { recursive: true });
    fs.writeFileSync(path.join(dirSpecs, nome, 'tasks.md'), texto);
  }
  return dirSpecs;
}

// Cria specs/<nome>/tasks.md num diretório temporário e devolve o diretório de specs.
function montarSpecs(arquivos) {
  return gravarSpecs(path.join(tmp('fase-sem-pendencia-'), 'specs'), arquivos);
}

// Código de saída do gate sobre dirSpecs (com spec opcional).
function rcDe(dirSpecs, spec) {
  return executar({ dirSpecs, spec }).rc;
}

// Roda o gate sobre um único tasks.md (spec 017-teste) e devolve { rc, saida }.
function rodarTexto(texto) {
  return executar({ dirSpecs: montarSpecs({ '017-teste': texto }) });
}

// Cabeçalho de uma fase fechada: heading da Fase 1 e a linha que a marca como fechada.
const CABECALHO_FASE_1_FECHADA = ['## Fase 1 — Esquema', 'Fase 1: fechada'];

// Fase 1 fechada, com a tarefa T1.2 trocada pela linha dada (só ela varia entre os casos).
function faseFechadaCom(linhaT12) {
  return [
    '# Tasks',
    '',
    ...CABECALHO_FASE_1_FECHADA,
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
    ...CABECALHO_FASE_1_FECHADA,
    `- [ ] T1.10 — tela. MOVIDA: ${destino}`,
    '',
    '## Fase 9 — Front',
    '- [ ] T9.5 — telas.',
    '',
  ].join('\n');
}

// Um caso do gate: roda sobre o texto dado e confere rc e, se houver, o(s) trecho(s) da saída.
function caso(nome, texto, rc, trechos = []) {
  test(nome, () => {
    const r = rodarTexto(texto);
    assert.equal(r.rc, rc, r.saida);
    for (const trecho of [].concat(trechos)) assert.match(r.saida, trecho);
  });
}

const RE_T12_SEM_MARCA = /specs\/017-teste\/tasks\.md:\d+:fase 1 fechada: tarefa T1\.2 está \[ \] sem ORDEM-DO-MANTENEDOR/;
const RE_MOVIDA_INEXISTENTE = /MOVIDA aponta para T9\.99, que não existe/;
const RE_TOKEN_PENDENTE = /token de pendência "PENDENTE"/;

caso('fase fechada com todas as tarefas [x] passa com rc 0', FASE_FECHADA_LIMPA, 0);
caso('tarefa [ ] sem marca em fase fechada reprova com rc 1 e arquivo:linha:motivo', faseFechadaCom('- [ ] T1.2 — ficou para depois.'), 1, RE_T12_SEM_MARCA);
caso('tarefa [ ] com ORDEM-DO-MANTENEDOR com data passa com rc 0', faseFechadaCom('- [ ] T1.2 — adiada. ORDEM-DO-MANTENEDOR: 2026-12-10'), 0);
caso('ORDEM-DO-MANTENEDOR sem data no formato AAAA-MM-DD reprova', faseFechadaCom('- [ ] T1.2 — adiada. ORDEM-DO-MANTENEDOR: dezembro'), 1);
caso('MOVIDA para tarefa que existe no mesmo tasks.md passa com rc 0', faseFechadaComMovida('T9.5'), 0);
caso('MOVIDA para tarefa inexistente reprova com rc 1', faseFechadaComMovida('T9.99'), 1, RE_MOVIDA_INEXISTENTE);
caso('tarefa [ ] sem autorização em fase fechada com token reprova com rc 1', faseFechadaCom('- [ ] T1.2 — PENDENTE, sem marca.'), 1, RE_TOKEN_PENDENTE);
caso('tarefa com ID em negrito aberta sem marca em fase fechada reprova (rc 1), não é ignorada', faseFechadaCom('- [ ] **T1.2** — revisar.'), 1, /fase 1 fechada: tarefa T1\.2 está \[ \] sem ORDEM-DO-MANTENEDOR/);
caso('tarefa com ID em negrito com ORDEM-DO-MANTENEDOR com data passa (rc 0)', faseFechadaCom('- [ ] **T1.2** — revisar. ORDEM-DO-MANTENEDOR: 2026-12-10'), 0);
caso(
  'ID em negrito conta como tarefa existente para MOVIDA (rc 0)',
  [...CABECALHO_FASE_1_FECHADA, '- [ ] T1.10 — tela. MOVIDA: T9.5', '', '## Fase 9 — Front', '- [ ] **T9.5** — telas.', ''].join('\n'),
  0,
);
caso('tarefa [ ] sem ID reconhecível em fase fechada reprova (rc 1), não é ignorada', faseFechadaCom('- [ ] — revisar sem ID.'), 1, /tarefa sem ID reconhecível está \[ \]/);
caso('ORDEM-DO-MANTENEDOR com data na mesma linha isenta o token PENDENTE dessa linha (rc 0)', faseFechadaCom('- [ ] T1.2 — PENDENTE. ORDEM-DO-MANTENEDOR: 2026-12-10'), 0);
caso('ORDEM sem data válida não isenta o token PENDENTE da linha (rc 1)', faseFechadaCom('- [ ] T1.2 — PENDENTE. ORDEM-DO-MANTENEDOR: dezembro'), 1);
caso('MOVIDA válida na mesma linha isenta o token PENDENTE dessa linha (rc 0)', faseFechadaComMovida('T9.5').replace('tela.', 'PENDENTE, tela.'), 0);
caso('MOVIDA para destino inexistente não isenta PENDENTE e reprova (rc 1)', faseFechadaComMovida('T9.99').replace('tela.', 'PENDENTE, tela.'), 1, [RE_MOVIDA_INEXISTENTE, RE_TOKEN_PENDENTE]);
caso(
  'fase aberta com [ ] sem marca e com token passa com rc 0',
  ['## Fase 4 — Aberta', '- [ ] T4.1 — sem marca.', '- [ ] T4.2 — decisão pendente e Não alterado e TODO.', ''].join('\n'),
  0,
);
caso(
  'token fora de fase fechada (texto de cabeçalho ou seção sem fase) passa com rc 0',
  [
    '**Estado:** decisão pendente e Não alterado no cabeçalho.',
    '',
    '## Tarefas fixas',
    '- [ ] TN.0a — PENDENTE em texto de seção sem fase.',
    '',
    ...CABECALHO_FASE_1_FECHADA,
    '- [x] T1.1 — limpa.',
    '',
  ].join('\n'),
  0,
);
caso(
  'marcador de fase fechada vale só para a própria fase',
  [...CABECALHO_FASE_1_FECHADA, '- [x] T1.1 — ok.', '', '## Fase 2 — Outra', '- [ ] T2.1 — aberta, sem marcador de fechada.', ''].join('\n'),
  0,
);

// Cada token de TOKENS_DE_PENDENCIA reprova em fase fechada. Lista escrita à mão: remover um token do script faz falhar.
test('cada token de pendência em fase fechada reprova com rc 1', () => {
  const tokens = ['PENDENTE', 'TODO', 'a decidir', 'pergunta aberta', 'decisão pendente', 'Não alterado'];
  for (const token of tokens) {
    const r = rodarTexto(faseFechadaCom(`- [x] T1.2 — feito. ${token}`));
    assert.equal(r.rc, 1, `token "${token}" deveria reprovar: ${r.saida}`);
    assert.ok(r.saida.includes(`token de pendência "${token}"`), `token "${token}": ${r.saida}`);
  }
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
  assert.equal(rcDe(dirSpecs, '017'), 0);
  assert.equal(rcDe(dirSpecs, '018'), 1);
  assert.equal(rcDe(dirSpecs), 1, 'sem filtro varre todas');
});

test('--spec com número que não existe dá rc 2 (uso)', () => {
  assert.equal(rcDe(montarSpecs({ '017-teste': FASE_FECHADA_LIMPA }), '999'), 2);
});

test('erro de leitura (caminho que não é diretório) estoura, para o chamador negar', () => {
  const arquivo = path.join(tmp('fase-sem-pendencia-arq-'), 'specs');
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
  const raiz = tmp('fase-sem-pendencia-cli-');
  gravarSpecs(path.join(raiz, 'specs'), arquivos);
  fs.mkdirSync(path.join(raiz, 'scripts'));
  fs.copyFileSync(SCRIPT, path.join(raiz, 'scripts', 'fase-sem-pendencia.js'));
  return raiz;
}

function cli(raiz, args = []) {
  return spawnSync(process.execPath, [path.join(raiz, 'scripts', 'fase-sem-pendencia.js'), ...args], { encoding: 'utf8' });
}

// Casos da CLI: [nome, arquivos de specs, argumentos, rc, canal onde a saída é conferida, trechos].
const CASOS_CLI = [
  ['CLI: specs limpas dão rc 0 com resumo no stdout', { '017-teste': FASE_FECHADA_LIMPA }, [], 0, 'stdout', /fase-sem-pendencia: ok \(1 spec\(s\) lidas\)/],
  [
    'CLI: reprovação dá rc 1 e arquivo:linha:motivo no stdout',
    { '017-teste': faseFechadaCom('- [ ] T1.2 — sem marca.') },
    [],
    1,
    'stdout',
    [RE_T12_SEM_MARCA, /fase-sem-pendencia: 1 achado\(s\)/],
  ],
  ['CLI: --spec sem valor dá rc 2 e uso no stderr', { '017-teste': FASE_FECHADA_LIMPA }, ['--spec'], 2, 'stderr', /uso: node scripts\/fase-sem-pendencia\.js/],
  ['CLI: --spec com número inexistente dá rc 2 e uso no stdout', { '017-teste': FASE_FECHADA_LIMPA }, ['--spec', '999'], 2, 'stdout', /uso: spec 999 não encontrada/],
];

for (const [nome, arquivos, args, rc, canal, trechos] of CASOS_CLI) {
  test(nome, () => {
    const r = cli(raizComSpecs(arquivos), args);
    assert.equal(r.status, rc, r.stdout || r.stderr);
    for (const trecho of [].concat(trechos)) assert.match(r[canal], trecho);
  });
}

test('CLI: erro de leitura (specs é arquivo, não diretório) dá rc 2 e erro no stderr', () => {
  const raiz = raizComSpecs({});
  fs.writeFileSync(path.join(raiz, 'specs'), 'não é diretório');
  const r = cli(raiz);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /fase-sem-pendencia: erro inesperado: /);
});
