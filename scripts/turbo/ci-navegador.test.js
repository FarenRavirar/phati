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
const PACOTE_NAVEGADOR = fs.readFileSync(path.join(RAIZ, 'navegador/package.json'), 'utf8');
const SH_NAVEGADOR = fs.readFileSync(path.join(RAIZ, 'scripts/turbo/testes-navegador.sh'), 'utf8');
const SH_RUST = fs.readFileSync(path.join(RAIZ, 'scripts/turbo/testes-navegador-rust.sh'), 'utf8');
const { blocoDoPasso, passoDesabilitado } = require('../passos-ci.js');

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

// Cadeia de execução do `playwright test` nos jobs de navegador: job navegador-parte (matriz) → turbo → navegador/package.json →
// testes-navegador.sh → binário; e job navegador-rust → testes-navegador-rust.sh → `npx playwright test`. Lê o texto de cada
// ponto; não sobe Playwright. Cada ponto tem de existir, não estar desabilitado por `if` e chamar o executor de teste.
function problemasDeExecucao({ ci, pacote, shNavegador, shRust }) {
  const problemas = [];
  const passoTurbo = blocoDoPasso(jobDaParte(ci), 'Testes de navegador via Turborepo');
  if (!passoTurbo) problemas.push('navegador-parte sem o passo Testes de navegador via Turborepo');
  else {
    if (!/^\s*run: npx turbo run testes:navegador\s*$/m.test(passoTurbo)) problemas.push('navegador-parte: passo não roda turbo run testes:navegador');
    if (passoDesabilitado(passoTurbo)) problemas.push('navegador-parte: passo desabilitado por if');
  }
  const passoRust = blocoDoPasso(ci, 'Testes de navegador Rust (pilha Rust efêmera)');
  if (!passoRust) problemas.push('navegador-rust sem o passo Testes de navegador Rust');
  else {
    if (!/^\s*run: bash scripts\/turbo\/testes-navegador-rust\.sh navegador\/rust-\*\.spec\.js\s*$/m.test(passoRust)) problemas.push('navegador-rust: passo não roda o harness Rust');
    if (passoDesabilitado(passoRust)) problemas.push('navegador-rust: passo desabilitado por if');
  }
  const scripts = JSON.parse(pacote).scripts ?? {};
  if (!/bash \.\.\/scripts\/turbo\/testes-navegador\.sh/.test(scripts['testes:navegador'] ?? '')) problemas.push('navegador/package.json: testes:navegador não chama testes-navegador.sh');
  if (!/^\s*local argumentos=\(test\)\s*$/m.test(shNavegador)) problemas.push('testes-navegador.sh: argumentos do Playwright sem o comando test');
  if (!/"\$RAIZ\/node_modules\/\.bin\/playwright" "\$\{argumentos\[@\]\}"/.test(shNavegador)) problemas.push('testes-navegador.sh: rodar_playwright não invoca o binário do Playwright');
  if (!/^(?:\s*PHATI_\w+=1\s+)?rodar_playwright\s/m.test(shNavegador)) problemas.push('testes-navegador.sh: nenhuma rodada chama rodar_playwright');
  if (!/^npx playwright test "\$@"\s*$/m.test(shRust)) problemas.push('testes-navegador-rust.sh sem npx playwright test "$@"');
  return problemas;
}

const REAL = { ci: CI, pacote: PACOTE_NAVEGADOR, shNavegador: SH_NAVEGADOR, shRust: SH_RUST };

// Cada mutação troca um ponto da cadeia; a checagem tem de acusar o ponto trocado.
function mutar(campo, de, para) {
  assert.ok(REAL[campo].includes(de), `trecho a trocar ausente em ${campo}: ${de}`);
  return { ...REAL, [campo]: REAL[campo].replace(de, para) };
}

test('os pontos de execução do Playwright de teste no CI estão íntegros', () => {
  assert.deepEqual(problemasDeExecucao(REAL), []);
});

test('mutação: navegador-parte sem turbo run testes:navegador reprova', () => {
  const r = problemasDeExecucao(mutar('ci', '        run: npx turbo run testes:navegador\n', '        run: echo pulado\n'));
  assert.ok(r.includes('navegador-parte: passo não roda turbo run testes:navegador'), r.join(' | '));
});

test('mutação: navegador-parte com o passo de testes desabilitado por if reprova', () => {
  const r = problemasDeExecucao(mutar('ci', '      - name: Testes de navegador via Turborepo\n', '      - name: Testes de navegador via Turborepo\n        if: ${{ false }}\n'));
  assert.ok(r.includes('navegador-parte: passo desabilitado por if'), r.join(' | '));
});

test('mutação: navegador-rust sem o harness reprova', () => {
  const r = problemasDeExecucao(mutar('ci', 'run: bash scripts/turbo/testes-navegador-rust.sh navegador/rust-*.spec.js', 'run: echo pulado'));
  assert.ok(r.includes('navegador-rust: passo não roda o harness Rust'), r.join(' | '));
});

test('mutação: testes:navegador que não chama testes-navegador.sh reprova', () => {
  const r = problemasDeExecucao(mutar('pacote', 'bash ../scripts/turbo/testes-navegador.sh', 'echo'));
  assert.ok(r.includes('navegador/package.json: testes:navegador não chama testes-navegador.sh'), r.join(' | '));
});

test('mutação: argumentos do Playwright sem test reprova', () => {
  const r = problemasDeExecucao(mutar('shNavegador', 'local argumentos=(test)', 'local argumentos=(tst)'));
  assert.ok(r.includes('testes-navegador.sh: argumentos do Playwright sem o comando test'), r.join(' | '));
});

test('mutação: rodar_playwright sem invocar o binário reprova', () => {
  const r = problemasDeExecucao(mutar('shNavegador', '"$RAIZ/node_modules/.bin/playwright" "${argumentos[@]}"', 'echo "${argumentos[@]}"'));
  assert.ok(r.includes('testes-navegador.sh: rodar_playwright não invoca o binário do Playwright'), r.join(' | '));
});

test('mutação: nenhuma rodada chama rodar_playwright reprova', () => {
  const trocado = SH_NAVEGADOR.replace(/^((?:\s*PHATI_\w+=1\s+)?)rodar_playwright /gm, '$1true ');
  const r = problemasDeExecucao({ ...REAL, shNavegador: trocado });
  assert.ok(r.includes('testes-navegador.sh: nenhuma rodada chama rodar_playwright'), r.join(' | '));
});

test('mutação: npx playwright tst no harness Rust reprova', () => {
  const r = problemasDeExecucao(mutar('shRust', 'npx playwright test "$@"', 'npx playwright tst "$@"'));
  assert.ok(r.includes('testes-navegador-rust.sh sem npx playwright test "$@"'), r.join(' | '));
});
