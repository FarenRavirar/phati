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

// Devolve a lista de problemas do texto do workflow; vazia = ligação íntegra.
function problemasDaLigacao(texto) {
  const problemas = [];
  if (!/^ {10}- rust$/m.test(texto)) problemas.push('matriz sem rust');
  if (!/^ {6}codeql_rust: \$\{\{ steps\.escopo\.outputs\.rust \}\}$/m.test(texto)) {
    problemas.push('job escopo não expõe codeql_rust');
  }
  const passos = texto.split(GATE_RUST).length - 1;
  if (passos < 2) problemas.push(`gate rust em ${passos} passo(s), esperado 2 (init e análise)`);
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
  assert.ok(problemasDaLigacao(sem_um_gate).some((p) => p.startsWith('gate rust em 1')));
});

test('reprova se o escopo parar de expor codeql_rust ou a matriz perder rust', () => {
  const texto = lerWorkflow();
  const sem_saida = texto.replace('codeql_rust: ${{ steps.escopo.outputs.rust }}', 'codeql_rust: false');
  assert.ok(problemasDaLigacao(sem_saida).includes('job escopo não expõe codeql_rust'));
  const sem_matriz = texto.replace(/^ {10}- rust$/m, '          - outra');
  assert.ok(problemasDaLigacao(sem_matriz).includes('matriz sem rust'));
});
