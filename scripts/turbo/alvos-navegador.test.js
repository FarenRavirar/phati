// Testes de admite() (scripts/turbo/alvos-navegador.js): caminho feliz e infeliz, com a config real (playwright.config.js).
// Roda com: npm run testes:node -- --filter=@phati/scripts
const test = require('node:test');
const assert = require('node:assert/strict');
const { admite } = require('./alvos-navegador');

// Sem variáveis PHATI_PROVA_* no ambiente desta suíte: a rodada comum é o caso padrão.
test('spec comum da pasta navegador é admitido pela rodada comum', () => {
  assert.equal(admite('navegador/casca.spec.js'), true);
});

test('auxiliar sem .spec.js em navegador/ não é admitido', () => {
  assert.equal(admite('navegador/apoio.js'), false);
});

test('spec fora da pasta de testes do navegador não é admitido', () => {
  assert.equal(admite('servidor/x.spec.js'), false);
});

test('caminho que escapa da pasta de testes com .. não é admitido', () => {
  assert.equal(admite('navegador/../servidor/x.spec.js'), false);
});

test('spec que um testIgnore da config exclui não é admitido', () => {
  assert.equal(admite('navegador/fundo-google.spec.js'), false);
});
