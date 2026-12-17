'use strict';
// Contrato da varredura de segurança: CodeQL, Dependabot e actions fixadas por SHA.
// Roda com: node --test scripts/
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const RAIZ = path.join(__dirname, '..');
const ler = (...partes) => fs.readFileSync(path.join(RAIZ, ...partes), 'utf8').replace(/\r\n/g, '\n');

// Bloco de um passo do workflow: da linha `- name: <nome>` até o próximo item no mesmo recuo ou menos.
function blocoDoPasso(texto, nome) {
  const linhas = texto.split(/\r?\n/);
  const inicio = linhas.findIndex((linha) => linha.trim() === `- name: ${nome}`);
  if (inicio === -1) return null;
  const indentacao = linhas[inicio].match(/^(\s*)/)[1].length;
  let fim = linhas.length;
  for (let i = inicio + 1; i < linhas.length; i += 1) {
    if (linhas[i].trim() === '') continue;
    const recuo = linhas[i].match(/^(\s*)/)[1].length;
    if (recuo <= indentacao) {
      fim = i;
      break;
    }
  }
  return linhas.slice(inicio, fim).join('\n');
}

function condicaoEhFalsa(valor) {
  let expressao = valor.trim().replace(/\s+#.*$/, '').trim();
  expressao = expressao.replace(/^['"]|['"]$/g, '').trim();
  const dentro = /^\$\{\{([\s\S]*)\}\}$/.exec(expressao);
  if (dentro) expressao = dentro[1].trim();
  expressao = expressao.replace(/^\((.*)\)$/, '$1').trim();
  return /^(?:false|0)$/i.test(expressao) || /^!\s*true$/i.test(expressao);
}

function passoDesabilitado(passo) {
  const condicao = /^\s*if:\s*(.+)$/m.exec(passo);
  return Boolean(condicao && condicaoEhFalsa(condicao[1]));
}

function problemasPassosSeguranca(ci) {
  const problemas = [];
  const passos = [
    { nome: 'Licenças, origens e advisories (cargo deny)', comando: 'cargo deny check' },
    { nome: 'Vulnerabilidades (cargo audit)', comando: 'cargo audit' },
  ];
  for (const { nome, comando } of passos) {
    const bloco = blocoDoPasso(ci, nome);
    if (!bloco) {
      problemas.push(`passo ausente: ${nome}`);
      continue;
    }
    const run = new RegExp(`^\\s*run:\\s*${comando.replace(/ /g, '\\s+')}\\s*$`, 'm');
    if (!run.test(bloco)) problemas.push(`passo sem run: ${nome}`);
    if (passoDesabilitado(bloco)) problemas.push(`passo desabilitado por if: ${nome}`);
  }
  return problemas;
}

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

  const mutado = ci
    .replace(
      '      - name: Licenças, origens e advisories (cargo deny)\n        run: cargo deny check',
      '      - name: Licenças, origens e advisories (cargo deny)\n        if: ${{ false }}\n        run: cargo deny check',
    )
    .replace(
      '      - name: Vulnerabilidades (cargo audit)\n        run: cargo audit',
      '      - name: Vulnerabilidades (cargo audit)\n        if: ${{ false }}\n        run: cargo audit',
    );
  assert.notEqual(mutado, ci, 'mutação com if falso não aplicou');
  const problemas = problemasPassosSeguranca(mutado);
  assert.ok(
    problemas.some((problema) => problema.includes('cargo deny')),
    `cargo deny desabilitado não foi rejeitado: ${JSON.stringify(problemas)}`,
  );
  assert.ok(
    problemas.some((problema) => problema.includes('cargo audit')),
    `cargo audit desabilitado não foi rejeitado: ${JSON.stringify(problemas)}`,
  );
});
