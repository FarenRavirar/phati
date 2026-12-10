// Testes da barreira de complexidade cognitiva (scripts/turbo/complexidade.js). Roda com: npm run testes:node -- --filter=@phati/scripts
// Os testes de integração usam o complexipy de verdade (PHATI_COMPLEXIPY, ou .venv da raiz, ou o PATH; o CI instala por servidor/requirements-complexidade.txt). Sem a ferramenta,
// falham: nada de pular.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const {
  TETO,
  ARQUIVO_PAUSA,
  pausaDe,
  arquivosPython,
  argumentos,
  resolverBinario,
  resolverGit,
  alteradosContraBase,
  executar,
} = require('./complexidade.js');

const RAIZ = path.join(__dirname, '..', '..');
const BINARIO = resolverBinario(process.env, RAIZ);

// Pastas temporárias dos testes: apagadas ao fim do arquivo, mesmo se uma asserção falhar.
const temporarias = [];
after(() => temporarias.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));
function pastaTemporaria(prefixo) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefixo));
  temporarias.push(dir);
  return dir;
}

// Função com `ifs` condicionais em sequência: complexidade cognitiva igual ao número de `if` (nível 0, +1 cada).
function funcaoComIfs(nome, ifs) {
  const corpo = '    if a:\n        pass\n'.repeat(ifs);
  return `def ${nome}(a):\n${corpo}\n`;
}

function repoComBase(arquivos) {
  const dir = pastaTemporaria('complexidade-');
  execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'chore/teste']);
  for (const [nome, texto] of Object.entries(arquivos)) {
    fs.mkdirSync(path.dirname(path.join(dir, nome)), { recursive: true });
    fs.writeFileSync(path.join(dir, nome), texto);
  }
  execFileSync('git', ['-C', dir, 'add', '-A']);
  execFileSync('git', ['-C', dir, '-c', 'user.email=t@t.invalid', '-c', 'user.name=teste', 'commit', '-qm', 'base']);
  return dir;
}

test('teto é 15, o mesmo limite do S3776 do SonarQube Cloud', () => {
  assert.equal(TETO, 15);
});

test('a barreira está ligada: npm run complexidade, instalada no CI da parte 2 a partir de requirements-complexidade.txt, fora da imagem do app', () => {
  const lerRaiz = (...partes) => fs.readFileSync(path.join(RAIZ, ...partes), 'utf8');
  assert.equal(JSON.parse(lerRaiz('package.json')).scripts.complexidade, 'node scripts/turbo/complexidade.js');
  const ci = lerRaiz('.github', 'workflows', 'ci.yml');
  assert.match(ci, /run: \|\n\s+pip install --require-hashes --only-binary=:all: -r requirements-complexidade\.txt\n\s+echo "PHATI_COMPLEXIPY=\$\(command -v complexipy\)" >> "\$GITHUB_ENV"\n\s+working-directory: servidor/);
  assert.match(ci, /if: \$\{\{ matrix\.parte == 2 && \(needs\.escopo\.outputs\.python != 'false' \|\| needs\.escopo\.outputs\.node != 'false'\) \}\}\n\s+run: \|\n\s+pip install/);
  assert.match(ci, /\(matrix\.parte == 2 && needs\.escopo\.outputs\.node != 'false'\) \}\}/);
  // A instalação e o PHATI_COMPLEXIPY vêm antes dos testes Node da parte 2, que rodam o teste de integração.
  const posInstalar = ci.indexOf('requirements-complexidade.txt');
  const posTurbo = ci.indexOf('name: Testes via Turborepo');
  assert.ok(posInstalar > 0 && posTurbo > posInstalar, 'a instalação precisa vir antes dos testes via Turborepo');
  assert.match(ci, /echo "PHATI_COMPLEXIPY=\$\(command -v complexipy\)" >> "\$GITHUB_ENV"/);
  assert.match(ci, /matrix\.parte == 2 && needs\.escopo\.outputs\.python != 'false' \}\}\n\s+run: npm run complexidade/);
  assert.match(lerRaiz('servidor', 'requirements-complexidade.txt'), /^complexipy==9\.0\.0 --hash=sha256:ba4a2153db80daec004e3ac9a0fc151187a8e7d101de6deeca2d9faef550900f$/m);
  assert.equal(JSON.parse(lerRaiz('turbo.json')).tasks['testes:node'].env.includes('PHATI_COMPLEXIPY'), true);
  // A ferramenta não entra na imagem do app: nem o lock nem o pyproject a trazem (um build com ela quebra o arm64, medido).
  assert.doesNotMatch(lerRaiz('servidor', 'requirements.lock.txt'), /complexipy/);
  assert.doesNotMatch(lerRaiz('servidor', 'pyproject.toml'), /complexipy/);
});

test('pausaDe: com a chave, devolve a mensagem da pausa com o caminho para retomar', () => {
  const raiz = pastaTemporaria('complexidade-pausa-');
  fs.mkdirSync(path.join(raiz, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(raiz, ARQUIVO_PAUSA), '');
  assert.equal(pausaDe(raiz), 'complexidade PAUSADA pelo mantenedor (remova .claude/complexidade-pausada para retomar)');
});

test('pausaDe: sem a chave devolve null (gate ativo, comportamento antigo)', () => {
  assert.equal(pausaDe(pastaTemporaria('complexidade-pausa-')), null);
});

test('pausaDe: pasta .claude sem a chave, ou chave em outro nome, não pausa', () => {
  const raiz = pastaTemporaria('complexidade-pausa-');
  fs.mkdirSync(path.join(raiz, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(raiz, '.claude', 'complexidade-pausada.bak'), '');
  assert.equal(pausaDe(raiz), null);
});

test('a chave de pausa é ignorada pelo git, então não entra no repositório nem no CI', () => {
  const r = spawnSync(resolverGit(), ['-C', RAIZ, 'check-ignore', '-q', ARQUIVO_PAUSA]);
  assert.equal(r.status, 0, 'git check-ignore deve achar a chave ignorada (rc 0)');
});

test('arquivosPython mantém só o Python de servidor/', () => {
  const entrada = [
    'servidor/catalogo/esquema.py',
    'servidor/catalogo/testes/test_esquema.py',
    'servidor/catalogo/migrations/0009_x.py',
    'scripts/turbo/complexidade.js',
    'servidor/catalogo/leiame.md',
    'servidor/projeto/static/projeto/app.js',
  ];
  assert.deepEqual(arquivosPython(entrada), [
    'servidor/catalogo/esquema.py',
    'servidor/catalogo/testes/test_esquema.py',
    'servidor/catalogo/migrations/0009_x.py',
  ]);
});

test('arquivosPython sem Python alterado devolve lista vazia', () => {
  assert.deepEqual(arquivosPython(['scripts/x.js', 'AGENTS.md']), []);
});

test('argumentos passam --diff, o teto 15 e os arquivos', () => {
  assert.deepEqual(argumentos('origin/dev', ['servidor/a.py']), [
    '--diff',
    'origin/dev',
    '--max-complexity-allowed',
    '15',
    '--plain',
    'servidor/a.py',
  ]);
});

test('resolverBinario: PHATI_COMPLEXIPY vence o venv', () => {
  const raiz = pastaTemporaria('complexidade-venv-');
  fs.mkdirSync(path.join(raiz, '.venv', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(raiz, '.venv', 'bin', 'complexipy'), '');
  assert.equal(resolverBinario({ PHATI_COMPLEXIPY: '/x/complexipy' }, raiz), '/x/complexipy');
});

test('resolverBinario: usa o venv da raiz quando existe', () => {
  const raiz = pastaTemporaria('complexidade-venv-');
  fs.mkdirSync(path.join(raiz, '.venv', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(raiz, '.venv', 'bin', 'complexipy'), '');
  assert.equal(resolverBinario({}, raiz), path.join(raiz, '.venv', 'bin', 'complexipy'));
});

test('resolverBinario: sem PHATI_COMPLEXIPY e sem venv não acha nada pelo PATH (null, nunca nome solto)', () => {
  assert.equal(resolverBinario({}, os.tmpdir()), null);
});

test('resolverBinario: PHATI_COMPLEXIPY relativo é recusado (null), para não resolver pelo diretório atual', () => {
  assert.equal(resolverBinario({ PHATI_COMPLEXIPY: 'complexipy' }, os.tmpdir()), null);
});

test('resolverGit: o git vem de caminho fixo e absoluto que existe, nunca do PATH (S4036)', () => {
  const git = resolverGit();
  assert.ok(git && path.isAbsolute(git) && fs.existsSync(git), `git: ${git}`);
  assert.equal(resolverGit(['/caminho/que/nao/existe/git']), null);
});

test('executar sem binário resolvido sai com 2 (falha dura, não passa)', () => {
  const rc = executar({ raiz: RAIZ, base: 'origin/dev', binario: null, arquivos: ['x.py'] });
  assert.equal(rc, 2);
});

test('executar sem Python alterado passa sem chamar a ferramenta', () => {
  assert.equal(executar({ raiz: RAIZ, base: 'origin/dev', binario: '/inexistente', arquivos: [] }), 0);
});

test('executar com ferramenta ausente sai com 2 (falha dura, não passa)', () => {
  const rc = executar({ raiz: RAIZ, base: 'origin/dev', binario: '/caminho/que/nao/existe/complexipy', arquivos: ['x.py'] });
  assert.equal(rc, 2);
});

test('alteradosContraBase com base inexistente lança erro (o wrapper sai com 2)', () => {
  const dir = repoComBase({ 'a.py': 'x = 1\n' });
  assert.throws(() => alteradosContraBase(dir, 'origin/nao-existe'));
});

test('alteradosContraBase traz o modificado e o novo, e não o apagado', () => {
  const dir = repoComBase({ 'antigo.py': 'x = 1\n', 'apagar.py': 'y = 1\n' });
  fs.writeFileSync(path.join(dir, 'antigo.py'), 'x = 2\n');
  fs.writeFileSync(path.join(dir, 'novo.py'), 'z = 1\n');
  fs.rmSync(path.join(dir, 'apagar.py'));
  assert.deepEqual(alteradosContraBase(dir, 'HEAD').sort(), ['antigo.py', 'novo.py']);
});

test('integração: função nova de 16 reprova; de 15 passa (teto e limite)', () => {
  const dir = repoComBase({ 'base.py': 'x = 1\n' });
  fs.writeFileSync(path.join(dir, 'teto.py'), funcaoComIfs('estoura', 16));
  assert.equal(executar({ raiz: dir, base: 'HEAD', binario: BINARIO, arquivos: ['teto.py'] }), 1);

  fs.writeFileSync(path.join(dir, 'limite.py'), funcaoComIfs('no_limite', 15));
  assert.equal(executar({ raiz: dir, base: 'HEAD', binario: BINARIO, arquivos: ['limite.py'] }), 0);
});

test('integração: função antiga acima do teto, sem mudança, não reprova mesmo no arquivo alterado', () => {
  const dir = repoComBase({ 'm.py': funcaoComIfs('velha', 16) });
  fs.appendFileSync(path.join(dir, 'm.py'), `\n\n${funcaoComIfs('pequena', 15)}`);
  assert.equal(executar({ raiz: dir, base: 'HEAD', binario: BINARIO, arquivos: ['m.py'] }), 0);
});

// --- CLI (bloco require.main): uma cópia do script num diretório temporário, nunca o repositório real ---
// A pausa sai antes de qualquer consulta ao Git; sem a chave, a mesma base inexistente cai no caminho do Git (sai 2).
function cliEmRepo(raiz) {
  fs.mkdirSync(path.join(raiz, 'scripts', 'turbo'), { recursive: true });
  const copia = path.join(raiz, 'scripts', 'turbo', 'complexidade.js');
  fs.copyFileSync(path.join(__dirname, 'complexidade.js'), copia);
  return copia;
}

test('CLI com a chave de pausa: imprime a mensagem e sai 0, mesmo com base inexistente (antes do Git)', () => {
  const raiz = pastaTemporaria('complexidade-cli-pausa-');
  const copia = cliEmRepo(raiz);
  fs.mkdirSync(path.join(raiz, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(raiz, ARQUIVO_PAUSA), '');
  const r = spawnSync(process.execPath, [copia], { encoding: 'utf8', env: { ...process.env, PHATI_BASE: 'origin/nao-existe' } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /complexidade PAUSADA pelo mantenedor/);
});

test('CLI sem a chave: a mesma base inexistente sai 2 e não diz que está pausada', () => {
  const raiz = pastaTemporaria('complexidade-cli-sem-pausa-');
  const copia = cliEmRepo(raiz);
  execFileSync('git', ['-C', raiz, 'init', '-q']);
  const r = spawnSync(process.execPath, [copia], { encoding: 'utf8', env: { ...process.env, PHATI_BASE: 'origin/nao-existe' } });
  assert.equal(r.status, 2, r.stdout);
  assert.match(r.stderr, /git não leu as alterações contra origin\/nao-existe/);
  assert.doesNotMatch(r.stdout, /PAUSADA/);
});
