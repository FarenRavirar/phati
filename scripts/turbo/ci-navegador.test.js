// Teste estático do passo que guarda a evidência da falha do navegador no CI (job `navegador-parte`): só roda com falha, sobe
// o resultado da parte (test-results/) com o nome do shard, e o config do Playwright liga trace e captura em falha, senão o
// artefato sai vazio. Lê o ci.yml e o playwright.config.js como texto; não sobe Playwright nem CI.
// Roda com: rtk node --test scripts/turbo/ci-navegador.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const RAIZ = path.join(__dirname, '..', '..');
const CI = fs.readFileSync(path.join(RAIZ, '.github/workflows/ci.yml'), 'utf8');
const CONFIG = fs.readFileSync(path.join(RAIZ, 'playwright.config.js'), 'utf8');

const NOME_PASSO = 'Guardar evidência da falha do navegador';

// Texto do job `navegador-parte`: do cabeçalho dele até o do agregador `navegador:` (mesmo nível de indentação).
function jobDaParte(texto) {
  const inicio = texto.indexOf('\n  navegador-parte:');
  if (inicio < 0) return '';
  const fim = texto.indexOf('\n  navegador:', inicio + 1);
  return texto.slice(inicio, fim < 0 ? undefined : fim);
}

// Bloco do passo pelo nome: do `- name:` dele até o próximo `- ` no mesmo nível (ou fim do job).
function passoPeloNome(job, nome) {
  const passos = job.split(/\n {6}- /);
  return passos.find((passo) => passo.includes(`name: ${nome}`)) ?? '';
}

// Lista o que falta no passo de evidência. Vazio quando está completo.
function problemasDoPasso(texto) {
  const job = jobDaParte(texto);
  const passo = passoPeloNome(job, NOME_PASSO);
  if (!passo) return ['passo de evidência ausente no navegador-parte'];
  const problemas = [];
  if (!/^\s*if: \$\{\{ failure\(\) \}\}$/m.test(passo)) problemas.push('passo sem if: ${{ failure() }}');
  if (!/uses: actions\/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4/.test(passo)) {
    problemas.push('passo sem upload-artifact v4 pinado pelo SHA já usado no ci.yml');
  }
  if (!/^\s*name: resultado-navegador-\$\{\{ matrix\.shard \}\}$/m.test(passo)) problemas.push('nome do artefato diferente de resultado-navegador-${{ matrix.shard }}');
  if (!/^\s*path: \|\n\s*test-results\/\n/m.test(passo)) problemas.push('path sem test-results/');
  if (!/^\s*if-no-files-found: ignore$/m.test(passo)) problemas.push('sem if-no-files-found: ignore');
  if (!/^\s*retention-days: 7$/m.test(passo)) problemas.push('sem retention-days: 7');
  return problemas;
}

// Config do Playwright: trace e captura de tela só em falha (o artefato depende disso).
function problemasDoConfig(texto) {
  const problemas = [];
  if (!/trace: 'retain-on-failure'/.test(texto)) problemas.push("config sem trace: 'retain-on-failure'");
  if (!/screenshot: 'only-on-failure'/.test(texto)) problemas.push("config sem screenshot: 'only-on-failure'");
  return problemas;
}

// Remove o passo de evidência do texto do ci.yml (caso negativo: o teste tem que acusar).
function semPasso(texto) {
  const inicio = texto.indexOf(`      - name: ${NOME_PASSO}`);
  const fim = texto.indexOf('\n      - ', inicio + 1);
  return texto.slice(0, inicio) + texto.slice(fim + 1);
}

test('o ci.yml real tem o passo de evidência completo no navegador-parte', () => {
  assert.deepEqual(problemasDoPasso(CI), []);
});

test('o config do Playwright liga trace e captura só em falha', () => {
  assert.deepEqual(problemasDoConfig(CONFIG), []);
});

test('sem o passo de evidência, a checagem reprova (caso negativo)', () => {
  const sem = semPasso(CI);
  assert.notEqual(sem, CI, 'a remoção do passo tem que mudar o texto');
  assert.deepEqual(problemasDoPasso(sem), ['passo de evidência ausente no navegador-parte']);
});

test('passo que roda sempre (success()) em vez de só em falha reprova', () => {
  const trocado = CI.replace(
    /(name: Guardar evidência da falha do navegador\n\s*)if: \$\{\{ failure\(\) \}\}/,
    '$1if: ${{ success() }}',
  );
  assert.notEqual(trocado, CI, 'a troca da condição tem que ocorrer');
  assert.ok(problemasDoPasso(trocado).some((p) => p.includes('if: ${{ failure() }}')));
});

test('nome do artefato sem o shard reprova', () => {
  const trocado = CI.replace('name: resultado-navegador-${{ matrix.shard }}', 'name: resultado-navegador');
  assert.notEqual(trocado, CI);
  assert.ok(problemasDoPasso(trocado).some((p) => p.includes('nome do artefato')));
});

test('config sem trace em falha reprova (caso negativo)', () => {
  const trocado = CONFIG.replace("trace: 'retain-on-failure'", "trace: 'off'");
  assert.notEqual(trocado, CONFIG);
  assert.ok(problemasDoConfig(trocado).some((p) => p.includes('trace')));
});
