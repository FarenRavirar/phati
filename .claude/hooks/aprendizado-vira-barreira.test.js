#!/usr/bin/env node
// Suíte do aprendizado-vira-barreira. Roda só este arquivo com: node --test .claude/hooks/aprendizado-vira-barreira.test.js

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { analisar, problemaDeBarreira, problemasDeTodas, contar, entradas, decidir } = require('./aprendizado-vira-barreira.js');

const HOOK = path.join(__dirname, 'aprendizado-vira-barreira.js');
const ANTIGA = '- `E001` — sintoma antigo · causa · solução · Barreira: nenhuma (motivo medido em teste de antes)';
const SEM_BARREIRA = '- `E002` — sintoma novo · causa · solução';
const COM_BARREIRA = '- `E003` — sintoma novo · causa · solução · Barreira: .githooks/verificar-migracao.js';

function repoComErrors(texto) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'aprendizado-'));
  execFileSync('git', ['init', '-q'], { cwd: repo });
  fs.mkdirSync(path.join(repo, '.specify', 'memory'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.specify', 'memory', 'errors.md'), texto, 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=teste', '-c', 'user.email=teste@example.invalid', 'commit', '-q', '-m', 'base'], { cwd: repo });
  return repo;
}

function gravarErrors(repo, texto) {
  fs.writeFileSync(path.join(repo, '.specify', 'memory', 'errors.md'), texto, 'utf8');
  return path.join(repo, '.specify', 'memory', 'errors.md');
}

test('entradas são só as linhas `- \\`E###\\`` do arquivo', () => {
  const texto = `# Erros\n\nFormato: \`E###\`\n${ANTIGA}\n${SEM_BARREIRA}\n`;
  assert.deepEqual(entradas(texto), [ANTIGA, SEM_BARREIRA]);
});

test('barreira com caminho existente no repositório é válida', () => {
  assert.equal(problemaDeBarreira(COM_BARREIRA), null);
});

test('barreira com caminho que não existe é recusada, com o caminho na mensagem', () => {
  const problema = problemaDeBarreira('- `E009` — x · Barreira: servidor/nao_existe/teste.py');
  assert.match(problema, /servidor\/nao_existe\/teste\.py, que não existe/);
});

test('linha sem o campo Barreira é recusada', () => {
  assert.match(problemaDeBarreira(SEM_BARREIRA), /falta o campo `Barreira:`/);
});

test('Barreira vazia é recusada', () => {
  assert.match(problemaDeBarreira('- `E009` — x · Barreira:   '), /está vazio/);
});

test('Barreira: nenhuma com motivo medido é aceita; sem motivo, recusada', () => {
  assert.equal(problemaDeBarreira('- `E009` — x · Barreira: nenhuma — a falha só aparece no CI, sem reproduzir local'), null);
  assert.match(problemaDeBarreira('- `E009` — x · Barreira: nenhuma'), /precisa do motivo medido/);
});

test('entrada nova sem barreira bloqueia com a linha na razão', () => {
  const razao = analisar(`${ANTIGA}\n${SEM_BARREIRA}\n`, `${ANTIGA}\n`);
  assert.match(razao, /sem barreira executável/);
  assert.match(razao, /E002/);
});

test('entrada antiga que já estava no HEAD sem barreira não é cobrada', () => {
  assert.equal(analisar(`${ANTIGA}\n`, `${ANTIGA}\n`), null);
});

test('entrada alterada sem barreira é cobrada de novo, mesmo tendo sido cobrada antes', () => {
  const alterada = SEM_BARREIRA.replace('sintoma novo', 'sintoma reescrito');
  assert.match(analisar(`${alterada}\n`, `${SEM_BARREIRA}\n`), /E002/);
});

test('entrada nova com barreira válida não bloqueia', () => {
  assert.equal(analisar(`${ANTIGA}\n${COM_BARREIRA}\n`, `${ANTIGA}\n`), null);
});

test('varredura completa reprova entrada antiga sem Barreira, que a checagem incremental ignora', () => {
  const texto = `${ANTIGA}\n${SEM_BARREIRA}\n${COM_BARREIRA}\n`;
  const problemas = problemasDeTodas(texto);
  assert.equal(problemas.length, 1);
  assert.match(problemas[0], /E002/);
  assert.equal(contar(texto).total, 3);
  assert.equal(contar(texto).comBarreira, 2);
  assert.equal(contar(texto).semCampo, 1);
});

test('--todos sai rc 1 quando há entrada sem Barreira e rc 0 quando todas têm', () => {
  const repo = repoComErrors(`# Erros\n\n${ANTIGA}\n${COM_BARREIRA}\n`);
  const comFalha = path.join(repo, '.specify', 'memory', 'errors.md');
  const falha = spawnSync(process.execPath, [HOOK, '--todos', comFalha], { encoding: 'utf8' });
  assert.equal(falha.status, 0);
  const texto = `${ANTIGA}\n${SEM_BARREIRA}\n`;
  fs.writeFileSync(comFalha, texto, 'utf8');
  const ruim = spawnSync(process.execPath, [HOOK, '--todos', comFalha], { encoding: 'utf8' });
  assert.equal(ruim.status, 1);
  assert.match(ruim.stdout, /E002/);
  assert.match(ruim.stdout, /1 sem Barreira/);
});

test('--todos reprova entrada antiga com caminho de barreira inexistente, e aceita a mesma com caminho existente', () => {
  const repo = repoComErrors(`# Erros\n\n${ANTIGA}\n${COM_BARREIRA}\n`);
  const arquivo = path.join(repo, '.specify', 'memory', 'errors.md');
  const inexistente = '- `E040` — x · sintoma · causa · solução · Barreira: servidor/nao_existe/teste.py';
  fs.writeFileSync(arquivo, `# Erros\n\n${ANTIGA}\n${inexistente}\n`, 'utf8');
  const ruim = spawnSync(process.execPath, [HOOK, '--todos', arquivo], { encoding: 'utf8' });
  assert.equal(ruim.status, 1);
  assert.match(ruim.stdout, /E040/);
  assert.match(ruim.stdout, /servidor\/nao_existe\/teste\.py, que não existe/);
  fs.writeFileSync(arquivo, `# Erros\n\n${ANTIGA}\n${COM_BARREIRA}\n`, 'utf8');
  const bom = spawnSync(process.execPath, [HOOK, '--todos', arquivo], { encoding: 'utf8' });
  assert.equal(bom.status, 0);
  assert.match(bom.stdout, /0 sem Barreira/);
});

test('decidir: arquivo que não é errors.md não é cobrado', () => {
  assert.equal(decidir({ tool_name: 'Edit', tool_input: { file_path: '/tmp/outro.md' } }), null);
  assert.equal(decidir({ tool_name: 'Edit', tool_input: {} }), null);
});

test('decidir: Edit em errors.md sem barreira na entrada nova devolve decision block', () => {
  const repo = repoComErrors(`# Erros\n\n${ANTIGA}\n`);
  const arquivo = gravarErrors(repo, `# Erros\n\n${ANTIGA}\n${SEM_BARREIRA}\n`);
  const resultado = decidir({ tool_name: 'Edit', tool_input: { file_path: arquivo } });
  assert.equal(resultado.decision, 'block');
  assert.match(resultado.reason, /E002/);
});

test('decidir: entrada nova com barreira válida passa', () => {
  const repo = repoComErrors(`# Erros\n\n${ANTIGA}\n`);
  const arquivo = gravarErrors(repo, `# Erros\n\n${ANTIGA}\n${COM_BARREIRA}\n`);
  assert.equal(decidir({ tool_name: 'Write', tool_input: { file_path: arquivo } }), null);
});

test('decidir: HEAD sem nenhuma entrada cobra todas as entradas do arquivo', () => {
  const repo = repoComErrors('# base\n');
  const arquivo = gravarErrors(repo, `# Erros\n\n${SEM_BARREIRA}\n`);
  assert.equal(decidir({ tool_name: 'Write', tool_input: { file_path: arquivo } }).decision, 'block');
});

test('payload inválido sai 0 em silêncio; errors.md sem entrada nova sai 0 sem saída', () => {
  const invalido = spawnSync(process.execPath, [HOOK], { input: 'não é json', encoding: 'utf8' });
  assert.equal(invalido.status, 0);
  assert.equal(invalido.stdout, '');
  const repo = repoComErrors(`# Erros\n\n${ANTIGA}\n`);
  const arquivo = path.join(repo, '.specify', 'memory', 'errors.md');
  const sem = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: arquivo } }), encoding: 'utf8',
  });
  assert.equal(sem.status, 0);
  assert.equal(sem.stdout, '');
});

test('o hook real, por stdin, bloqueia entrada nova sem barreira em errors.md', () => {
  const repo = repoComErrors(`# Erros\n\n${ANTIGA}\n`);
  const arquivo = gravarErrors(repo, `# Erros\n\n${ANTIGA}\n${SEM_BARREIRA}\n`);
  const processo = spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: arquivo } }), encoding: 'utf8',
  });
  assert.equal(processo.status, 0);
  assert.equal(JSON.parse(processo.stdout.trim()).decision, 'block');
});
