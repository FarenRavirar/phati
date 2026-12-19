'use strict';
// Ligação do job `rust` do CodeQL (.github/workflows/codeql.yml) ao escopo do job `escopo`: a matriz tem rust,
// o escopo expõe codeql_rust e os dois passos (init e análise) só rodam com esse gate. Se algum deles sair, reprova.
// Roda com: node --test scripts/
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const RAIZ = path.join(__dirname, '..');
const CAMINHO = path.join(RAIZ, '.github', 'workflows', 'codeql.yml');
const GATE_RUST = "matrix.linguagem == 'rust' && needs.escopo.outputs.codeql_rust != 'false'";
const PASSOS_GATE = ['Inicializar o CodeQL', 'Executar a análise do CodeQL'];
const { blocoDoPasso } = require('./passos-ci.js');

function passoComGate(texto, nome) {
  const bloco = blocoDoPasso(texto, nome);
  if (!bloco) return false;
  const linhaIf = bloco.split(/\r?\n/).find((linha) => linha.trimStart().startsWith('if:'));
  return Boolean(linhaIf && linhaIf.includes(GATE_RUST));
}

// Devolve a lista de problemas do texto do workflow; vazia = ligação íntegra.
function problemasDaLigacao(texto) {
  const problemas = [];
  if (!/^ {10}- rust$/m.test(texto)) problemas.push('matriz sem rust');
  if (!/^ {6}codeql_rust: \$\{\{ steps\.escopo\.outputs\.rust \}\}$/m.test(texto)) {
    problemas.push('job escopo não expõe codeql_rust');
  }
  for (const nome of PASSOS_GATE) {
    if (!passoComGate(texto, nome)) problemas.push(`gate rust ausente no passo: ${nome}`);
  }
  if (!texto.includes('languages: ${{ matrix.linguagem }}')) problemas.push('init sem matrix.linguagem');
  if (!texto.includes('category: "/language:${{ matrix.linguagem }}"')) problemas.push('análise sem categoria por linguagem');
  return problemas;
}

const lerWorkflow = () => fs.readFileSync(CAMINHO, 'utf8').replace(/\r\n/g, '\n');

test('codeql.yml: job rust está ligado à matriz, ao escopo e aos dois gates', () => {
  assert.deepEqual(problemasDaLigacao(lerWorkflow()), []);
});

test('reprova se o gate rust sair de um dos dois passos', () => {
  const texto = lerWorkflow();
  const primeiro = texto.indexOf(GATE_RUST);
  const sem_um_gate = texto.slice(0, primeiro) + texto.slice(primeiro).replace(GATE_RUST, 'true');
  assert.ok(
    problemasDaLigacao(sem_um_gate).some((p) => p.includes('Inicializar o CodeQL')),
    problemasDaLigacao(sem_um_gate).join('; '),
  );
});

test('reprova gate removido do segundo passo mesmo duplicado no primeiro', () => {
  const texto = lerWorkflow();
  const primeiro = texto.indexOf(GATE_RUST);
  const segundo = texto.indexOf(GATE_RUST, primeiro + GATE_RUST.length);
  assert.ok(segundo > primeiro, 'dois gates esperados');
  // Remove só o gate do segundo passo; o total de ocorrências continua >= 2 pelo primeiro duplicado.
  const semSegundo = texto.slice(0, segundo) + texto.slice(segundo).replace(GATE_RUST, 'true');
  const mutado = semSegundo.slice(0, primeiro) + semSegundo.slice(primeiro).replace(GATE_RUST, `${GATE_RUST} && ${GATE_RUST}`);
  assert.ok(
    problemasDaLigacao(mutado).some((p) => p.includes('Executar a análise do CodeQL')),
    problemasDaLigacao(mutado).join('; '),
  );
});

test('reprova se o escopo parar de expor codeql_rust ou a matriz perder rust', () => {
  const texto = lerWorkflow();
  const sem_saida = texto.replace('codeql_rust: ${{ steps.escopo.outputs.rust }}', 'codeql_rust: false');
  assert.ok(problemasDaLigacao(sem_saida).includes('job escopo não expõe codeql_rust'));
  const sem_matriz = texto.replace(/^ {10}- rust$/m, '          - outra');
  assert.ok(problemasDaLigacao(sem_matriz).includes('matriz sem rust'));
});
