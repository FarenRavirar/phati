// Teste do cache de CI: o pip do setup-python (cache: pip, com o requirements*.txt) e o cache de camadas do buildx
// (scripts/ci-cache-imagens.sh). Os dois pontos de verdade são o ci.yml e o script; o docker é falso (registra argumentos).
// Roda com: npm run testes:node -- --filter=@phati/scripts
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const RAIZ = path.join(__dirname, '..');
const CI = fs.readFileSync(path.join(RAIZ, '.github/workflows/ci.yml'), 'utf8');
const SCRIPT = fs.readFileSync(path.join(RAIZ, 'scripts/ci-cache-imagens.sh'), 'utf8');

// Lista o que falta no ci.yml: todo setup-python precisa de `cache: pip` e do caminho dos requirements; o passo de
// buildx precisa estar pinado por SHA de 40 hex e o script de cache precisa rodar antes dos testes.
function problemasCI(texto) {
  const problemas = [];
  const blocos = texto.split('uses: actions/setup-python@').slice(1);
  if (blocos.length === 0) problemas.push('nenhum setup-python no ci.yml');
  for (const bloco of blocos) {
    const trecho = bloco.split('\n').slice(0, 8).join('\n');
    if (!/^\s*cache: pip$/m.test(trecho)) problemas.push('setup-python sem cache: pip');
    if (!/^\s*cache-dependency-path: servidor\/requirements\*\.txt$/m.test(trecho)) {
      problemas.push('setup-python sem cache-dependency-path servidor/requirements*.txt');
    }
  }
  if (!/uses: docker\/setup-buildx-action@[0-9a-f]{40} # v\d/.test(texto)) {
    problemas.push('docker/setup-buildx-action sem pin por SHA de 40 hex');
  }
  const posCache = texto.indexOf('run: bash scripts/ci-cache-imagens.sh');
  const posTestes = texto.indexOf('name: Testes via Turborepo');
  if (posCache < 0) problemas.push('ci.yml não roda scripts/ci-cache-imagens.sh');
  else if (posTestes < 0 || posCache > posTestes) problemas.push('cache de imagens depois dos testes');
  return problemas;
}

// Lista o que falta no script: buildx com --load, cache de leitura e de gravação do tipo gha, e as duas tags.
function problemasScript(texto) {
  const problemas = [];
  if (!/docker buildx build/.test(texto)) problemas.push('sem docker buildx build');
  if (!/--load/.test(texto)) problemas.push('sem --load (a imagem não chega ao daemon)');
  if (!/--cache-from "type=gha,scope=\$escopo"/.test(texto)) problemas.push('sem cache-from type=gha');
  if (!/--cache-to "type=gha,scope=\$escopo,mode=max"/.test(texto)) problemas.push('sem cache-to type=gha');
  if (!/phati-teste-turbo-banco:/.test(texto)) problemas.push('sem tag do banco');
  if (!/phati-teste-turbo-pytest-runner:/.test(texto)) problemas.push('sem tag do runner');
  return problemas;
}

// Roda o script com um `docker` falso no PATH; devolve a saída e a lista de chamadas gravadas pelo falso.
function rodarScript(rc = 0) {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-ci-cache-'));
  const log = path.join(pasta, 'chamadas.txt');
  fs.writeFileSync(path.join(pasta, 'docker'), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${log}"\nexit ${rc}\n`);
  fs.chmodSync(path.join(pasta, 'docker'), 0o755);
  const r = spawnSync('bash', [path.join(RAIZ, 'scripts/ci-cache-imagens.sh')], {
    env: { ...process.env, PATH: `${pasta}:${process.env.PATH}` },
    encoding: 'utf8',
  });
  const chamadas = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
  fs.rmSync(pasta, { recursive: true, force: true });
  return { rc: r.status, chamadas, saida: r.stderr };
}

test('ci.yml real: setup-python com cache pip e buildx pinado, antes dos testes', () => {
  assert.deepEqual(problemasCI(CI), []);
});

test('mutação: tirar `cache: pip` de um setup-python é apontado', () => {
  const mutado = CI.replace('          cache: pip\n', '');
  assert.notEqual(mutado, CI, 'mutação não aplicou');
  assert.ok(problemasCI(mutado).includes('setup-python sem cache: pip'));
});

test('mutação: tirar o passo do cache de imagens é apontado', () => {
  const mutado = CI.replace('        run: bash scripts/ci-cache-imagens.sh\n', '        run: echo\n');
  assert.ok(problemasCI(mutado).includes('ci.yml não roda scripts/ci-cache-imagens.sh'));
});

test('script real: buildx com --load, cache gha e as duas tags', () => {
  assert.deepEqual(problemasScript(SCRIPT), []);
});

test('mutação: sem cache-to gha o script é apontado', () => {
  const mutado = SCRIPT.replace(/\s+--cache-to "type=gha,scope=\$escopo,mode=max" \\/, '');
  assert.ok(problemasScript(mutado).includes('sem cache-to type=gha'));
});

test('comportamento: as tags são as que o lib.sh calcula e o buildx leva --load e cache', () => {
  const r = rodarScript(0);
  assert.equal(r.rc, 0, r.saida);
  assert.equal(r.chamadas.length, 2);
  const hashBanco = spawnSync('bash', ['-c', `source "${RAIZ}/scripts/turbo/lib.sh"; hash_do_contexto "${RAIZ}/servidor/banco"`], { encoding: 'utf8' }).stdout.trim();
  const hashRunner = spawnSync('bash', ['-c', `source "${RAIZ}/scripts/turbo/lib.sh"; hash_do_contexto "${RAIZ}/servidor"`], { encoding: 'utf8' }).stdout.trim();
  assert.match(hashBanco, /^[0-9a-f]{16}$/);
  assert.match(hashRunner, /^[0-9a-f]{16}$/);
  assert.ok(r.chamadas[0].includes(`--tag phati-teste-turbo-banco:${hashBanco}`), r.chamadas[0]);
  assert.ok(r.chamadas[1].includes(`--tag phati-teste-turbo-pytest-runner:${hashRunner}`), r.chamadas[1]);
  for (const chamada of r.chamadas) {
    assert.ok(chamada.includes('buildx build --load'), chamada);
    assert.ok(chamada.includes('--cache-from type=gha,scope='), chamada);
    assert.ok(chamada.includes('--cache-to type=gha,scope='), chamada);
  }
});

test('infeliz: falha do build derruba o script (rc diferente de 0), sem seguir para o segundo', () => {
  const r = rodarScript(1);
  assert.notEqual(r.rc, 0);
  assert.equal(r.chamadas.length, 1, 'não deveria seguir para o runner depois da falha do banco');
});
