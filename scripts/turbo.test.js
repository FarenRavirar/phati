// Testes da configuração do Turborepo: workspaces reais, grafo/inputs por tarefa, cache sem remoto,
// telemetria desligada e mutação provando a invalidação (dry-run, sem rodar teste).
// Roda com: npm run testes:node -- --filter=@phati/scripts
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const RAIZ = path.join(__dirname, '..');
const TURBO = path.join(RAIZ, 'node_modules', '.bin', 'turbo');
const lerJson = (nome) => JSON.parse(fs.readFileSync(path.join(RAIZ, nome), 'utf8'));

const turbo = lerJson('turbo.json');
const pacote = lerJson('package.json');
const trava = lerJson('package-lock.json');

const WORKSPACES = ['servidor', 'servidor/projeto/static/projeto', 'navegador', 'scripts', '.githooks', '.claude/hooks'];
const manifestos = Object.fromEntries(WORKSPACES.map((pasta) => [pasta, lerJson(path.join(pasta, 'package.json'))]));

test('o schema é o do Turborepo 2 e as tarefas ficam em `tasks`', () => {
  assert.equal(turbo.$schema, 'https://turborepo.dev/schema.json');
  assert.ok(turbo.tasks && typeof turbo.tasks === 'object');
  assert.equal(turbo.pipeline, undefined, 'o Turborepo 2 usa `tasks`, não `pipeline`');
});

test('o repositório é um monorepo com os pacotes reais declarados', () => {
  assert.deepEqual(pacote.workspaces, WORKSPACES);
  for (const pasta of WORKSPACES) {
    assert.ok(fs.existsSync(path.join(RAIZ, pasta, 'package.json')), `${pasta} sem package.json`);
  }
  assert.equal(manifestos['navegador'].dependencies['@phati/estaticos'], '*', 'navegador sem dependência do pacote de estáticos');
});

test('cache remoto e telemetria estão desligados', () => {
  assert.deepEqual(turbo.remoteCache, { enabled: false });
  assert.match(pacote.scripts.testes, /TURBO_TELEMETRY_DISABLED=1/);
  assert.match(pacote.scripts.testes, /DO_NOT_TRACK=1/);
  const lib = fs.readFileSync(path.join(RAIZ, 'scripts', 'turbo', 'lib.sh'), 'utf8');
  assert.match(lib, /TURBO_TELEMETRY_DISABLED=1/);
});

test('toda tarefa executável tem script num pacote; só o transito é nó de grafo', () => {
  const scripts = new Set(WORKSPACES.flatMap((pasta) => Object.keys(manifestos[pasta].scripts ?? {})));
  for (const tarefa of Object.keys(turbo.tasks)) {
    if (tarefa === 'transito') {
      assert.equal(scripts.has(tarefa), false, 'transito não pode ter script (é nó de grafo)');
      continue;
    }
    assert.ok(scripts.has(tarefa), `tarefa ${tarefa} sem script em nenhum pacote`);
  }
  for (const tarefa of ['testes:python', 'testes:node', 'testes:flock', 'testes:navegador', 'tipos']) {
    assert.ok(scripts.has(tarefa), `tarefa ${tarefa} ausente`);
  }
});

test('o comando único da raiz roda todas as tarefas', () => {
  for (const tarefa of ['testes:python', 'testes:node', 'testes:flock', 'testes:navegador', 'tipos']) {
    assert.match(pacote.scripts.testes, new RegExp(`\\b${tarefa}\\b`), `npm run testes sem ${tarefa}`);
  }
});

test('pytest tem cache, cobre o servidor e ignora teste node (par arquivo–teste não roda pytest)', () => {
  const tarefa = turbo.tasks['testes:python'];
  assert.equal(tarefa.cache, true, 'pytest precisa ser cacheável');
  const inputs = [].concat(tarefa.inputs);
  assert.ok(inputs.includes('$TURBO_ROOT$/servidor/**'), 'pytest sem o servidor nos inputs');
  assert.ok(inputs.includes('$TURBO_ROOT$/scripts/turbo/**'), 'pytest sem o script que o executa nos inputs');
  assert.ok(inputs.includes('$TURBO_ROOT$/.github/**'), 'pytest sem o ci.yml que test_ci_portas e test_imagem_banco leem');
  assert.ok(inputs.some((i) => i.startsWith('!') && i.endsWith('*.test.js')), 'pytest sem exclusão de *.test.js');
  assert.ok(inputs.some((i) => i === '!$TURBO_ROOT$/**/.turbo/**'), 'pytest sem exclusão do log local do turbo (cache nunca acerta)');
  assert.deepEqual(tarefa.outputs, ['coverage.xml', '.coverage'], 'cache do pytest sem a cobertura');
});

test('pyright tem cache e cobre o código Python', () => {
  const tarefa = turbo.tasks.tipos;
  assert.equal(tarefa.cache, true);
  assert.ok([].concat(tarefa.inputs).includes('$TURBO_ROOT$/servidor/**'));
});

test('Playwright tem cache, depende do prestador e cobre servidor e navegador', () => {
  const tarefa = turbo.tasks['testes:navegador'];
  assert.equal(tarefa.cache, true, 'navegador precisa ser cacheável');
  assert.deepEqual(tarefa.dependsOn, ['transito']);
  const inputs = [].concat(tarefa.inputs);
  for (const esperado of ['$TURBO_ROOT$/servidor/**', '$TURBO_ROOT$/navegador/**', '$TURBO_ROOT$/scripts/turbo/**', '$TURBO_ROOT$/playwright.config.js']) {
    assert.ok(inputs.includes(esperado), `navegador sem ${esperado} nos inputs`);
  }
});

test('tarefas de node e flock têm cache e o node cobre os arquivos que os testes leem', () => {
  for (const nome of ['testes:node', 'testes:flock']) {
    assert.equal(turbo.tasks[nome].cache, true, `${nome} sem cache`);
  }
  const inputs = [].concat(turbo.tasks['testes:node'].inputs);
  for (const esperado of ['$TURBO_DEFAULT$', '$TURBO_ROOT$/servidor/**', '$TURBO_ROOT$/.github/**', '$TURBO_ROOT$/.claude/**', '$TURBO_ROOT$/playwright.config.js', '$TURBO_ROOT$/playwright.config.test.js', '$TURBO_ROOT$/turbo.json', '$TURBO_ROOT$/package.json', '$TURBO_ROOT$/.gitignore']) {
    assert.ok(inputs.includes(esperado), `testes:node sem ${esperado}`);
  }
  assert.ok(inputs.some((i) => i === '!$TURBO_ROOT$/navegador/dados.json'), 'testes:node sem exclusão de dados.json');
  assert.ok(inputs.some((i) => i === '!$TURBO_ROOT$/**/.turbo/**'), 'testes:node sem exclusão do log local do turbo (cache nunca acerta)');
  assert.ok(inputs.includes('!$TURBO_ROOT$/servidor/segredos/**'), 'testes:node sem exclusão do diretório de segredos');
});

test('falha nunca é cacheada: nenhuma tarefa desliga o cache', () => {
  for (const [nome, tarefa] of Object.entries(turbo.tasks)) {
    if (nome === 'transito') continue;
    assert.notEqual(tarefa.cache, false, `${nome} desligou o cache`);
  }
});

test('a versão do turbo é fixa no package.json e no lockfile', () => {
  assert.equal(pacote.devDependencies.turbo, '2.11.13');
  assert.equal(trava.packages[''].devDependencies.turbo, '2.11.13');
  assert.equal(trava.packages['node_modules/turbo'].version, '2.11.13');
});

test('o .gitignore ignora o diretório local do turbo', () => {
  const linhas = fs.readFileSync(path.join(RAIZ, '.gitignore'), 'utf8').split(/\r?\n/);
  assert.ok(linhas.includes('.turbo/'), '.gitignore sem .turbo/');
});

// ---- Mutação com dry-run: prova que os inputs separam pytest de teste node e ligam servidor a navegador. ----

function criarFixture() {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'turbo-config-'));
  fs.writeFileSync(path.join(pasta, 'package.json'), JSON.stringify({
    name: 'fixture', private: true, packageManager: 'npm@11.19.1', workspaces: WORKSPACES,
  }));
  fs.writeFileSync(path.join(pasta, 'package-lock.json'), JSON.stringify({
    name: 'fixture', lockfileVersion: 3, requires: true, packages: { '': { name: 'fixture' } },
  }));
  fs.copyFileSync(path.join(RAIZ, 'turbo.json'), path.join(pasta, 'turbo.json'));
  fs.copyFileSync(path.join(RAIZ, 'playwright.config.js'), path.join(pasta, 'playwright.config.js'));
  const scripts = {
    servidor: { 'testes:python': 'true', tipos: 'true' },
    'servidor/projeto/static/projeto': { 'testes:node': 'true' },
    navegador: { 'testes:node': 'true', 'testes:navegador': 'true' },
    scripts: { 'testes:node': 'true', 'testes:flock': 'true' },
    '.githooks': { 'testes:node': 'true' },
    '.claude/hooks': { 'testes:node': 'true' },
  };
  const nomes = {
    servidor: '@phati/servidor',
    'servidor/projeto/static/projeto': '@phati/estaticos',
    navegador: '@phati/navegador',
    scripts: '@phati/scripts',
    '.githooks': '@phati/githooks',
    '.claude/hooks': '@phati/hooks-claude',
  };
  for (const workspace of WORKSPACES) {
    const dir = path.join(pasta, workspace);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      name: nomes[workspace], private: true, scripts: scripts[workspace],
      ...(workspace === 'navegador' ? { dependencies: { '@phati/estaticos': '*' } } : {}),
    }));
  }
  fs.mkdirSync(path.join(pasta, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(pasta, '.github', 'workflows', 'ci.yml'), 'name: ci\n');
  fs.writeFileSync(path.join(pasta, 'playwright.config.test.js'), '// teste de config\n');
  fs.writeFileSync(path.join(pasta, '.gitignore'), '.turbo/\nnode_modules/\n');
  fs.writeFileSync(path.join(pasta, 'servidor', 'a.py'), 'x = 1\n');
  fs.writeFileSync(path.join(pasta, 'servidor', 'projeto', 'static', 'projeto', 'a.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(pasta, 'servidor', 'projeto', 'static', 'projeto', 'a.test.js'), '// teste node\n');
  fs.writeFileSync(path.join(pasta, 'navegador', 'a.spec.js'), '// spec\n');
  fs.writeFileSync(path.join(pasta, 'scripts', 'a.test.js'), '// teste node\n');
  fs.writeFileSync(path.join(pasta, '.githooks', 'a.test.js'), '// teste node\n');
  fs.writeFileSync(path.join(pasta, '.claude', 'hooks', 'a.test.js'), '// teste node\n');

  const git = (...args) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: pasta, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  git('init', '-q');
  git('add', '-A');
  git('commit', '-q', '-m', 'fixture');
  return pasta;
}

function hashes(pasta) {
  const r = spawnSync(TURBO, ['run', 'testes:python', 'testes:node', 'testes:navegador', '--dry=json', '--no-color'], {
    cwd: pasta,
    encoding: 'utf8',
    env: { ...process.env, TURBO_TELEMETRY_DISABLED: '1', DO_NOT_TRACK: '1' },
  });
  assert.equal(r.status, 0, r.stderr);
  const json = JSON.parse(r.stdout);
  return Object.fromEntries(json.tasks.map((tarefa) => [tarefa.taskId, tarefa.hash]));
}

function anexar(pasta, relativo) {
  fs.appendFileSync(path.join(pasta, relativo), '\n// mutacao\n');
}

test('mutação: arquivo em servidor/ invalida pytest e Playwright', () => {
  const pasta = criarFixture();
  try {
    const antes = hashes(pasta);
    anexar(pasta, path.join('servidor', 'a.py'));
    const depois = hashes(pasta);
    assert.notEqual(depois['@phati/servidor#testes:python'], antes['@phati/servidor#testes:python'], 'pytest não invalidou com servidor/');
    assert.notEqual(depois['@phati/navegador#testes:navegador'], antes['@phati/navegador#testes:navegador'], 'Playwright não invalidou com servidor/');
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('mutação: teste node fora de servidor/ não invalida pytest', () => {
  const pasta = criarFixture();
  try {
    const antes = hashes(pasta);
    anexar(pasta, path.join('scripts', 'a.test.js'));
    const depois = hashes(pasta);
    assert.equal(depois['@phati/servidor#testes:python'], antes['@phati/servidor#testes:python'], 'teste node de scripts invalidou pytest');
    assert.equal(depois['@phati/navegador#testes:navegador'], antes['@phati/navegador#testes:navegador'], 'teste node de scripts invalidou Playwright');
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('mutação: teste node dentro de servidor/ não invalida pytest', () => {
  const pasta = criarFixture();
  try {
    const antes = hashes(pasta);
    anexar(pasta, path.join('servidor', 'projeto', 'static', 'projeto', 'a.test.js'));
    const depois = hashes(pasta);
    assert.equal(depois['@phati/servidor#testes:python'], antes['@phati/servidor#testes:python'], '*.test.js dentro de servidor/ invalidou pytest');
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('mutação: spec do navegador invalida Playwright e não invalida pytest', () => {
  const pasta = criarFixture();
  try {
    const antes = hashes(pasta);
    anexar(pasta, path.join('navegador', 'a.spec.js'));
    const depois = hashes(pasta);
    assert.notEqual(depois['@phati/navegador#testes:navegador'], antes['@phati/navegador#testes:navegador'], 'spec não invalidou Playwright');
    assert.equal(depois['@phati/servidor#testes:python'], antes['@phati/servidor#testes:python'], 'spec do navegador invalidou pytest');
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('mutação: ci.yml invalida pytest (test_ci_portas lê o arquivo) e não invalida Playwright', () => {
  const pasta = criarFixture();
  try {
    const antes = hashes(pasta);
    anexar(pasta, path.join('.github', 'workflows', 'ci.yml'));
    const depois = hashes(pasta);
    assert.notEqual(depois['@phati/servidor#testes:python'], antes['@phati/servidor#testes:python'], 'ci.yml não invalidou pytest');
    assert.equal(depois['@phati/navegador#testes:navegador'], antes['@phati/navegador#testes:navegador'], 'ci.yml invalidou Playwright');
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('mutação: playwright.config.test.js invalida testes:node do navegador e não invalida pytest', () => {
  const pasta = criarFixture();
  try {
    const antes = hashes(pasta);
    anexar(pasta, 'playwright.config.test.js');
    const depois = hashes(pasta);
    assert.notEqual(depois['@phati/navegador#testes:node'], antes['@phati/navegador#testes:node'], 'playwright.config.test.js não invalidou testes:node');
    assert.equal(depois['@phati/servidor#testes:python'], antes['@phati/servidor#testes:python'], 'playwright.config.test.js invalidou pytest');
    assert.equal(depois['@phati/navegador#testes:navegador'], antes['@phati/navegador#testes:navegador'], 'playwright.config.test.js invalidou Playwright');
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});
