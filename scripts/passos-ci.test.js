'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  blocoDoPasso,
  condicaoEhFalsa,
  passoDesabilitado,
  problemasPassosSeguranca,
  mutarPassosSeguranca,
} = require('./passos-ci.js');

const CI_OK = [
  '      - name: Licenças, origens e advisories (cargo deny)',
  '        run: cargo deny check',
  '      - name: Vulnerabilidades (cargo audit)',
  '        run: cargo audit',
  '',
].join('\n');

test('blocoDoPasso recorta o passo até o próximo item do mesmo recuo', () => {
  const bloco = blocoDoPasso(CI_OK, 'Licenças, origens e advisories (cargo deny)');
  assert.equal(bloco, '      - name: Licenças, origens e advisories (cargo deny)\n        run: cargo deny check');
  assert.equal(blocoDoPasso(CI_OK, 'Passo inexistente'), null);
});

test('condicaoEhFalsa e passoDesabilitado reconhecem os casos falsos e não os verdadeiros', () => {
  for (const valor of ['false', '0', '!true', "${{ false }}", "'false'", '(false)', 'false # comentário']) {
    assert.equal(condicaoEhFalsa(valor), true, valor);
  }
  for (const valor of ['true', '1', "${{ true }}", "success()"]) {
    assert.equal(condicaoEhFalsa(valor), false, valor);
  }
  assert.equal(passoDesabilitado('      - name: x\n        if: ${{ false }}\n        run: true'), true);
  assert.equal(passoDesabilitado('      - name: x\n        run: true'), false);
});

test('problemasPassosSeguranca passa com os dois passos habilitados e acusa cada defeito', () => {
  assert.deepEqual(problemasPassosSeguranca(CI_OK), []);

  const semDeny = CI_OK.replace(/ {6}- name: Licenças[\s\S]*?cargo deny check\n/, '');
  assert.ok(problemasPassosSeguranca(semDeny).includes('passo ausente: Licenças, origens e advisories (cargo deny)'));

  const semRun = CI_OK.replace('        run: cargo audit\n', '');
  assert.ok(problemasPassosSeguranca(semRun).includes('passo sem run: Vulnerabilidades (cargo audit)'));

  const desabilitado = CI_OK.replace(
    '      - name: Vulnerabilidades (cargo audit)\n        run: cargo audit',
    '      - name: Vulnerabilidades (cargo audit)\n        if: ${{ false }}\n        run: cargo audit',
  );
  assert.ok(problemasPassosSeguranca(desabilitado).includes('passo desabilitado por if: Vulnerabilidades (cargo audit)'));
});

test('mutarPassosSeguranca desabilita os dois passos com if falso', () => {
  const mutado = mutarPassosSeguranca(CI_OK);
  assert.notEqual(mutado, CI_OK);
  assert.deepEqual(problemasPassosSeguranca(mutado), [
    'passo desabilitado por if: Licenças, origens e advisories (cargo deny)',
    'passo desabilitado por if: Vulnerabilidades (cargo audit)',
  ]);
});

test('problemasPassosSeguranca recusa qualquer if nos passos de seguranca', () => {
  const comIf = CI_OK.replace(
    '        run: cargo deny check',
    '        if: ${{ failure() }}\n        run: cargo deny check',
  );
  assert.deepEqual(problemasPassosSeguranca(comIf), [
    'passo desabilitado por if: Licenças, origens e advisories (cargo deny)',
  ]);
  const comIfVerdadeiro = CI_OK.replace(
    '        run: cargo audit',
    '        if: success()\n        run: cargo audit',
  );
  assert.deepEqual(problemasPassosSeguranca(comIfVerdadeiro), [
    'passo desabilitado por if: Vulnerabilidades (cargo audit)',
  ]);
});

test('condicaoEhFalsa e passoDesabilitado lidam com entrada hostil longa', () => {
  const espacos = ' '.repeat(40000);
  const inicio = Date.now();
  assert.equal(condicaoEhFalsa(`false${espacos}x`), false);
  assert.equal(condicaoEhFalsa(`false${espacos}# comentario`), true);
  assert.equal(condicaoEhFalsa(`${espacos}false`), true);
  assert.equal(passoDesabilitado(`- name: x\n  if:${espacos}false\n  run: x`), true);
  assert.ok(Date.now() - inicio < 500, 'regex voltou a ter backtracking super-linear');
});
