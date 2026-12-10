// Limites do runner de testes Python no CI (.github/workflows/ci.yml, job testes-parte). No CI o runner é dedicado e
// hospedado: o job define PHATI_TESTES_FRACAO_CPU=1 e PHATI_TESTES_VAGAS=1, então a cota é o host inteiro e não há vaga
// dividida. Motivo medido: a fração de 0,80 e as 2 vagas deram cota de 0,4 núcleo por corrida no run 48489362808, e os
// testes de tempo do login (Argon2) falharam. Os testes de tempo não podem ficar sob estrangulamento de CPU.
// Roda com: npm run testes:node -- --filter=@phati/scripts
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { calcularLimites } = require('./limites');

const RAIZ = path.resolve(__dirname, '..', '..');
const CI = path.join(RAIZ, '.github', 'workflows', 'ci.yml');
const TURBO = path.join(RAIZ, 'turbo.json');

const AMBIENTE_CI = { PHATI_TESTES_FRACAO_CPU: '1', PHATI_TESTES_VAGAS: '1' };

// Trecho do job testes-parte: do cabeçalho do job até o próximo job (linha de dois espaços com dois pontos no fim).
function trechoDoJob(texto, nome) {
  const inicio = texto.indexOf(`\n  ${nome}:\n`);
  if (inicio === -1) return null;
  const proximo = texto.slice(inicio + 1).search(/\n {2}[a-z-]+:\n/);
  return proximo === -1 ? texto.slice(inicio) : texto.slice(inicio, inicio + 1 + proximo);
}

// Confere se o bloco `env:` do job define a variável com o valor dado (indentação de seis espaços, como no ci.yml).
function jobDefine(trecho, nome, valor) {
  return new RegExp(`^ {6}${nome}: "${valor}"$`, 'm').test(trecho);
}

test('ci: o job testes-parte define fração 1 e vagas 1 no ambiente', () => {
  const trecho = trechoDoJob(fs.readFileSync(CI, 'utf8'), 'testes-parte');
  assert.ok(trecho, 'job testes-parte não encontrado no ci.yml');
  assert.equal(jobDefine(trecho, 'PHATI_TESTES_FRACAO_CPU', '1'), true, 'falta PHATI_TESTES_FRACAO_CPU: "1" no job testes-parte');
  assert.equal(jobDefine(trecho, 'PHATI_TESTES_VAGAS', '1'), true, 'falta PHATI_TESTES_VAGAS: "1" no job testes-parte');
});

test('ci: a checagem recusa o job sem a variável ou com valor diferente (caminho infeliz)', () => {
  const trecho = trechoDoJob(fs.readFileSync(CI, 'utf8'), 'testes-parte');
  const sem = trecho.replace(/^ {6}PHATI_TESTES_VAGAS: "1"\n/m, '');
  assert.equal(jobDefine(sem, 'PHATI_TESTES_VAGAS', '1'), false, 'remoção da variável deveria ser pega');
  const outro = trecho.replace('PHATI_TESTES_FRACAO_CPU: "1"', 'PHATI_TESTES_FRACAO_CPU: "0.8"');
  assert.equal(jobDefine(outro, 'PHATI_TESTES_FRACAO_CPU', '1'), false, 'valor 0.8 deveria ser pego');
});

test('limites: no CI, host de 4 núcleos dá cota de 4 núcleos e uma vaga', () => {
  const limites = calcularLimites({ nproc: 4, memTotalMb: 16000, cpuMaxCores: null }, AMBIENTE_CI);
  assert.equal(limites.cpus, 4);
  assert.equal(limites.vagas, 1);
  assert.equal(limites.cpusPorCorrida, 4);
  assert.equal(limites.xdist, 4);
});

test('turbo: o task testes:python repassa fração e vagas ao script', () => {
  const env = JSON.parse(fs.readFileSync(TURBO, 'utf8')).tasks['testes:python'].env;
  assert.ok(env.includes('PHATI_TESTES_FRACAO_CPU'), 'turbo.json não repassa PHATI_TESTES_FRACAO_CPU');
  assert.ok(env.includes('PHATI_TESTES_VAGAS'), 'turbo.json não repassa PHATI_TESTES_VAGAS');
});
