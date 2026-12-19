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

// Hash do contexto pelo lib.sh. Script temporário 0700 (sem `bash -c`): os caminhos entram como argumentos posicionais,
// nunca no texto do comando; a pasta temporária sai no finally.
function hashDoContexto(contexto) {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'phati-ci-cache-hash-'));
  try {
    const script = path.join(pasta, 'hash.sh');
    fs.writeFileSync(script, '#!/usr/bin/env bash\nsource "$1"\nhash_do_contexto "$2"\n', { mode: 0o700 });
    const r = spawnSync('bash', [script, path.join(RAIZ, 'scripts/turbo/lib.sh'), contexto], { encoding: 'utf8' });
    return r.stdout.trim();
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
}

// Lista o que falta no ci.yml: todo setup-python precisa de `cache: pip` e do caminho dos requirements; o passo de
// buildx precisa estar pinado por SHA de 40 hex; o runtime do cache (crazy-max/ghaction-github-runtime, pinado por SHA)
// expõe ACTIONS_RUNTIME_TOKEN ao `docker buildx` e precisa vir antes do script de cache, que precisa rodar antes dos testes.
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
  const posRuntime = texto.search(/uses: crazy-max\/ghaction-github-runtime@[0-9a-f]{40} # v\d/);
  if (posRuntime < 0) problemas.push('sem crazy-max/ghaction-github-runtime pinado por SHA de 40 hex');
  if (posCache < 0) problemas.push('ci.yml não roda scripts/ci-cache-imagens.sh');
  else if (posTestes < 0 || posCache > posTestes) problemas.push('cache de imagens depois dos testes');
  else if (posRuntime >= 0 && posRuntime > posCache) problemas.push('runtime do cache depois do script de cache');
  return problemas;
}

// Lista o que falta no script: buildx com --load, cache de leitura e de gravação do tipo gha, e as duas tags.
function problemasScript(texto) {
  const problemas = [];
  if (!/docker buildx build/.test(texto)) problemas.push('sem docker buildx build');
  if (!/--load/.test(texto)) problemas.push('sem --load (a imagem não chega ao daemon)');
  if (!/--cache-from "type=gha,scope=\$escopo"/.test(texto)) problemas.push('sem cache-from type=gha');
  if (!/--cache-to "type=gha,scope=\$escopo,mode=max/.test(texto)) problemas.push('sem cache-to type=gha');
  // Sem ignore-error=true, uma falha de exportação do cache (gha) derrubaria os testes (doc do buildx: padrão false).
  else if (!/--cache-to "type=gha,scope=\$escopo,mode=max,ignore-error=true"/.test(texto)) problemas.push('cache-to sem ignore-error=true');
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

test('mutação: sem o passo de runtime do cache (ACTIONS_RUNTIME_TOKEN) é apontado', () => {
  const mutado = CI.replace(/      - uses: crazy-max\/ghaction-github-runtime@[^\n]*\n[^\n]*\n/, '');
  assert.notEqual(mutado, CI, 'mutação não aplicou');
  assert.ok(problemasCI(mutado).includes('sem crazy-max/ghaction-github-runtime pinado por SHA de 40 hex'));
});

test('mutação: runtime do cache sem pin por SHA (tag solta) é apontado', () => {
  const mutado = CI.replace(/crazy-max\/ghaction-github-runtime@[0-9a-f]{40}/, 'crazy-max/ghaction-github-runtime@v4');
  assert.notEqual(mutado, CI, 'mutação não aplicou');
  assert.ok(problemasCI(mutado).includes('sem crazy-max/ghaction-github-runtime pinado por SHA de 40 hex'));
});

test('mutação: runtime do cache depois do script de cache é apontado', () => {
  const passo = /      - uses: crazy-max\/ghaction-github-runtime@[^\n]*\n[^\n]*\n/;
  const bloco = CI.match(passo)[0];
  const mutado = CI.replace(passo, '').replace('        run: bash scripts/ci-cache-imagens.sh\n', `        run: bash scripts/ci-cache-imagens.sh\n${bloco}`);
  assert.notEqual(mutado, CI, 'mutação não aplicou');
  assert.ok(problemasCI(mutado).includes('runtime do cache depois do script de cache'));
});

test('script real: buildx com --load, cache gha e as duas tags', () => {
  assert.deepEqual(problemasScript(SCRIPT), []);
});

test('mutação: sem cache-to gha o script é apontado', () => {
  const mutado = SCRIPT.replace(/\s+--cache-to "type=gha,scope=\$escopo,mode=max,ignore-error=true" \\/, '');
  assert.notEqual(mutado, SCRIPT, 'mutação não aplicou');
  assert.ok(problemasScript(mutado).includes('sem cache-to type=gha'));
});

test('mutação: cache-to sem ignore-error=true é apontado (a falha de exportação derrubaria os testes)', () => {
  const mutado = SCRIPT.replace(',mode=max,ignore-error=true"', ',mode=max"');
  assert.notEqual(mutado, SCRIPT, 'mutação não aplicou');
  assert.deepEqual(problemasScript(mutado), ['cache-to sem ignore-error=true']);
});

test('comportamento: as tags são as que o lib.sh calcula e o buildx leva --load e cache', () => {
  const r = rodarScript(0);
  assert.equal(r.rc, 0, r.saida);
  assert.equal(r.chamadas.length, 2);
  const hashBanco = hashDoContexto(path.join(RAIZ, 'servidor/banco'));
  const hashRunner = hashDoContexto(path.join(RAIZ, 'servidor'));
  assert.match(hashBanco, /^[0-9a-f]{16}$/);
  assert.match(hashRunner, /^[0-9a-f]{16}$/);
  assert.ok(r.chamadas[0].includes(`--tag phati-teste-turbo-banco:${hashBanco}`), r.chamadas[0]);
  assert.ok(r.chamadas[1].includes(`--tag phati-teste-turbo-pytest-runner:${hashRunner}`), r.chamadas[1]);
  for (const chamada of r.chamadas) {
    assert.ok(chamada.includes('buildx build --load'), chamada);
    assert.ok(chamada.includes('--cache-from type=gha,scope='), chamada);
    assert.ok(chamada.includes('--cache-to type=gha,scope='), chamada);
    assert.ok(chamada.includes('--cache-to type=gha,scope=') && chamada.includes(',ignore-error=true'), chamada);
  }
});

test('infeliz: falha do build derruba o script (rc diferente de 0), sem seguir para o segundo', () => {
  const r = rodarScript(1);
  assert.notEqual(r.rc, 0);
  assert.equal(r.chamadas.length, 1, 'não deveria seguir para o runner depois da falha do banco');
});
