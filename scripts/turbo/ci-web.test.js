// Teste estático do CI do front SvelteKit (spec 020, T5.9.9): job `web` (Node, npm ci, svelte-check, vitest, build), passo de
// tipos da raiz com web/ instalado, job `navegador-rust` (harness da pilha Rust) nos agregadores, e nenhum resíduo wasm.
// Lê o ci.yml e o harness como texto; não sobe CI, Docker nem Playwright.
// Roda com: rtk node --test scripts/turbo/ci-web.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { blocoDoPasso, problemasPassosWeb, problemasSemWasm } = require('../passos-ci.js');

const RAIZ = path.join(__dirname, '..', '..');
const CI = fs.readFileSync(path.join(RAIZ, '.github/workflows/ci.yml'), 'utf8');
const HARNESS = fs.readFileSync(path.join(RAIZ, 'scripts/turbo/testes-navegador-rust.sh'), 'utf8');

// Trecho de um job: do cabeçalho `  nome:` até o próximo cabeçalho de job.
function trechoDoJob(texto, nome) {
  const inicio = texto.indexOf(`\n  ${nome}:\n`);
  if (inicio === -1) return null;
  const proximo = texto.slice(inicio + 1).search(/\n {2}[a-z-]+:\n/);
  return proximo === -1 ? texto.slice(inicio) : texto.slice(inicio, inicio + 1 + proximo);
}

test('o ci.yml real tem todos os passos do front com comando e sem if desabilitado', () => {
  assert.deepEqual(problemasPassosWeb(CI), []);
});

test('o ci.yml real não tem resíduo wasm (wasm-bindgen, wasm32, ponte_mapa)', () => {
  assert.deepEqual(problemasSemWasm(CI), []);
});

test('o harness da pilha Rust não tem passo wasm', () => {
  assert.deepEqual(problemasSemWasm(HARNESS), []);
});

test('job web: Node 24, npm ci em web/ e o front roda svelte-check, vitest e build', () => {
  const job = trechoDoJob(CI, 'web');
  assert.ok(job, 'job web ausente');
  assert.match(job, /node-version: "24"/);
  assert.match(job, /needs: escopo\n/);
  assert.match(job, /if: \$\{\{ !cancelled\(\) && needs\.escopo\.outputs\.node != 'false' \}\}/);
  assert.match(job, /working-directory: web\n {8}run: npm ci --ignore-scripts && \.\/node_modules\/\.bin\/svelte-kit sync/);
});

test('mutação: sem o svelte-check (run: npm run tipos) o teste reprova', () => {
  const trocado = CI.replace('        run: npm run tipos\n', '        run: echo pulado\n');
  assert.notEqual(trocado, CI, 'a troca tem que ocorrer');
  assert.ok(problemasPassosWeb(trocado).includes('passo sem run: Tipos do front (svelte-check)'));
});

test('mutação: run com prefixo echo (echo npm run tipos) não conta como o comando e reprova', () => {
  const trocado = CI.replace('        run: npm run tipos\n', '        run: echo npm run tipos\n');
  assert.notEqual(trocado, CI, 'a troca tem que ocorrer');
  assert.ok(problemasPassosWeb(trocado).includes('passo sem run: Tipos do front (svelte-check)'));
});

test('mutação: vitest com if: ${{ false }} reprova', () => {
  const trocado = CI.replace('      - name: Testes do front (vitest)\n', '      - name: Testes do front (vitest)\n        if: ${{ false }}\n');
  assert.notEqual(trocado, CI, 'a troca tem que ocorrer');
  assert.ok(problemasPassosWeb(trocado).includes('passo desabilitado por if: Testes do front (vitest)'));
});

test('mutação: sem o passo de build do front reprova (caso negativo)', () => {
  const trocado = CI.replace('      - name: Build do front\n        working-directory: web\n        run: npm run build\n', '');
  assert.notEqual(trocado, CI, 'a remoção tem que ocorrer');
  assert.ok(problemasPassosWeb(trocado).includes('passo ausente: Build do front'));
});

test('mutação: wasm reintroduzido no CI reprova', () => {
  const trocado = `${CI}\n# cargo install --locked --version 0.2.130 wasm-bindgen-cli\n`;
  assert.ok(problemasSemWasm(trocado).some((linha) => linha.includes('wasm-bindgen')));
});

test('mutação: harness Rust sem alvo rust-*.spec.js reprova o passo navegador-rust', () => {
  const trocado = CI.replace(
    'run: bash scripts/turbo/testes-navegador-rust.sh navegador/rust-*.spec.js',
    'run: bash scripts/turbo/testes-navegador-rust.sh navegador/mapa.spec.js',
  );
  assert.notEqual(trocado, CI, 'a troca tem que ocorrer');
  assert.ok(problemasPassosWeb(trocado).includes('passo sem run: Testes de navegador Rust (pilha Rust efêmera)'));
});

test('o job web entra no agregador testes, que reprova quando ele falha', () => {
  const agregador = trechoDoJob(CI, 'testes');
  assert.match(agregador, /needs: \[escopo, testes-parte, rust, web, ensaio-restauracao\]/);
  assert.match(agregador, /WEB: \$\{\{ needs\.web\.result \}\}/);
  assert.match(agregador, /if \[ "\$NODE" != "false" \] && \[ "\$WEB" != "\$SUCESSO" \]; then[^\n]*exit 1; fi/);
  const sem = agregador.replace('needs: [escopo, testes-parte, rust, web, ensaio-restauracao]', 'needs: [escopo, testes-parte, rust, ensaio-restauracao]');
  assert.notEqual(sem, agregador, 'a remoção tem que ocorrer');
  assert.equal(/needs: \[escopo, testes-parte, rust, web, ensaio-restauracao\]/.test(sem), false, 'a remoção de web do needs deveria ser pega');
});

test('o passo de tipos da raiz tem o web instalado, só na parte 2 com python ou node', () => {
  const parte = trechoDoJob(CI, 'testes-parte');
  const passo = blocoDoPasso(parte, 'Dependências do front para tipos (web/)');
  assert.ok(passo, 'passo de web/ para tipos ausente');
  assert.match(passo, /if: \$\{\{ matrix\.parte == 2 && \(needs\.escopo\.outputs\.python != 'false' \|\| needs\.escopo\.outputs\.node != 'false'\) \}\}/);
  assert.match(passo, /working-directory: web/);
  assert.match(passo, /run: npm ci --ignore-scripts && \.\/node_modules\/\.bin\/svelte-kit sync/);
});

test('mutação: sem o passo de web/ para tipos, a parte 2 não tem .svelte-kit e o teste reprova', () => {
  const parte = trechoDoJob(CI, 'testes-parte');
  const sem = parte.replace('      - name: Dependências do front para tipos (web/)\n', '      - name: removido\n');
  assert.notEqual(sem, parte, 'a troca tem que ocorrer');
  assert.equal(blocoDoPasso(sem, 'Dependências do front para tipos (web/)'), null);
});

test('job navegador-rust: roda o harness com os specs rust e entra no agregador navegador', () => {
  const job = trechoDoJob(CI, 'navegador-rust');
  assert.ok(job, 'job navegador-rust ausente');
  assert.match(job, /if: \$\{\{ !cancelled\(\) && \(needs\.escopo\.outputs\.rust != 'false' \|\| needs\.escopo\.outputs\.navegador != 'false'\) \}\}/);
  assert.match(job, /run: bash scripts\/turbo\/testes-navegador-rust\.sh navegador\/rust-\*\.spec\.js/);
  const agregador = trechoDoJob(CI, 'navegador');
  assert.match(agregador, /needs: \[escopo, navegador-parte, navegador-rust\]/);
  assert.match(agregador, /RUST_NAVEGADOR: \$\{\{ needs\.navegador-rust\.result \}\}/);
  const sem = agregador.replace('needs: [escopo, navegador-parte, navegador-rust]', 'needs: [escopo, navegador-parte]');
  assert.notEqual(sem, agregador, 'a remoção tem que ocorrer');
  assert.equal(/navegador-rust\]/.test(sem), false, 'a remoção de navegador-rust do needs deveria ser pega');
});

// Linha do agregador `navegador` que reprova quando navegador-rust não tem sucesso: tem de sair com exit 1 (lida do ci.yml).
const LINHA_RUST_REPROVA = /if \[ "\$RUST_NAVEGADOR" != "success" \]; then[^\n]*exit 1; fi/;
const reprovaQuandoRustFalha = (agregador) => LINHA_RUST_REPROVA.test(agregador);

test('mutação: navegador-rust sem a checagem de resultado no agregador reprova', () => {
  const agregador = trechoDoJob(CI, 'navegador');
  assert.equal(reprovaQuandoRustFalha(agregador), true, 'o agregador navegador tem que sair com exit 1 quando o rust falha');
  const sem = agregador.replace('if [ "$RUST_NAVEGADOR" != "success" ]', 'if [ "$RUST_ESCOPO" = "x" ]');
  assert.notEqual(sem, agregador, 'a troca tem que ocorrer');
  assert.equal(reprovaQuandoRustFalha(sem), false);
});

test('mutação: checagem do rust com exit 0 no agregador navegador reprova (não sai com falha)', () => {
  const agregador = trechoDoJob(CI, 'navegador');
  const saidaZero = agregador.replace(/(\$RUST_NAVEGADOR" != "success" \]; then [^\n]*)exit 1; fi/, '$1exit 0; fi');
  assert.notEqual(saidaZero, agregador, 'a troca tem que ocorrer');
  assert.equal(reprovaQuandoRustFalha(saidaZero), false, 'exit 0 na checagem do rust deveria ser pego');
});
