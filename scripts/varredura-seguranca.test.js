'use strict';
// Contrato da varredura de segurança: CodeQL, Dependabot e actions fixadas por SHA.
// Roda com: node --test scripts/
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const RAIZ = path.join(__dirname, '..');
const ler = (...partes) => fs.readFileSync(path.join(RAIZ, ...partes), 'utf8').replace(/\r\n/g, '\n');
const { problemasPassosSeguranca, mutarPassosSeguranca } = require('./passos-ci.js');

test('todo `uses:` dos workflows é fixado por SHA de 40 caracteres', () => {
  const pasta = path.join(RAIZ, '.github', 'workflows');
  const nomes = fs.readdirSync(pasta).filter((n) => /\.ya?ml$/.test(n));
  assert.ok(nomes.length > 0);
  for (const nome of nomes) {
    const usos = ler('.github', 'workflows', nome).match(/^\s*(?:- )?uses: .+$/gm) ?? [];
    for (const uso of usos) {
      assert.match(uso, /@[0-9a-f]{40}( #.*)?$/, `${nome}: ${uso.trim()} sem SHA`);
    }
  }
});

test('CodeQL: python, javascript-typescript, actions e rust com fonte oficial, escrita só em security-events no job', () => {
  const texto = ler('.github', 'workflows', 'codeql.yml');
  for (const linguagem of ['python', 'javascript-typescript', 'actions', 'rust']) {
    assert.match(texto, new RegExp(`^ {10}- ${linguagem}$`, 'm'), `falta ${linguagem}`);
  }
  assert.match(
    texto,
    /codeql\.github\.com\/docs\/codeql-overview\/supported-languages-and-frameworks/,
    'CodeQL Rust precisa da fonte oficial da versão consultada',
  );
  assert.match(texto, /^permissions:\n {2}contents: read\n/m, 'permissão global só de leitura');
  assert.match(texto, /security-events: write/);
  assert.equal((texto.match(/: write/g) ?? []).length, 1, 'única permissão de escrita é security-events');
  assert.match(texto, /build-mode: none/);
});

test('Dependabot: github-actions, pip, cargo, docker e docker-compose, todos semanais', () => {
  const texto = ler('.github', 'dependabot.yml');
  for (const ecossistema of ['github-actions', 'pip', 'cargo', 'docker', 'docker-compose']) {
    assert.match(texto, new RegExp(`^  - package-ecosystem: ${ecossistema}$`, 'm'), `falta ${ecossistema}`);
  }
  assert.equal((texto.match(/interval: weekly/g) ?? []).length, 5);
  assert.doesNotMatch(texto, /auto-?merge/i, 'Dependabot só abre PR; nunca mergeia');

  const inicioCargo = texto.indexOf('  - package-ecosystem: cargo\n');
  assert.ok(inicioCargo >= 0, 'bloco do cargo ausente');
  const resto = texto.slice(inicioCargo);
  const proximo = resto.indexOf('\n  - package-ecosystem:', 1);
  const blocoCargo = proximo === -1 ? resto : resto.slice(0, proximo);
  assert.match(blocoCargo, /^    directory: "\/"$/m);
  assert.match(blocoCargo, /^      interval: weekly$/m);
  assert.match(blocoCargo, /^      - dependencies$/m);
  assert.match(blocoCargo, /^      - rust$/m);
});

test('Cargo.lock: todo pacote de registro tem checksum SHA-256', () => {
  const lock = ler('Cargo.lock');
  const pacotes = lock.split('[[package]]').slice(1);
  assert.ok(pacotes.length > 0, 'Cargo.lock sem pacotes');
  for (const pacote of pacotes) {
    if (!/^source = "registry\+/m.test(pacote)) continue;
    const nome = /^name = "([^"]+)"/m.exec(pacote)?.[1] ?? 'desconhecido';
    assert.match(
      pacote,
      /^checksum = "[0-9a-f]{64}"$/m,
      `pacote ${nome} sem checksum SHA-256`,
    );
  }
});

test('CI Rust: cargo deny e cargo audit seguem passos obrigatórios e habilitados', () => {
  const ci = ler('.github', 'workflows', 'ci.yml');
  assert.deepEqual(problemasPassosSeguranca(ci), []);

  const mutado = mutarPassosSeguranca(ci);
  assert.notEqual(mutado, ci, 'mutação com if falso não aplicou');
  assert.deepEqual(problemasPassosSeguranca(mutado), [
    'passo desabilitado por if: Licenças, origens e advisories (cargo deny)',
    'passo desabilitado por if: Vulnerabilidades (cargo audit)',
  ]);
});
