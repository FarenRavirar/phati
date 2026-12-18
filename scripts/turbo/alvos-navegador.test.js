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
  for (const arquivo of ['navegador/rust-acesso.spec.js', 'navegador/rust-mapa-ui.spec.js', 'navegador/rust-mapa.spec.js']) {
    assert.equal(admite(arquivo), false, arquivo);
  }
});

// Semântica de testIgnore (Playwright 1.64.1, medida com `playwright test --list` e reporter json, 2026-12-09):
// o testIgnore do projeto substitui o da raiz; projeto sem o seu herda o da raiz. A config real repete a lista
// nos dois níveis, então estes casos usam uma config sintética para provar as duas regras.
test('testIgnore do projeto substitui o da raiz: projeto que declara lista vazia roda o spec que a raiz excluiria', () => {
  const configuracao = { testDir: 'navegador', testIgnore: [/casca\.spec\.js$/], projects: [{ testIgnore: [] }] };
  assert.equal(admite('navegador/casca.spec.js', configuracao), true);
});

test('projeto sem testIgnore herda o da raiz: spec excluído pela raiz não é admitido', () => {
  const configuracao = { testDir: 'navegador', testIgnore: [/casca\.spec\.js$/], projects: [{ name: 'sem-lista' }] };
  assert.equal(admite('navegador/casca.spec.js', configuracao), false);
});

test('spec que todos os projetos excluem não é admitido', () => {
  const configuracao = { testDir: 'navegador', projects: [{ testIgnore: [/casca\.spec\.js$/] }, { testIgnore: [/casca\.spec\.js$/] }] };
  assert.equal(admite('navegador/casca.spec.js', configuracao), false);
});
