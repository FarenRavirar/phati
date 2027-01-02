// Testes da configuração do Turborepo: workspaces reais, grafo/inputs por tarefa, cache sem remoto,
// telemetria desligada e mutação provando a invalidação (dry-run, sem rodar teste).
// Roda com: npm run testes:node -- --filter=@phati/scripts
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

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
  assert.ok(inputs.includes('$TURBO_ROOT$/scripts/consultas/**'), 'pytest sem o SQL de scripts/consultas que test_consulta_revisoes_divergentes executa');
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
  for (const esperado of ['$TURBO_DEFAULT$', '$TURBO_ROOT$/servidor/**', '$TURBO_ROOT$/.github/**', '$TURBO_ROOT$/.claude/**', '$TURBO_ROOT$/harness/**', '$TURBO_ROOT$/.opencode/**', '$TURBO_ROOT$/playwright.config.js', '$TURBO_ROOT$/playwright.config.test.js', '$TURBO_ROOT$/turbo.json', '$TURBO_ROOT$/package.json', '$TURBO_ROOT$/.gitignore']) {
    assert.ok(inputs.includes(esperado), `testes:node sem ${esperado}`);
  }
  assert.ok(inputs.some((i) => i === '!$TURBO_ROOT$/navegador/dados.json'), 'testes:node sem exclusão de dados.json');
  assert.ok(inputs.some((i) => i === '!$TURBO_ROOT$/**/.turbo/**'), 'testes:node sem exclusão do log local do turbo (cache nunca acerta)');
  assert.ok(inputs.includes('!$TURBO_ROOT$/servidor/segredos/**'), 'testes:node sem exclusão do diretório de segredos');
  assert.ok(inputs.includes('$TURBO_ROOT$/infra/vm/**'), 'testes:node sem infra/vm nos inputs (a limpeza e o alerta são testados lá)');
  assert.ok(inputs.includes('$TURBO_ROOT$/ferramentas-rust.toml'), 'testes:node sem ferramentas-rust.toml (ci-rust.test.js lê o arquivo)');
  assert.ok(inputs.includes('$TURBO_ROOT$/.agents/**'), 'testes:node sem .agents (testes de skills leem os arquivos)');
  assert.ok(inputs.includes('$TURBO_ROOT$/skills-lock.json'), 'testes:node sem skills-lock.json (testes de skills leem o lock)');
  // ci-rust.test.js confere a pinagem de Cargo.toml (raiz e crates/*) e o checksum do Cargo.lock: mudar esses arquivos tem de
  // invalidar o cache do node, senão a pinagem deixa de rodar sem aviso.
  for (const esperado of ['$TURBO_ROOT$/Cargo.toml', '$TURBO_ROOT$/Cargo.lock', '$TURBO_ROOT$/crates/**']) {
    assert.ok(inputs.includes(esperado), `testes:node sem ${esperado} (pinagem de dependências do ci-rust.test.js)`);
  }
});

// Regressão: o acerto de cache de testes:navegador repetia o log sem gerar navegador/dados.json, e o passo de listas quebrava (ENOENT).
test('testes:navegador declara dados.json como saída, para o cache restaurar o arquivo que as listas leem', () => {
  assert.equal(turbo.tasks['testes:navegador'].cache, true, 'testes:navegador sem cache');
  const saidas = [].concat(turbo.tasks['testes:navegador'].outputs ?? []);
  assert.ok(saidas.includes('$TURBO_ROOT$/navegador/dados.json'), 'testes:navegador sem saída dados.json');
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
  fs.mkdirSync(path.join(pasta, 'harness'), { recursive: true });
  fs.writeFileSync(path.join(pasta, 'harness', 'a.js'), '// plugin\n');
  fs.mkdirSync(path.join(pasta, '.opencode'), { recursive: true });
  fs.writeFileSync(path.join(pasta, '.opencode', 'a.js'), '// plugin\n');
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

// Fixture descartável por teste: a limpeza roda mesmo quando a asserção falha.
function comFixture(uso) {
  const pasta = criarFixture();
  try {
    return uso(pasta);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
}

// Pasta temporária descartável: a limpeza roda mesmo quando o uso lança (asserção falha inclusive). Uso assíncrono
// devolve promessa e a limpeza só roda quando ela assenta; uso síncrono limpa na hora.
function comPasta(prefixo, uso) {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), prefixo));
  const limpar = () => fs.rmSync(pasta, { recursive: true, force: true });
  let resultado;
  try {
    resultado = uso(pasta);
  } catch (erro) {
    limpar();
    throw erro;
  }
  if (resultado && typeof resultado.finally === 'function') return resultado.finally(limpar);
  limpar();
  return resultado;
}

// Mutação de um arquivo: mede as chaves de hash antes e depois de anexar, e deixa a asserção ao chamador.
function comMutacao(relativo, verificar) {
  comFixture((pasta) => {
    const antes = hashes(pasta);
    anexar(pasta, relativo);
    verificar(antes, hashes(pasta));
  });
}

const PYTEST = '@phati/servidor#testes:python';
const PLAYWRIGHT = '@phati/navegador#testes:navegador';

test('mutação: arquivo em servidor/ invalida pytest e Playwright', () =>
  comMutacao(path.join('servidor', 'a.py'), (antes, depois) => {
    assert.notEqual(depois[PYTEST], antes[PYTEST], 'pytest não invalidou com servidor/');
    assert.notEqual(depois[PLAYWRIGHT], antes[PLAYWRIGHT], 'Playwright não invalidou com servidor/');
  }));

test('mutação: teste node fora de servidor/ não invalida pytest', () =>
  comMutacao(path.join('scripts', 'a.test.js'), (antes, depois) => {
    assert.equal(depois[PYTEST], antes[PYTEST], 'teste node de scripts invalidou pytest');
    assert.equal(depois[PLAYWRIGHT], antes[PLAYWRIGHT], 'teste node de scripts invalidou Playwright');
  }));

test('mutação: teste node dentro de servidor/ não invalida pytest', () =>
  comMutacao(path.join('servidor', 'projeto', 'static', 'projeto', 'a.test.js'), (antes, depois) => {
    assert.equal(depois[PYTEST], antes[PYTEST], '*.test.js dentro de servidor/ invalidou pytest');
  }));

test('mutação: spec do navegador invalida Playwright e não invalida pytest', () =>
  comMutacao(path.join('navegador', 'a.spec.js'), (antes, depois) => {
    assert.notEqual(depois[PLAYWRIGHT], antes[PLAYWRIGHT], 'spec não invalidou Playwright');
    assert.equal(depois[PYTEST], antes[PYTEST], 'spec do navegador invalidou pytest');
  }));

test('mutação: ci.yml invalida pytest (test_ci_portas lê o arquivo) e não invalida Playwright', () =>
  comMutacao(path.join('.github', 'workflows', 'ci.yml'), (antes, depois) => {
    assert.notEqual(depois[PYTEST], antes[PYTEST], 'ci.yml não invalidou pytest');
    assert.equal(depois[PLAYWRIGHT], antes[PLAYWRIGHT], 'ci.yml invalidou Playwright');
  }));

test('afetados: ci.yml mapeia node e pytest, incluindo test_ci_portas', () => {
  const base = {
    ...BASE_PAR,
    'scripts/turbo.test.js': '// mapa\n',
    'scripts/ci-cache.test.js': '// base\n',
    'scripts/ci-listas-particao.test.js': '// base\n',
    'scripts/escopo-ci.test.js': '// base\n',
    'scripts/turbo/ci-limites.test.js': '// base\n',
    'scripts/turbo/ci-navegador.test.js': '// base\n',
    'scripts/turbo/ci-rust.test.js': '// base\n',
    'servidor/projeto/testes/test_ci_portas.py': 'def test_ci():\n    pass\n',
  };
  const pasta = repoAfetados(base, { '.github/workflows/ci.yml': 'name: ci\n# mudou\n' });
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 0, r.stderr);
    const linhaNode = r.stdout.split('\n').find((linha) => linha.startsWith('node: '));
    for (const esperado of [
      'scripts/ci-cache.test.js', 'scripts/ci-listas-particao.test.js', 'scripts/escopo-ci.test.js',
      'scripts/turbo/ci-limites.test.js', 'scripts/turbo/ci-navegador.test.js', 'scripts/turbo/ci-rust.test.js',
    ]) assert.ok(linhaNode.includes(esperado), `${esperado}: ${linhaNode}`);
    assert.match(r.stdout, /^pytest: projeto\/testes\/test_ci_portas\.py$/m);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('mutação: playwright.config.test.js invalida testes:node do navegador e não invalida pytest', () =>
  comMutacao('playwright.config.test.js', (antes, depois) => {
    assert.notEqual(depois['@phati/navegador#testes:node'], antes['@phati/navegador#testes:node'], 'playwright.config.test.js não invalidou testes:node');
    assert.equal(depois[PYTEST], antes[PYTEST], 'playwright.config.test.js invalidou pytest');
    assert.equal(depois[PLAYWRIGHT], antes[PLAYWRIGHT], 'playwright.config.test.js invalidou Playwright');
  }));

test('mutação: harness/ invalida testes:node e não invalida pytest nem Playwright', () =>
  comMutacao(path.join('harness', 'a.js'), (antes, depois) => {
    assert.notEqual(depois['@phati/scripts#testes:node'], antes['@phati/scripts#testes:node'], 'harness/ não invalidou testes:node');
    assert.equal(depois[PYTEST], antes[PYTEST], 'harness/ invalidou pytest');
    assert.equal(depois[PLAYWRIGHT], antes[PLAYWRIGHT], 'harness/ invalidou Playwright');
  }));

test('mutação: .opencode/ invalida testes:node e não invalida pytest nem Playwright', () =>
  comMutacao(path.join('.opencode', 'a.js'), (antes, depois) => {
    assert.notEqual(depois['@phati/scripts#testes:node'], antes['@phati/scripts#testes:node'], '.opencode/ não invalidou testes:node');
    assert.equal(depois[PYTEST], antes[PYTEST], '.opencode/ invalidou pytest');
    assert.equal(depois[PLAYWRIGHT], antes[PLAYWRIGHT], '.opencode/ invalidou Playwright');
  }));

// ---- Regressão: falha depois do `docker run` ainda registra o nome, e a limpeza derruba o contêiner. ----

test('falha nos papéis do banco descartável ainda permite derrubar o contêiner', () => {
  comPasta('turbo-banco-', (pasta) => {
  const log = path.join(pasta, 'docker.log');
  const docker = path.join(pasta, 'docker');
    fs.writeFileSync(docker, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$1" in
  exec)
    case " $* " in
      *" pg_isready "*) exit 0 ;;
      *" psql "*) exit 1 ;;
    esac
    ;;
  port)
    printf '127.0.0.1:54321\\n'
    ;;
esac
exit 0
`);
    fs.chmodSync(docker, 0o755);
    const script = `
      set -euo pipefail
      source "$1"
      carregar_limites
      limpar() { derrubar_banco_descartavel; }
      trap limpar EXIT
      subir_banco_descartavel regressao
    `;
    const r = spawnSync('bash', ['-c', script, 'bash', 'scripts/turbo/lib.sh'], {
      cwd: RAIZ,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${pasta}:${process.env.PATH}`, FAKE_DOCKER_LOG: log },
    });
    assert.notEqual(r.status, 0, 'o script deveria falhar no psql dos papéis');
    const chamadas = fs.readFileSync(log, 'utf8').split('\n');
    const remocao = chamadas.find((linha) => /^rm -f phati-teste-turbo-regressao-\S+/.test(linha));
    assert.ok(remocao, `limpeza não derrubou o contêiner: ${chamadas.join(' | ')}`);
  });
});

test('falha de prontidão do banco descartável também derruba o contêiner', () => {
  comPasta('turbo-banco-pronto-', (pasta) => {
  const log = path.join(pasta, 'docker.log');
  const docker = path.join(pasta, 'docker');
  const dormir = path.join(pasta, 'sleep');
    fs.writeFileSync(docker, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$1" in
  exec)
    case " $* " in
      *" pg_isready "*) exit 1 ;;
    esac
    ;;
  port)
    printf '127.0.0.1:54321\\n'
    ;;
esac
exit 0
`);
    fs.chmodSync(docker, 0o755);
    // A espera real leva 60 s; aqui o laço esgota na hora.
    fs.writeFileSync(dormir, '#!/usr/bin/env bash\nexit 0\n');
    fs.chmodSync(dormir, 0o755);
    const script = `
      set -euo pipefail
      source "$1"
      carregar_limites
      limpar() { derrubar_banco_descartavel; }
      trap limpar EXIT
      subir_banco_descartavel prontidao
    `;
    const r = spawnSync('bash', ['-c', script, 'bash', 'scripts/turbo/lib.sh'], {
      cwd: RAIZ,
      encoding: 'utf8',
      env: { ...process.env, PATH: `${pasta}:${process.env.PATH}`, FAKE_DOCKER_LOG: log },
    });
    assert.notEqual(r.status, 0, 'o script deveria falhar na prontidão do banco');
    assert.match(r.stderr, /banco descartável não ficou pronto/);
    const chamadas = fs.readFileSync(log, 'utf8').split('\n');
    assert.ok(chamadas.find((linha) => /^rm -f phati-teste-turbo-prontidao-\S+/.test(linha)),
      `limpeza não derrubou o contêiner: ${chamadas.join(' | ')}`);
  });
});

test('Playwright e pytest recebem as variáveis de partição, que entram na chave de cache', () => {
  for (const tarefaNome of ['testes:navegador', 'testes:python']) {
    const tarefa = turbo.tasks[tarefaNome];
    for (const nome of ['PHATI_SHARD', 'PHATI_SHARD_INDICE']) {
      assert.ok([].concat(tarefa.env ?? []).includes(nome), `${tarefaNome} sem ${nome} em env`);
    }
  }
});

// ---- Scripts de shell: fecha a limpeza e o diretório temporário com dublês controlados. ----

function executavel(caminho, conteudo) {
  fs.writeFileSync(caminho, conteudo);
  fs.chmodSync(caminho, 0o755);
}

function prepararScripts(pasta) {
  fs.mkdirSync(path.join(pasta, 'scripts', 'turbo'), { recursive: true });
  // A trava (trava-suite.js) é chamada pelos runners: o fixture precisa dela, senão o runner quebra antes do teste.
  for (const nome of ['lib.sh', 'limites.js', 'testes-python.sh', 'testes-navegador.sh', 'trava-suite.js', 'alvos-navegador.js']) {
    fs.copyFileSync(path.join(RAIZ, 'scripts', 'turbo', nome), path.join(pasta, 'scripts', 'turbo', nome));
  }
}

test('testes-python.sh usa um diretório temporário por execução e remove só o seu', async () => {
  await comPasta('turbo-pytest-tmp-', async (pasta) => {
  const bin = path.join(pasta, 'bin');
  const log = path.join(pasta, 'docker.log');
  const temporarios = path.join(pasta, 'tmpdirs.log');
    prepararScripts(pasta);
    fs.mkdirSync(bin);
    fs.mkdirSync(path.join(pasta, 'servidor', 'banco'), { recursive: true });
    fs.writeFileSync(path.join(pasta, 'servidor', 'compose.yaml'), 'services:\n  nginx:\n    image: nginx:1.27-alpine\n');
    fs.mkdirSync(path.join(pasta, '.turbo'));
    fs.mkdirSync(path.join(pasta, 'tmp'));
    executavel(path.join(bin, 'docker'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$1" in
  run)
    anterior=""
    envfile=""
    for arg in "$@"; do
      if [ "$anterior" = "--env-file" ]; then envfile="$arg"; fi
      anterior="$arg"
    done
    if [ -n "$envfile" ]; then
      tmpdir="$(sed -n 's/^TMPDIR=//p' "$envfile")"
      if [ ! -d "$tmpdir" ]; then
        printf 'TMPDIR ausente no host: %s\\n' "$tmpdir" >&2
        exit 1
      fi
      printf '%s\\n' "$tmpdir" >> "$FAKE_DOCKER_TMPDIRS"
      for _ in $(seq 1 200); do
        [ "$(wc -l < "$FAKE_DOCKER_TMPDIRS" 2>/dev/null || printf 0)" -ge 2 ] && break
        sleep 0.05
      done
    fi
    ;;
  port)
    printf '127.0.0.1:54321\\n'
    ;;
esac
exit 0
`);
    executavel(path.join(bin, 'stat'), '#!/usr/bin/env bash\nprintf \'0\\n\'\n');
    const rodar = () => new Promise((resolve) => {
      const filho = spawn('bash', ['scripts/turbo/testes-python.sh'], {
        cwd: pasta,
        env: {
          ...process.env, CI: 'true', PATH: `${bin}:${process.env.PATH}`, TMPDIR: path.join(pasta, 'tmp'),
          FAKE_DOCKER_LOG: log, FAKE_DOCKER_TMPDIRS: temporarios, PHATI_CARGA_LOAD1: '0',
        },
      });
      let erro = '';
      filho.stderr.on('data', (parte) => { erro += parte; });
      filho.on('close', (status) => resolve({ status, erro }));
    });
    const [a, b] = await Promise.all([rodar(), rodar()]);
    assert.equal(a.status, 0, a.erro);
    assert.equal(b.status, 0, b.erro);
    const usados = fs.readFileSync(temporarios, 'utf8').trim().split('\n');
    assert.equal(usados.length, 2, `esperava dois diretórios: ${usados.join(' | ')}`);
    assert.notEqual(usados[0], usados[1], 'as duas execuções usaram o mesmo diretório temporário');
    for (const dir of usados) assert.equal(fs.existsSync(dir), false, `diretório não foi removido: ${dir}`);
    assert.deepEqual(fs.readdirSync(path.join(pasta, 'tmp')), [], 'arquivo de ambiente temporário ficou para trás');
  });
});

function prepararNavegador(pasta) {
  prepararScripts(pasta);
  fs.mkdirSync(path.join(pasta, 'servidor'), { recursive: true });
  fs.mkdirSync(path.join(pasta, 'navegador'));
  fs.mkdirSync(path.join(pasta, 'node_modules', '.bin'), { recursive: true });
  fs.mkdirSync(path.join(pasta, 'tmp'));
  const bin = path.join(pasta, 'bin');
  fs.mkdirSync(bin);
  executavel(path.join(bin, 'docker'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
if [ "\${FAKE_FALHA_UP:-}" = "1" ]; then
  case " $* " in
    *" up "*) exit 1 ;;
  esac
fi
case " $* " in
  *" port "*) printf '127.0.0.1:54321\\n' ;;
esac
exit 0
`);
  executavel(path.join(bin, 'curl'), '#!/usr/bin/env bash\nexit 0\n');
  // O helper de alvos lê a config real do Playwright: o node dublê o roda com o node de verdade e o node_modules do repo.
  fs.copyFileSync(path.join(RAIZ, 'playwright.config.js'), path.join(pasta, 'playwright.config.js'));
  executavel(path.join(bin, 'node'), `#!/usr/bin/env bash
case "$1" in
  *alvos-navegador.js) NODE_PATH='${path.join(RAIZ, 'node_modules')}' exec '${process.execPath}' "$@" ;;
esac
exit 0
`);
  executavel(path.join(pasta, 'node_modules', '.bin', 'playwright'), `#!/usr/bin/env bash
printf '%s|google=%s|mapa=%s|anexos=%s|armaz=%s|cloud=%s\\n' "$*" "\${PHATI_PROVA_GOOGLE:-}" "\${PHATI_PROVA_MAPA_DESLIGADO:-}" "\${PHATI_PROVA_ANEXOS_DESLIGADOS:-}" "\${PHATI_ARMAZENAMENTO_TESTE-ausente}" "\${CLOUDINARY_URL-ausente}" >> "$FAKE_PLAYWRIGHT_LOG"
if [[ -n "\${FAKE_PLAYWRIGHT_RUST_LOG:-}" ]]; then printf '%s\\n' "\${PHATI_ALVO_RUST-ausente}" >> "$FAKE_PLAYWRIGHT_RUST_LOG"; fi
if [[ "\${FAKE_PLAYWRIGHT_SO_ANEXOS:-0}" = "1" && "\${PHATI_PROVA_ANEXOS_DESLIGADOS:-}" != "1" ]]; then exit 0; fi
exit "\${FAKE_PLAYWRIGHT_STATUS:-0}"
`);
  return bin;
}

test('testes-navegador.sh derruba a pilha e apaga os segredos quando a preparação falha', () => {
  comPasta('turbo-navegador-up-', (pasta) => {
  const log = path.join(pasta, 'docker.log');
  const playwright = path.join(pasta, 'playwright.log');
    const bin = prepararNavegador(pasta);
    const r = spawnSync('bash', ['scripts/turbo/testes-navegador.sh'], {
      cwd: pasta,
      encoding: 'utf8',
      env: {
        ...process.env, CI: 'true', PATH: `${bin}:${process.env.PATH}`, TMPDIR: path.join(pasta, 'tmp'),
        FAKE_DOCKER_LOG: log, FAKE_PLAYWRIGHT_LOG: playwright, FAKE_FALHA_UP: '1',
      },
    });
    assert.notEqual(r.status, 0, 'falha na preparação deveria sair diferente de zero');
    const chamadas = fs.readFileSync(log, 'utf8').split('\n');
    assert.ok(chamadas.some((linha) => /up -d --build/.test(linha)), `compose up não foi chamado: ${chamadas.join(' | ')}`);
    assert.ok(chamadas.some((linha) => /down -v --remove-orphans/.test(linha)),
      `compose down não foi chamado: ${chamadas.join(' | ')}`);
    assert.deepEqual(fs.readdirSync(path.join(pasta, 'tmp')), [], 'TEMP_SEGREDOS ficou no disco');
    assert.equal(fs.existsSync(playwright), false, 'o Playwright não deveria rodar na falha de preparação');
  });
});

test('testes-navegador.sh derruba a pilha e apaga os segredos quando o Playwright falha', () => {
  comPasta('turbo-navegador-falha-', (pasta) => {
  const log = path.join(pasta, 'docker.log');
  const playwright = path.join(pasta, 'playwright.log');
    const bin = prepararNavegador(pasta);
    const r = spawnSync('bash', ['scripts/turbo/testes-navegador.sh'], {
      cwd: pasta,
      encoding: 'utf8',
      env: {
        ...process.env, CI: 'true', PATH: `${bin}:${process.env.PATH}`, TMPDIR: path.join(pasta, 'tmp'),
        FAKE_DOCKER_LOG: log, FAKE_PLAYWRIGHT_LOG: playwright, FAKE_PLAYWRIGHT_STATUS: '7',
      },
    });
    assert.equal(r.status, 7, 'o código de saída do Playwright deveria ser preservado');
    const chamadas = fs.readFileSync(log, 'utf8').split('\n');
    assert.ok(chamadas.some((linha) => /down -v --remove-orphans/.test(linha)),
      `compose down não foi chamado: ${chamadas.join(' | ')}`);
    assert.deepEqual(fs.readdirSync(path.join(pasta, 'tmp')), [], 'TEMP_SEGREDOS ficou no disco');
    assert.ok(fs.readFileSync(playwright, 'utf8').includes('test'), 'o Playwright não foi executado');
  });
});

test('testes-navegador.sh roda as quatro rodadas em ordem; a dos anexos sai sem armazenamento de teste nem CLOUDINARY_URL', () => {
  comPasta('turbo-navegador-anexos-', (pasta) => {
  const log = path.join(pasta, 'docker.log');
  const playwright = path.join(pasta, 'playwright.log');
    const bin = prepararNavegador(pasta);
    const r = spawnSync('bash', ['scripts/turbo/testes-navegador.sh'], {
      cwd: pasta,
      encoding: 'utf8',
      env: {
        ...process.env, CI: 'true', PATH: `${bin}:${process.env.PATH}`, TMPDIR: path.join(pasta, 'tmp'),
        FAKE_DOCKER_LOG: log, FAKE_PLAYWRIGHT_LOG: playwright, CLOUDINARY_URL: 'cloudinary://sintetico-teste',
      },
    });
    assert.equal(r.status, 0, r.stderr);
    const rodadas = fs.readFileSync(playwright, 'utf8').trim().split('\n');
    assert.equal(rodadas.length, 4, `esperava quatro rodadas do Playwright: ${rodadas.join(' || ')}`);
    assert.equal(rodadas[0], 'test|google=|mapa=|anexos=|armaz=memoria|cloud=cloudinary://sintetico-teste', 'rodada comum');
    assert.equal(rodadas[1], 'test|google=1|mapa=|anexos=|armaz=memoria|cloud=cloudinary://sintetico-teste', 'prova do Google');
    assert.equal(rodadas[2], 'test|google=|mapa=1|anexos=|armaz=memoria|cloud=cloudinary://sintetico-teste', 'mapa desligado');
    // Anexos: armazenamento e CLOUDINARY_URL vazios (definidos, não ausentes), não o valor do ambiente de quem roda.
    assert.equal(rodadas[3], 'test|google=|mapa=|anexos=1|armaz=|cloud=', 'anexos desligados');
    const chamadas = fs.readFileSync(log, 'utf8').split('\n');
    assert.equal(chamadas.filter((linha) => /up -d app_azul/.test(linha)).length, 3, 'cada prova sobe o app de novo');
    assert.ok(chamadas.some((linha) => /down -v --remove-orphans/.test(linha)), 'compose down não foi chamado');
    assert.deepEqual(fs.readdirSync(path.join(pasta, 'tmp')), [], 'TEMP_SEGREDOS ficou no disco');
  });
});

test('testes-navegador.sh: falha só na prova dos anexos preserva o status e apaga os segredos', () => {
  comPasta('turbo-navegador-anexos-falha-', (pasta) => {
  const log = path.join(pasta, 'docker.log');
  const playwright = path.join(pasta, 'playwright.log');
    const bin = prepararNavegador(pasta);
    const r = spawnSync('bash', ['scripts/turbo/testes-navegador.sh'], {
      cwd: pasta,
      encoding: 'utf8',
      env: {
        ...process.env, CI: 'true', PATH: `${bin}:${process.env.PATH}`, TMPDIR: path.join(pasta, 'tmp'),
        FAKE_DOCKER_LOG: log, FAKE_PLAYWRIGHT_LOG: playwright, FAKE_PLAYWRIGHT_STATUS: '9', FAKE_PLAYWRIGHT_SO_ANEXOS: '1',
      },
    });
    assert.equal(r.status, 9, 'o código da última rodada (anexos) deveria ser preservado');
    const rodadas = fs.readFileSync(playwright, 'utf8').trim().split('\n');
    assert.equal(rodadas.length, 4, 'as três rodadas anteriores passam e a dos anexos é a última a rodar');
    assert.match(rodadas[3], /\|anexos=1\|armaz=\|cloud=$/);
    const chamadas = fs.readFileSync(log, 'utf8').split('\n');
    assert.ok(chamadas.some((linha) => /down -v --remove-orphans/.test(linha)), 'compose down não foi chamado na falha');
    assert.deepEqual(fs.readdirSync(path.join(pasta, 'tmp')), [], 'TEMP_SEGREDOS ficou no disco após a falha');
  });
});

// Alvos de spec: cada rodada recebe só os specs que a config dela admite (playwright.config.js é a fonte).

function admitidosNavegador(prova, alvos) {
  const ambiente = { ...process.env };
  for (const nome of ['PHATI_PROVA_GOOGLE', 'PHATI_PROVA_MAPA_DESLIGADO', 'PHATI_PROVA_ANEXOS_DESLIGADOS']) delete ambiente[nome];
  if (prova) ambiente[prova] = '1';
  const r = spawnSync(process.execPath, [path.join(RAIZ, 'scripts', 'turbo', 'alvos-navegador.js'), ...alvos], {
    cwd: RAIZ, encoding: 'utf8', env: ambiente,
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.split('\n').filter(Boolean);
}

test('alvos-navegador: cada rodada admite só os specs da sua config (comum, Google, mapa e anexos)', () => {
  const alvos = ['navegador/casca.spec.js', 'navegador/zoom.spec.js', 'navegador/fundo-google.spec.js',
    'navegador/mapa-desligado.spec.js', 'navegador/anexos_desligado.spec.js', 'navegador/apoio.js', 'servidor/x.spec.js'];
  assert.deepEqual(admitidosNavegador(null, alvos), ['navegador/casca.spec.js', 'navegador/zoom.spec.js']);
  assert.deepEqual(admitidosNavegador('PHATI_PROVA_GOOGLE', alvos), ['navegador/fundo-google.spec.js']);
  assert.deepEqual(admitidosNavegador('PHATI_PROVA_MAPA_DESLIGADO', alvos), ['navegador/mapa-desligado.spec.js']);
  assert.deepEqual(admitidosNavegador('PHATI_PROVA_ANEXOS_DESLIGADOS', alvos), ['navegador/anexos_desligado.spec.js']);
});

function navegadorComAlvos(alvos) {
  return comPasta('turbo-navegador-alvos-', (pasta) => {
    const bin = prepararNavegador(pasta);
    const log = path.join(pasta, 'docker.log');
    const playwright = path.join(pasta, 'playwright.log');
    const r = spawnSync('bash', ['scripts/turbo/testes-navegador.sh', ...alvos], {
      cwd: pasta,
      encoding: 'utf8',
      env: {
        ...process.env, CI: 'true', PATH: `${bin}:${process.env.PATH}`, TMPDIR: path.join(pasta, 'tmp'),
        FAKE_DOCKER_LOG: log, FAKE_PLAYWRIGHT_LOG: playwright,
      },
    });
    const rodadas = fs.existsSync(playwright) ? fs.readFileSync(playwright, 'utf8').trim().split('\n') : [];
    const chamadas = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n') : [];
    return { r, rodadas, chamadas };
  });
}

test('testes-navegador.sh com só um spec da rodada comum roda só essa rodada, sem subir a prova do Google', () => {
  const { r, rodadas, chamadas } = navegadorComAlvos(['navegador/casca.spec.js']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(rodadas.length, 1, `esperava uma rodada: ${rodadas.join(' || ')}`);
  assert.match(rodadas[0], /^test navegador\/casca\.spec\.js\|google=\|mapa=\|anexos=\|/);
  assert.equal(chamadas.filter((linha) => /up -d app_azul/.test(linha)).length, 0, 'rodada sem spec não deve reconfigurar o app');
});

test('testes-navegador.sh com só um spec de prova roda só a prova, com a flag dela', () => {
  const { r, rodadas, chamadas } = navegadorComAlvos(['navegador/fundo-google.spec.js']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(rodadas.length, 1, `esperava uma rodada: ${rodadas.join(' || ')}`);
  assert.match(rodadas[0], /^test navegador\/fundo-google\.spec\.js\|google=1\|mapa=\|anexos=\|/);
  assert.equal(chamadas.filter((linha) => /up -d app_azul/.test(linha)).length, 1, 'a prova sobe o app uma vez');
});

test('testes-navegador.sh com um spec comum e um de prova roda cada um só na sua rodada', () => {
  const { r, rodadas } = navegadorComAlvos(['navegador/casca.spec.js', 'navegador/fundo-google.spec.js']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(rodadas.length, 2, `esperava duas rodadas: ${rodadas.join(' || ')}`);
  assert.match(rodadas[0], /^test navegador\/casca\.spec\.js\|google=\|/);
  assert.doesNotMatch(rodadas[0], /fundo-google/);
  assert.match(rodadas[1], /^test navegador\/fundo-google\.spec\.js\|google=1\|/);
  assert.doesNotMatch(rodadas[1], /casca/);
});

test('testes-navegador.sh recusa com exit 2, antes do Docker, um spec que nenhuma rodada admite', () => {
  const { r, rodadas, chamadas } = navegadorComAlvos(['navegador/casca.spec.js', 'navegador/apoio.js']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /navegador\/apoio\.js/);
  assert.equal(rodadas.length, 0, 'nenhuma rodada deveria rodar');
  assert.equal(chamadas.filter((linha) => /up -d/.test(linha)).length, 0, 'o Docker não deveria subir');
});

test('testes-navegador.sh ignora PHATI_ALVO_RUST herdado e mantém a seleção Django no Playwright', () => {
  for (const herdado of [undefined, '1']) {
    comPasta('turbo-navegador-rust-herdado-', (pasta) => {
    const log = path.join(pasta, 'docker.log');
    const playwright = path.join(pasta, 'playwright.log');
    const rustLog = path.join(pasta, 'rust.log');
      const bin = prepararNavegador(pasta);
      const ambiente = {
        ...process.env, CI: 'true', PATH: `${bin}:${process.env.PATH}`, TMPDIR: path.join(pasta, 'tmp'),
        FAKE_DOCKER_LOG: log, FAKE_PLAYWRIGHT_LOG: playwright, FAKE_PLAYWRIGHT_RUST_LOG: rustLog,
      };
      if (herdado === undefined) delete ambiente.PHATI_ALVO_RUST;
      else ambiente.PHATI_ALVO_RUST = herdado;
      const r = spawnSync('bash', ['scripts/turbo/testes-navegador.sh', 'navegador/casca.spec.js'], {
        cwd: pasta, encoding: 'utf8', env: ambiente, timeout: 60000,
      });
      assert.equal(r.status, 0, `caso ${herdado}: ${r.stderr}`);
      const rodadas = fs.readFileSync(playwright, 'utf8').trim().split('\n');
      assert.equal(rodadas.length, 1, `caso ${herdado}: ${rodadas.join(' || ')}`);
      assert.match(rodadas[0], /^test navegador\/casca\.spec\.js\|/);
      assert.doesNotMatch(rodadas[0], /rust-/);
      assert.equal(fs.readFileSync(rustLog, 'utf8').trim(), 'ausente', `caso ${herdado}: Playwright recebeu PHATI_ALVO_RUST`);
    });
  }
});

test('testes-navegador.sh usa um projeto Compose exclusivo por execução', async () => {
  await comPasta('turbo-navegador-projeto-', async (pasta) => {
  const log = path.join(pasta, 'docker.log');
  const playwright = path.join(pasta, 'playwright.log');
    const bin = prepararNavegador(pasta);
    const rodar = () => new Promise((resolve) => {
      const filho = spawn('bash', ['scripts/turbo/testes-navegador.sh'], {
        cwd: pasta,
        env: {
          ...process.env, CI: 'true', PATH: `${bin}:${process.env.PATH}`, TMPDIR: path.join(pasta, 'tmp'),
          FAKE_DOCKER_LOG: log, FAKE_PLAYWRIGHT_LOG: playwright,
        },
      });
      let erro = '';
      filho.stderr.on('data', (parte) => { erro += parte; });
      filho.on('close', (status) => resolve({ status, erro }));
    });
    const [a, b] = await Promise.all([rodar(), rodar()]);
    assert.equal(a.status, 0, a.erro);
    assert.equal(b.status, 0, b.erro);
    const projetos = new Set(fs.readFileSync(log, 'utf8').split('\n')
      .map((linha) => /--project-name (\S+)/.exec(linha)?.[1])
      .filter(Boolean));
    assert.equal(projetos.size, 2, `as duas execuções usaram o mesmo projeto: ${[...projetos].join(' | ')}`);
  });
});

test('testes-python.sh encerra no SIGTERM sem iniciar o runner depois da limpeza', async () => {
  await comPasta('turbo-pytest-sinal-', async (pasta) => {
  const bin = path.join(pasta, 'bin');
  const log = path.join(pasta, 'docker.log');
    prepararScripts(pasta);
    fs.mkdirSync(bin);
    fs.mkdirSync(path.join(pasta, 'servidor', 'banco'), { recursive: true });
    fs.writeFileSync(path.join(pasta, 'servidor', 'compose.yaml'), 'services:\n  nginx:\n    image: nginx:1.27-alpine\n');
    fs.mkdirSync(path.join(pasta, 'tmp'));
    executavel(path.join(bin, 'docker'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$1" in
  image) case "$*" in *phati-teste-turbo-pytest-runner*) exit 1 ;; esac ;;
  build) sleep "\${FAKE_BUILD_SLEEP:-0.6}" ;;
  port) printf '127.0.0.1:54321\\n' ;;
esac
exit 0
`);
    executavel(path.join(bin, 'stat'), '#!/usr/bin/env bash\nprintf \'0\\n\'\n');
    const filho = spawn('bash', ['scripts/turbo/testes-python.sh'], {
      cwd: pasta,
      env: {
        ...process.env, CI: 'true', PATH: `${bin}:${process.env.PATH}`, TMPDIR: path.join(pasta, 'tmp'), FAKE_DOCKER_LOG: log,
        PHATI_CARGA_LOAD1: '0',
      },
    });
    let erro = '';
    filho.stderr.on('data', (parte) => { erro += parte; });
    const inicio = Date.now();
    while (!(fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('build'))) {
      if (Date.now() - inicio > 3000) throw new Error(`o primeiro build não começou: ${erro}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    filho.kill('SIGTERM');
    const status = await new Promise((resolve) => filho.on('close', resolve));
    assert.equal(status, 143, 'SIGTERM deveria encerrar com 143');
    const chamadas = fs.readFileSync(log, 'utf8');
    assert.doesNotMatch(chamadas, /--name phati-teste-turbo-pytest-runner-/, 'o runner iniciou depois do sinal');
  });
});

// Fixture do runner com docker, stat e (opcional) systemd-run falsos: o build dura pouco e o runner não toca o host.
function montarRunnerFalso(pasta) {
  const bin = path.join(pasta, 'bin');
  prepararScripts(pasta);
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(pasta, 'servidor', 'banco'), { recursive: true });
  fs.writeFileSync(path.join(pasta, 'servidor', 'compose.yaml'), 'services:\n  nginx:\n    image: nginx:1.27-alpine\n');
  fs.mkdirSync(path.join(pasta, 'tmp'));
  executavel(path.join(bin, 'docker'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$1" in
  image) case "$*" in *phati-teste-turbo-pytest-runner*) exit 1 ;; esac ;;
  build) sleep "\${FAKE_BUILD_SLEEP:-0.6}" ;;
  port) printf '127.0.0.1:54321\\n' ;;
esac
exit 0
`);
  executavel(path.join(bin, 'stat'), '#!/usr/bin/env bash\nprintf \'0\\n\'\n');
  return bin;
}

// Diretório de vagas exclusivo da fixture (dentro da pasta temporária): corridas de outros testes não ocupam a vaga.
function iniciarRunnerFalso(pasta, bin, log, extra = {}) {
  return spawn('bash', ['scripts/turbo/testes-python.sh'], {
    cwd: pasta,
    env: {
      ...process.env, CI: 'true', PATH: `${bin}:${process.env.PATH}`, TMPDIR: path.join(pasta, 'tmp'), FAKE_DOCKER_LOG: log,
      PHATI_CARGA_LOAD1: '0', PHATI_TESTES_VAGAS_DIR: path.join(pasta, 'vagas'), ...extra,
    },
  });
}

// Espera o primeiro build aparecer no log do docker falso (o build é a 1ª chamada que o runner faz ao docker).
async function esperarBuild(log, filho, erro) {
  const inicio = Date.now();
  while (!(fs.existsSync(log) && fs.readFileSync(log, 'utf8').includes('build'))) {
    if (Date.now() - inicio > 3000) throw new Error(`o primeiro build não começou: ${erro()}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return filho;
}

test('testes-python.sh encerra no SIGHUP com 129, faz a limpeza por label e não inicia o runner', async () => {
  await comPasta('turbo-pytest-hup-', async (pasta) => {
  const log = path.join(pasta, 'docker.log');
    const bin = montarRunnerFalso(pasta);
    let erro = '';
    const filho = iniciarRunnerFalso(pasta, bin, log, { FAKE_BUILD_SLEEP: '0.6' });
    filho.stderr.on('data', (parte) => { erro += parte; });
    await esperarBuild(log, filho, () => erro);
    filho.kill('SIGHUP');
    const status = await new Promise((resolve) => filho.on('close', resolve));
    assert.equal(status, 129, `SIGHUP deveria encerrar com 129: ${erro}`);
    const chamadas = fs.readFileSync(log, 'utf8');
    assert.match(chamadas, /ps -aq --filter label=phati\.teste=/, 'a limpeza por label não rodou');
    assert.doesNotMatch(chamadas, /--name phati-teste-turbo-pytest-runner-/, 'o runner iniciou depois do sinal');
  });
});

test('testes-python.sh: sonda systemd-run --user --scope --quiet true falha, e o fallback sem unidade roda o pytest direto', async () => {
  await comPasta('turbo-pytest-sonda-', async (pasta) => {
  const log = path.join(pasta, 'docker.log');
  const sistema = path.join(pasta, 'systemd.log');
    const bin = montarRunnerFalso(pasta);
    // systemd-run falso: registra a chamada e sai 1, como um host sem o gerenciador de usuário.
    executavel(path.join(bin, 'systemd-run'), '#!/usr/bin/env bash\nprintf \'%s\\n\' "$*" >> "$FAKE_SYSTEMD_LOG"\nexit 1\n');
    let saida = '';
    let erro = '';
    const filho = iniciarRunnerFalso(pasta, bin, log, { FAKE_SYSTEMD_LOG: sistema, FAKE_BUILD_SLEEP: '0' });
    filho.stdout.on('data', (parte) => { saida += parte; });
    filho.stderr.on('data', (parte) => { erro += parte; });
    const status = await new Promise((resolve) => filho.on('close', resolve));
    assert.equal(status, 0, erro);
    assert.match(saida, /mecanismo: docker --cpus\/--cpu-shares\/--memory, nice -n 10, timeout \(systemd-run --user indisponível/);
    // Só a sonda foi chamada: nenhuma unidade (--unit) foi criada.
    assert.deepEqual(fs.readFileSync(sistema, 'utf8').trim().split('\n'), ['--user --scope --quiet true']);
    assert.match(fs.readFileSync(log, 'utf8'), /run --rm --name phati-teste-turbo-pytest-runner-/, 'o pytest não foi rodado no fallback');
  });
});

test('tipos.sh encaminha --pythonpath e os argumentos ao pyright', () => {
  comPasta('turbo-tipos-', (pasta) => {
  const log = path.join(pasta, 'pyright.log');
  const pyright = path.join(pasta, 'pyright');
    executavel(pyright, `#!/usr/bin/env bash
printf '%s\\n' "$@" > "$FAKE_PYRIGHT_LOG"
exit 3
`);
    const pythonComEspaco = path.join(pasta, 'python com espaço');
    pythonEmbrulhado(pythonComEspaco); // a geração do config roda com ele, então precisa executar Python de verdade
    const r = spawnSync('bash', ['scripts/turbo/tipos.sh', '--level', 'error'], {
      cwd: RAIZ,
      encoding: 'utf8',
      env: { ...process.env, PHATI_PYRIGHT: pyright, PHATI_PYTHON: pythonComEspaco, FAKE_PYRIGHT_LOG: log },
    });
    assert.equal(r.status, 3, r.stderr); // o status do pyright é o do tipos.sh
    const argumentos = fs.readFileSync(log, 'utf8').trim().split('\n');
    // Com PHATI_PYTHON, o pyright recebe o config temporário (`--project`) antes do `--pythonpath` e dos argumentos.
    assert.equal(argumentos[0], '--project');
    assert.deepEqual(argumentos.slice(2), ['--pythonpath', pythonComEspaco, '--level', 'error']);
  });
});

// Ambiente de `tipos` com a .venv da raiz: o `tipos.sh` do repo e o pyproject real, em uma pasta temporária.
function prepararTipos(pasta) {
  fs.mkdirSync(path.join(pasta, 'scripts', 'turbo'), { recursive: true });
  for (const nome of ['lib.sh', 'limites.js', 'tipos.sh']) {
    fs.copyFileSync(path.join(RAIZ, 'scripts', 'turbo', nome), path.join(pasta, 'scripts', 'turbo', nome));
  }
  fs.mkdirSync(path.join(pasta, 'servidor'));
  fs.copyFileSync(path.join(RAIZ, 'servidor', 'pyproject.toml'), path.join(pasta, 'servidor', 'pyproject.toml'));
  fs.mkdirSync(path.join(pasta, '.venv', 'bin'), { recursive: true });
  executavel(path.join(pasta, '.venv', 'bin', 'python'), '#!/usr/bin/env bash\nexit 0\n');
  // O pyright da .venv registra os argumentos e copia o config que recebe em `--project` (o arquivo some ao sair do tipos.sh).
  executavel(path.join(pasta, '.venv', 'bin', 'pyright'), `#!/usr/bin/env bash
printf '%s\\n' "$@" > "$FAKE_PYRIGHT_LOG"
while [ $# -gt 0 ]; do
  if [ "$1" = "--project" ]; then cp "$2" "$FAKE_PYRIGHT_LOG.cfg"; fi
  shift
done
exit 3
`);
  return path.join(pasta, '.venv', 'bin');
}

// Interpretador que executa o python3 real (com tomllib) e, se `registro` vier, anota a chamada nele.
function pythonEmbrulhado(caminho, registro) {
  const real = spawnSync('sh', ['-c', 'command -v python3'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(real, 'python3 real ausente no PATH do teste');
  const anota = registro ? `echo selecionado >> "${registro}"\n` : '';
  executavel(caminho, `#!/usr/bin/env bash\n${anota}exec "${real}" "$@"\n`);
}

// Pasta temporária dos testes de `tipos`: `t.after` a apaga ao fim do teste, mesmo se a asserção falhar.
function pastaDeTipos(t, prefixo) {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), prefixo));
  t.after(() => fs.rmSync(pasta, { recursive: true, force: true }));
  return { pasta, log: path.join(pasta, 'pyright.log') };
}

test('tipos.sh com a .venv da raiz e PHATI_PYTHON: o pyright usa o Python do ambiente, sem o venv do pyproject', (t) => {
  const { pasta, log } = pastaDeTipos(t, 'turbo-tipos-venv-');
  prepararTipos(pasta);
  fs.mkdirSync(path.join(pasta, 'ambiente'));
  const pythonDoAmbiente = path.join(pasta, 'ambiente', 'python');
  pythonEmbrulhado(pythonDoAmbiente);
  const ambiente = { ...process.env, FAKE_PYRIGHT_LOG: log, PHATI_PYTHON: pythonDoAmbiente };
  delete ambiente.PHATI_PYRIGHT; // pyright vem da .venv da raiz, como no ambiente local
  const r = spawnSync('bash', ['scripts/turbo/tipos.sh', '--level', 'error'], { cwd: pasta, encoding: 'utf8', env: ambiente });
  assert.equal(r.status, 3, r.stderr); // o status do pyright passa pelo tipos.sh
  const argumentos = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(argumentos[0], '--project');
  assert.deepEqual(argumentos.slice(2), ['--pythonpath', pythonDoAmbiente, '--level', 'error']);
  const config = JSON.parse(fs.readFileSync(`${log}.cfg`, 'utf8'));
  assert.equal('venv' in config, false, 'o config do pyright não pode trazer o venv da raiz');
  assert.equal('venvPath' in config, false);
  const dentro = path.join(pasta, 'servidor');
  assert.ok(config.include.length > 0 && config.include.every((p) => p.startsWith(dentro + path.sep)), 'include absoluto na raiz do servidor');
  assert.deepEqual(config.exclude, [path.join(dentro, '**/migrations')]);
  assert.equal(fs.existsSync(argumentos[1]), false, 'o config temporário foi apagado ao sair');
  assert.deepEqual(fs.readdirSync(path.join(pasta, 'servidor')).filter((n) => n.startsWith('.pyright-tipos-')), []);
  // Sem remover venv do pyproject real: a configuração do editor segue com a .venv da raiz.
  const pyproject = fs.readFileSync(path.join(RAIZ, 'servidor', 'pyproject.toml'), 'utf8');
  assert.match(pyproject, /^venv = "\.venv"$/m);
  assert.match(pyproject, /^venvPath = "\.\."$/m);
});

test('tipos.sh gera o config com o Python de PHATI_PYTHON, não com o python3 do PATH', (t) => {
  const { pasta, log } = pastaDeTipos(t, 'turbo-tipos-interp-');
  prepararTipos(pasta);
  // python3 do PATH: se for usado, grava no log e falha, então o status não seria o do pyright.
  const pathFalso = path.join(pasta, 'path-falso');
  fs.mkdirSync(pathFalso);
  executavel(path.join(pathFalso, 'python3'), `#!/usr/bin/env bash\necho usado >> "${log}.python3"\nexit 1\n`);
  // PHATI_PYTHON: embrulha o python3 real (com tomllib) e grava que foi o escolhido.
  const selecionado = path.join(pasta, 'python-selecionado');
  pythonEmbrulhado(selecionado, `${log}.python`);
  const ambiente = {
    ...process.env, FAKE_PYRIGHT_LOG: log, PHATI_PYTHON: selecionado,
    PHATI_PYRIGHT: path.join(pasta, '.venv', 'bin', 'pyright'), PATH: `${pathFalso}${path.delimiter}${process.env.PATH}`,
  };
  const r = spawnSync('bash', ['scripts/turbo/tipos.sh', '--level', 'error'], { cwd: pasta, encoding: 'utf8', env: ambiente });
  assert.equal(r.status, 3, r.stderr);
  assert.equal(fs.readFileSync(`${log}.python`, 'utf8').trim(), 'selecionado', 'a geração do config rodou o interpretador escolhido');
  assert.equal(fs.existsSync(`${log}.python3`), false, 'o python3 do PATH não pode gerar o config');
  assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n')[0], '--project');
});

test('tipos.sh sem PHATI_PYTHON: segue com o Python da .venv da raiz e sem config temporário', (t) => {
  const { pasta, log } = pastaDeTipos(t, 'turbo-tipos-sem-env-');
  const bin = prepararTipos(pasta);
  const ambiente = { ...process.env, FAKE_PYRIGHT_LOG: log };
  delete ambiente.PHATI_PYTHON;
  delete ambiente.PHATI_PYRIGHT;
  const r = spawnSync('bash', ['scripts/turbo/tipos.sh', '--level', 'error'], { cwd: pasta, encoding: 'utf8', env: ambiente });
  assert.equal(r.status, 3, r.stderr);
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'),
    ['--pythonpath', path.join(bin, 'python'), '--level', 'error']); // sem --project: o pyproject segue como antes
  assert.equal(fs.existsSync(`${log}.cfg`), false);
});

// ---- Modo local do pytest (PHATI_TESTES_LOCAL, decisão do mantenedor, 2026-12-08). ----

function prepararPytestFalso(pasta) {
  prepararScripts(pasta);
  const bin = path.join(pasta, 'bin');
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(pasta, 'servidor', 'banco'), { recursive: true });
  fs.mkdirSync(path.join(pasta, 'tmp'));
  fs.writeFileSync(path.join(pasta, 'servidor', 'compose.yaml'), 'services:\n  nginx:\n    image: nginx:1.27-alpine\n');
  executavel(path.join(bin, 'docker'), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_DOCKER_LOG"
case "$1" in
  port)
    printf '127.0.0.1:54321\\n'
    ;;
esac
exit 0
`);
  executavel(path.join(bin, 'stat'), '#!/usr/bin/env bash\nprintf \'0\\n\'\n');
}

// Alvo de arquivo por padrão: fora do CI, a trava nega pytest sem alvo antes do Docker.
function rodarPytestFalso(pasta, extra, args = ['projeto/testes/test_x.py']) {
  const log = path.join(pasta, 'docker.log');
  const ambiente = { ...process.env, PATH: `${path.join(pasta, 'bin')}:${process.env.PATH}`, TMPDIR: path.join(pasta, 'tmp'), FAKE_DOCKER_LOG: log, PHATI_CARGA_LOAD1: '0' };
  delete ambiente.PHATI_TESTES_LOCAL;
  Object.assign(ambiente, extra);
  const r = spawnSync('bash', ['scripts/turbo/testes-python.sh', ...args], { cwd: pasta, encoding: 'utf8', env: ambiente });
  const linhas = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
  return { status: r.status, erro: r.stderr, log: linhas };
}

test('testes-python.sh sem variável mantém a cobertura que o CI exige', () => {
  comPasta('turbo-pytest-ci-', (pasta) => {
    prepararPytestFalso(pasta);
    const r = rodarPytestFalso(pasta, {});
    assert.equal(r.status, 0, r.erro);
    assert.match(r.log, /--cov=\. --cov-report=xml/);
    assert.doesNotMatch(r.log, /--durations=30/);
  });
});

test('PHATI_TESTES_LOCAL=1 tira a cobertura e mostra os 30 testes mais lentos', () => {
  comPasta('turbo-pytest-local-', (pasta) => {
    prepararPytestFalso(pasta);
    const r = rodarPytestFalso(pasta, { PHATI_TESTES_LOCAL: '1' });
    assert.equal(r.status, 0, r.erro);
    assert.match(r.log, /--durations=30/);
    assert.doesNotMatch(r.log, /--cov/);
  });
});

test('PHATI_TESTES_LOCAL com valor fora de 0/1 para antes de subir o banco', () => {
  comPasta('turbo-pytest-invalido-', (pasta) => {
    prepararPytestFalso(pasta);
    const r = rodarPytestFalso(pasta, { PHATI_TESTES_LOCAL: 'sim' });
    assert.notEqual(r.status, 0);
    assert.match(r.erro, /PHATI_TESTES_LOCAL/);
    assert.equal(r.log, '', 'valor recusado não pode chegar ao Docker');
  });
});

test('PHATI_TESTES_LOCAL entra no env do pytest, para o cache do Turborepo diferenciar os modos', () => {
  assert.ok(turbo.tasks['testes:python'].env.includes('PHATI_TESTES_LOCAL'));
});

// ---- Testes do que mudou (testes-afetados.sh): plano sem execução, para conferir o mapa e as recusas. ----

function repoAfetados(baseArquivos, alteracoes) {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'afetados-'));
  const ambiente = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const git = (...args) => spawnSync('git', ['-C', pasta, ...args], { encoding: 'utf8', env: ambiente });
  const escrever = (nome, conteudo) => {
    fs.mkdirSync(path.dirname(path.join(pasta, nome)), { recursive: true });
    // Binário falso chamado direto (./node_modules/.bin/...) precisa de bit de execução já no commit da base.
    fs.writeFileSync(path.join(pasta, nome), conteudo, { mode: nome.includes('/.bin/') ? 0o755 : 0o644 });
  };
  fs.mkdirSync(path.join(pasta, 'scripts', 'turbo'), { recursive: true });
  for (const nome of ['lib.sh', 'limites.js', 'testes-afetados.sh']) {
    fs.copyFileSync(path.join(RAIZ, 'scripts', 'turbo', nome), path.join(pasta, 'scripts', 'turbo', nome));
  }
  // A resolução do par vem do pré-commit (parEsperado): o fixture precisa do mesmo módulo.
  fs.mkdirSync(path.join(pasta, '.githooks'), { recursive: true });
  fs.copyFileSync(path.join(RAIZ, '.githooks', 'verificar-par-teste.js'), path.join(pasta, '.githooks', 'verificar-par-teste.js'));
  git('init', '-q');
  for (const [nome, conteudo] of Object.entries(baseArquivos)) escrever(nome, conteudo);
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  for (const [nome, conteudo] of Object.entries(alteracoes)) escrever(nome, conteudo);
  return pasta;
}

function planoAfetados(pasta, ambiente = {}) {
  return spawnSync('bash', ['scripts/turbo/testes-afetados.sh'], {
    cwd: pasta, encoding: 'utf8',
    env: { ...process.env, PHATI_BASE: 'HEAD', PHATI_AFETADOS_PLANO: '1', ...ambiente },
  });
}

const BASE_PAR = {
  'servidor/app/modulo.py': 'x = 1\n',
  'servidor/app/testes/test_modulo.py': 'def test_x():\n    pass\n',
  'navegador/tela.spec.js': '// base\n',
  'servidor/projeto/static/projeto/mapa.js': '// base\n',
  'servidor/projeto/static/projeto/mapa.test.js': '// base\n',
};

test('afetados: spec Rust alterado vai ao harness da pilha Rust, não ao runner Django (que recusa com rc 2)', () => {
  const pasta = repoAfetados(BASE_PAR, { 'navegador/rust-mapa.spec.js': '// novo\n' });
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^navegador rust: navegador\/rust-mapa\.spec\.js$/m);
    assert.match(r.stdout, /^navegador: $/m);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados: spec de navegador comum continua no runner Django (caso negativo do roteamento Rust)', () => {
  const pasta = repoAfetados(BASE_PAR, { 'navegador/tela.spec.js': '// alterado\n' });
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^navegador: navegador\/tela\.spec\.js$/m);
    assert.match(r.stdout, /^navegador rust: $/m);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados: arquivo Python alterado escolhe o par pelo nome, com o caminho de dentro de servidor/', () => {
  const pasta = repoAfetados(BASE_PAR, { 'servidor/app/modulo.py': 'x = 2\n' });
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^pytest: app\/testes\/test_modulo\.py$/m);
    assert.match(r.stdout, /^tipos: sim$/m);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados: spec de navegador alterado vai ao Playwright, e o par do JS vai ao node', () => {
  const pasta = repoAfetados(BASE_PAR, { 'navegador/tela.spec.js': '// mudou\n', 'servidor/projeto/static/projeto/mapa.js': '// mudou\n' });
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^navegador: navegador\/tela\.spec\.js$/m);
    assert.match(r.stdout, /^node: servidor\/projeto\/static\/projeto\/mapa\.test\.js$/m);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados execução: caminho com espaço vai inteiro ao pytest e ao node', () => {
  // O mesmo teste entra pelo próprio diff e pelo par do arquivo alterado. A atribuição sem
  // aspas (`js=($(...))`/`py=($(...))`) fazia o word splitting do caminho com espaço e entregava
  // pedaços soltos ao executor; mapfile mantém a linha inteira e o dedupe continua valendo.
  const pasta = repoAfetados(
    {
      ...BASE_EXEC,
      'servidor/projeto/static/projeto/meu mapa.js': '// base\n',
      'servidor/projeto/static/projeto/meu mapa.test.js': '// base\n',
      'servidor/app/modulo extra.py': 'x = 1\n',
      'servidor/app/testes/test_modulo extra.py': 'def test_x():\n    pass\n',
    },
    {
      'servidor/projeto/static/projeto/meu mapa.js': '// mudou\n',
      'servidor/projeto/static/projeto/meu mapa.test.js': '// mudou\n',
      'servidor/app/modulo extra.py': 'x = 2\n',
      'servidor/app/testes/test_modulo extra.py': 'def test_x():\n    assert True\n',
    },
  );
  const ambiente = ambienteExecucao();
  try {
    const r = executarAfetados(pasta, ambiente);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const linhas = linhasLog(ambiente);
    assert.ok(linhas.includes('pytest_args=1'), linhas.join(' | '));
    assert.ok(linhas.includes('pytest PHATI_TESTES_LOCAL=1 app/testes/test_modulo extra.py'), linhas.join(' | '));
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

test('afetados: código sem par recusa (exit 2) e manda ao CI, sem passar com zero testes', () => {
  const pasta = repoAfetados(BASE_PAR, { 'servidor/app/novo.py': 'y = 1\n' });
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /sem par ou mapa para: servidor\/app\/novo\.py/);
    assert.match(r.stderr, /CI da PR/);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados: seed do spec rust-convites vai ao harness Rust pelo spec que o usa', () => {
  const pasta = repoAfetados(BASE_PAR, { 'navegador/rust-convites-seed.sql': '-- novo\n' });
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^navegador rust: navegador\/rust-convites\.spec\.js$/m);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados: seed do spec rust-empresa-nova vai ao harness Rust pelo spec que o usa', () => {
  const pasta = repoAfetados(BASE_PAR, { 'navegador/rust-empresa-nova-seed.sql': '-- novo\n' });
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^navegador rust: navegador\/rust-empresa-nova\.spec\.js$/m);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados: sql desconhecido em navegador/ continua recusado (sem mapa, sem afrouxar)', () => {
  const pasta = repoAfetados(BASE_PAR, { 'navegador/outro-seed.sql': '-- novo\n' });
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /sem par ou mapa para: navegador\/outro-seed\.sql/);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados: provisionamento de papéis do banco vai ao teste estático papeis_banco', () => {
  const pasta = repoAfetados(
    {
      'servidor/banco/papeis.sql': '-- base\n',
      'servidor/projeto/testes/test_papeis_banco.py': 'def test_x():\n    pass\n',
    },
    { 'servidor/banco/papeis.sql': '-- mudou\n' },
  );
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^pytest: projeto\/testes\/test_papeis_banco\.py$/m);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados: provisionamento de papéis sem test_papeis_banco.py vira sem_par (exit 2)', () => {
  const pasta = repoAfetados(
    { 'servidor/banco/papeis.sql': '-- base\n' },
    { 'servidor/banco/papeis.sql': '-- mudou\n' },
  );
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /sem par ou mapa para: servidor\/banco\/papeis\.sql/);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados: teste node apagado vira sem_par (exit 2)', () => {
  const arquivo = 'scripts/turbo/apagado.test.js';
  const pasta = repoAfetados({ ...BASE_PAR, [arquivo]: '// base\n' }, {});
  try {
    fs.unlinkSync(path.join(pasta, arquivo));
    const r = planoAfetados(pasta);
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /sem par ou mapa para: scripts\/turbo\/apagado\.test\.js/);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados: .rs com #[cfg(test)] só em comentário é recusado (mesmo critério do pré-commit)', () => {
  const pasta = repoAfetados(BASE_PAR, { 'crates/dominio/src/lib.rs': '// #[cfg(test)]\n/* #[cfg(test)] */\npub fn f() {}\n' });
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /sem par ou mapa para: crates\/dominio\/src\/lib\.rs/);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados: crate com tests/ sem arquivo .rs não isenta o .rs alterado', () => {
  const pasta = repoAfetados(BASE_PAR, { 'crates/dominio/src/lib.rs': 'pub fn f() {}\n', 'crates/dominio/tests/LEIAME.md': 'x\n' });
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /sem par ou mapa para: crates\/dominio\/src\/lib\.rs/);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados: tipos.sh alterado roda também o teste do tipos-rust.sh (e o do turbo)', () => {
  const pasta = repoAfetados({ ...BASE_PAR, 'scripts/turbo/tipos.sh': '# base\n', 'scripts/turbo/monitor-vm.sh': '# base\n' }, { 'scripts/turbo/tipos.sh': '# mudou\n' });
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 0, r.stderr);
    const linha = r.stdout.split('\n').find((l) => l.startsWith('node: '));
    assert.ok(linha.includes('scripts/turbo/tipos-rust.test.js'), linha);
    assert.ok(linha.includes('scripts/turbo.test.js'), linha);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados: ferramentas-rust.toml alterado roda também o teste do CI Rust', () => {
  const pasta = repoAfetados({ ...BASE_PAR, 'ferramentas-rust.toml': 'cargo-deny = "0.22.3"\n' }, { 'ferramentas-rust.toml': 'cargo-deny = "0.22.4"\n' });
  const ambiente = ambienteRust();
  try {
    const r = planoAfetados(pasta, { PHATI_CARGO: path.join(ambiente.bin, 'cargo'), PATH: `${ambiente.bin}:${process.env.PATH}`, FAKE_LOG: ambiente.log, FAKE_METADATA: ambiente.meta });
    assert.equal(r.status, 0, r.stderr);
    const linha = r.stdout.split('\n').find((l) => l.startsWith('node: '));
    assert.ok(linha.includes('scripts/turbo/ci-rust.test.js'), linha);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

test('afetados: outro .sh alterado (monitor-vm.sh), sem teste irmão, recusa e não puxa o teste do tipos-rust.sh', () => {
  const pasta = repoAfetados({ ...BASE_PAR, 'scripts/turbo/tipos.sh': '# base\n', 'scripts/turbo/monitor-vm.sh': '# base\n' }, { 'scripts/turbo/monitor-vm.sh': '# mudou\n' });
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /sem par ou mapa para: scripts\/turbo\/monitor-vm\.sh/);
    assert.ok(!r.stdout.includes('tipos-rust.test.js'), r.stdout);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados: .sh usa teste irmão antes do teste da raiz', () => {
  const pasta = repoAfetados(
    { ...BASE_PAR, 'scripts/turbo/monitor-vm.sh': '# base\n', 'scripts/turbo/monitor-vm.test.js': '// base\n', 'scripts/turbo.test.js': '// scripts/turbo/monitor-vm.sh\n' },
    { 'scripts/turbo/monitor-vm.sh': '# mudou\n' },
  );
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^node: scripts\/turbo\/monitor-vm\.test\.js$/m);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados: .sh sem irmão usa teste da raiz só com citação', () => {
  const pasta = repoAfetados(
    { ...BASE_PAR, 'scripts/turbo/monitor-vm.sh': '# base\n', 'scripts/turbo.test.js': '// scripts/turbo/monitor-vm.sh\n' },
    { 'scripts/turbo/monitor-vm.sh': '# mudou\n' },
  );
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^node: scripts\/turbo\.test\.js$/m);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados: .sh sem irmão nem citação recusa', () => {
  const pasta = repoAfetados(
    { ...BASE_PAR, 'scripts/turbo/monitor-vm.sh': '# base\n', 'scripts/turbo.test.js': '// outro script\n' },
    { 'scripts/turbo/monitor-vm.sh': '# mudou\n' },
  );
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /sem par ou mapa para: scripts\/turbo\/monitor-vm\.sh/);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados: configuração do Codex usa o teste do hook, não cai em sem_par', () => {
  const pasta = repoAfetados(
    { ...BASE_PAR, 'scripts/codex-hooks.json': '{"versao":1}\n', '.claude/hooks/codex-userpromptsubmit.test.js': '// teste\n' },
    { 'scripts/codex-hooks.json': '{"versao":2}\n' },
  );
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^node: \.claude\/hooks\/codex-userpromptsubmit\.test\.js$/m);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados: configuração do Codex sem o teste mapeado recusa (exit 2)', () => {
  const pasta = repoAfetados(
    { ...BASE_PAR, 'scripts/codex-hooks.json': '{"versao":1}\n' },
    { 'scripts/codex-hooks.json': '{"versao":2}\n' },
  );
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /sem par ou mapa para: scripts\/codex-hooks\.json/);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados: settings sem um dos testes mapeados recusa (exit 2)', () => {
  const pasta = repoAfetados(
    {
      ...BASE_PAR,
      '.claude/settings.json': '{}\n',
      '.claude/hooks/adaptador-hermes.test.js': '// base\n',
      '.claude/hooks/analise-antes-gate.test.js': '// base\n',
      '.claude/hooks/autorizacao-gate.test.js': '// base\n',
    },
    { '.claude/settings.json': '{"mudou":true}\n' },
  );
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /sem par ou mapa para: \.claude\/settings\.json/);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados: ci.yml sem um dos testes mapeados recusa (exit 2)', () => {
  const pasta = repoAfetados(
    { ...BASE_PAR, '.github/workflows/ci.yml': 'name: ci\n' },
    { '.github/workflows/ci.yml': 'name: ci\n# mudou\n' },
  );
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /sem par ou mapa para: \.github\/workflows\/ci\.yml/);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados: dependabot usa varredura e escopo; codeql inclui a ligação do job rust', () => {
  for (const [arquivo, esperado] of [
    ['.github/dependabot.yml', /^node: scripts\/escopo-ci\.test\.js scripts\/varredura-seguranca\.test\.js$/m],
    [
      '.github/workflows/codeql.yml',
      /^node: scripts\/codeql-ligacao\.test\.js scripts\/escopo-ci\.test\.js scripts\/varredura-seguranca\.test\.js$/m,
    ],
  ]) {
    const base = {
      ...BASE_PAR,
      [arquivo]: 'nome: base\n',
      'scripts/codeql-ligacao.test.js': '// base\n',
      'scripts/varredura-seguranca.test.js': '// base\n',
      'scripts/escopo-ci.test.js': '// base\n',
    };
    const pasta = repoAfetados(base, { [arquivo]: 'nome: mudou\n' });
    try {
      const r = planoAfetados(pasta);
      assert.equal(r.status, 0, `${arquivo}: ${r.stderr}`);
      assert.match(r.stdout, esperado, arquivo);
    } finally {
      fs.rmSync(pasta, { recursive: true, force: true });
    }
  }
});

test('afetados: dependabot ou codeql sem um dos testes mapeados recusa (exit 2)', () => {
  for (const arquivo of ['.github/dependabot.yml', '.github/workflows/codeql.yml']) {
    const pasta = repoAfetados(
      { ...BASE_PAR, [arquivo]: 'nome: base\n', 'scripts/escopo-ci.test.js': '// base\n' },
      { [arquivo]: 'nome: mudou\n' },
    );
    try {
      const r = planoAfetados(pasta);
      assert.equal(r.status, 2, `${arquivo}: ${r.stdout}`);
      assert.match(r.stderr, new RegExp(`sem par ou mapa para: ${arquivo}`));
    } finally {
      fs.rmSync(pasta, { recursive: true, force: true });
    }
  }
});

test('afetados: template de tela sem spec recusa, porque o grafo do Playwright não o vê', () => {
  const pasta = repoAfetados(BASE_PAR, { 'servidor/projeto/templates/tela.html': '<p>x</p>\n' });
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /tela\.html/);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados: nada alterado sai sem executar nada', () => {
  const pasta = repoAfetados(BASE_PAR, {});
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /nenhum arquivo alterado/);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados: só documentação alterada não tem código a testar', () => {
  const pasta = repoAfetados(BASE_PAR, { 'AGENTS.md': '# doc\n' });
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /só documentação/);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados: pasta sem git recusa, porque não há escopo para ler', () => {
  comPasta('afetados-sem-git-', (pasta) => {
    fs.mkdirSync(path.join(pasta, 'scripts', 'turbo'), { recursive: true });
    for (const nome of ['lib.sh', 'limites.js', 'testes-afetados.sh']) {
      fs.copyFileSync(path.join(RAIZ, 'scripts', 'turbo', nome), path.join(pasta, 'scripts', 'turbo', nome));
    }
    const r = planoAfetados(pasta);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /git não leu/);
  });
});

test('afetados: módulo Python aninhado (management/commands) acha o par na pasta de testes do app', () => {
  const base = {
    'servidor/catalogo/testes/test_verificar_anexos.py': 'def test_x():\n    pass\n',
    'servidor/catalogo/management/commands/verificar_anexos.py': 'x = 1\n',
  };
  const pasta = repoAfetados(base, { 'servidor/catalogo/management/commands/verificar_anexos.py': 'x = 2\n' });
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^pytest: catalogo\/testes\/test_verificar_anexos\.py$/m);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados: módulo na raiz de servidor/ (conftest.py) acha o par em servidor/projeto/testes/', () => {
  const base = { 'servidor/projeto/testes/test_conftest.py': 'def test_x():\n    pass\n', 'servidor/conftest.py': 'x = 1\n' };
  const pasta = repoAfetados(base, { 'servidor/conftest.py': 'x = 2\n' });
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^pytest: projeto\/testes\/test_conftest\.py$/m);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados: migração, apps.py, __init__.py e manage.py sem mapa seguro recusam (exit 2), sem passar em silêncio', () => {
  for (const arquivo of ['servidor/catalogo/migrations/0002_x.py', 'servidor/catalogo/apps.py', 'servidor/catalogo/__init__.py', 'servidor/manage.py']) {
    const pasta = repoAfetados(BASE_PAR, { [arquivo]: 'x = 2\n' });
    try {
      const r = planoAfetados(pasta);
      assert.equal(r.status, 2, `${arquivo} deveria recusar: ${r.stdout}`);
      assert.ok(r.stderr.includes(`sem par ou mapa para: ${arquivo}`), r.stderr);
    } finally {
      fs.rmSync(pasta, { recursive: true, force: true });
    }
  }
});

test('afetados: wrapper de executor tem mapa para o teste do wrapper e o de caminhos', () => {
  for (const wrapper of ['phati-executor-hermes', 'phati-executor-deepseek', 'phati-executor-gemini']) {
    const base = {
      [`scripts/${wrapper}`]: '#!/usr/bin/env bash\n',
      [`.claude/hooks/${wrapper}.test.js`]: '// base\n',
      '.claude/hooks/phati-executor-caminhos.test.js': '// base\n',
    };
    const pasta = repoAfetados(base, { [`scripts/${wrapper}`]: '#!/usr/bin/env bash\n# mudou\n' });
    try {
      const r = planoAfetados(pasta);
      assert.equal(r.status, 0, r.stderr);
      assert.match(
        r.stdout,
        new RegExp(`^node: \\.claude/hooks/phati-executor-caminhos\\.test\\.js \\.claude/hooks/${wrapper}\\.test\\.js$`, 'm'),
        wrapper,
      );
    } finally {
      fs.rmSync(pasta, { recursive: true, force: true });
    }
  }
});

test('afetados: script shell do turbo tem mapa para scripts/turbo.test.js', () => {
  const base = { 'scripts/turbo/tipos.sh': '#!/usr/bin/env bash\necho base\n', 'scripts/turbo.test.js': '// base\n' };
  const pasta = repoAfetados(base, { 'scripts/turbo/tipos.sh': '#!/usr/bin/env bash\necho mudou\n' });
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 0, r.stderr);
    const linha = r.stdout.split('\n').find((l) => l.startsWith('node: '));
    assert.ok(linha.includes('scripts/turbo.test.js'), linha);
    assert.ok(linha.includes('scripts/turbo/tipos-rust.test.js'), linha);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados: settings tem mapa para os cinco gates e o adaptador Hermes', () => {
  const base = {
    '.claude/settings.json': '{}\n',
    '.claude/hooks/adaptador-hermes.test.js': '// base\n',
    '.claude/hooks/analise-antes-gate.test.js': '// base\n',
    '.claude/hooks/autorizacao-gate.test.js': '// base\n',
    '.claude/hooks/pstack-gate.test.js': '// base\n',
    '.claude/hooks/regra-negada-explicada.test.js': '// base\n',
  };
  const pasta = repoAfetados(base, { '.claude/settings.json': '{"mudou":true}\n' });
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^node: \.claude\/hooks\/adaptador-hermes\.test\.js \.claude\/hooks\/analise-antes-gate\.test\.js \.claude\/hooks\/autorizacao-gate\.test\.js \.claude\/hooks\/pstack-gate\.test\.js \.claude\/hooks\/regra-negada-explicada\.test\.js$/m);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});


const script = (...linhas) => `${linhas.join('\n')}\n`;
const FAKE_PYTEST = script('#!/usr/bin/env bash', 'printf "pytest PHATI_TESTES_LOCAL=%s %s\\n" "${PHATI_TESTES_LOCAL:-}" "$*" >>"$FAKE_LOG"', 'printf "pytest_args=%s\\n" "$#" >>"$FAKE_LOG"', 'exit "${FAKE_SAIDA_PYTEST:-0}"');
const FAKE_NAVEGADOR = script('#!/usr/bin/env bash', 'printf "navegador %s\\n" "$*" >>"$FAKE_LOG"', 'exit "${FAKE_SAIDA_NAVEGADOR:-0}"');
const FAKE_NPM = script('#!/usr/bin/env bash', 'printf "npm %s\\n" "$*" >>"$FAKE_LOG"', 'exit "${FAKE_SAIDA_TIPOS:-0}"');
const FAKE_TESTE_NODE = script("require('node:fs').appendFileSync(process.env.FAKE_LOG, 'node mapa.test.js\\n');");

const BASE_EXEC = {
  ...BASE_PAR,
  'servidor/projeto/static/projeto/mapa.test.js': FAKE_TESTE_NODE,
  'scripts/turbo/testes-python.sh': FAKE_PYTEST,
  'scripts/turbo/testes-navegador.sh': FAKE_NAVEGADOR,
};

function ambienteExecucao() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'afetados-exec-'));
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'npm'), FAKE_NPM, { mode: 0o755 });
  return { tmp, bin, log: path.join(tmp, 'log.txt') };
}

function executarAfetados(pasta, ambiente, falhas = {}) {
  // NODE_TEST_CONTEXT vem do runner que executa este teste: sem tirá-la, o `node --test` filho pula os arquivos (medido).
  const { PHATI_AFETADOS_PLANO, PHATI_TESTES_LOCAL, NODE_TEST_CONTEXT, ...resto } = process.env;
  return spawnSync('bash', ['scripts/turbo/testes-afetados.sh'], {
    cwd: pasta, encoding: 'utf8',
    env: { ...resto, PHATI_BASE: 'HEAD', PATH: `${ambiente.bin}:${process.env.PATH}`, FAKE_LOG: ambiente.log, ...falhas },
  });
}

const linhasLog = (ambiente) => (fs.existsSync(ambiente.log) ? fs.readFileSync(ambiente.log, 'utf8').split('\n').filter(Boolean) : []);

test('afetados execução: cada executor recebe o próprio alvo, pytest com PHATI_TESTES_LOCAL=1, tipos roda, e tudo verde sai 0', () => {
  const pasta = repoAfetados(BASE_EXEC, { 'servidor/app/modulo.py': 'x = 2\n', 'servidor/projeto/static/projeto/mapa.js': '// mudou\n', 'navegador/tela.spec.js': '// mudou\n' });
  const ambiente = ambienteExecucao();
  try {
    const r = executarAfetados(pasta, ambiente);
    assert.equal(r.status, 0, r.stderr);
    const linhas = linhasLog(ambiente);
    assert.ok(linhas.includes('pytest PHATI_TESTES_LOCAL=1 app/testes/test_modulo.py'), linhas.join(' | '));
    assert.ok(linhas.includes('navegador navegador/tela.spec.js'), linhas.join(' | '));
    assert.ok(linhas.includes('node mapa.test.js'), `${linhas.join(' | ')}\n${r.stdout}\n${r.stderr}`);
    assert.ok(linhas.includes('npm run tipos'), linhas.join(' | '));
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

test('afetados execução: falha do pytest continua no status final mesmo com os demais executores verdes', () => {
  const pasta = repoAfetados(BASE_EXEC, { 'servidor/app/modulo.py': 'x = 2\n', 'servidor/projeto/static/projeto/mapa.js': '// mudou\n', 'navegador/tela.spec.js': '// mudou\n' });
  const ambiente = ambienteExecucao();
  try {
    const r = executarAfetados(pasta, ambiente, { FAKE_SAIDA_PYTEST: '3' });
    assert.equal(r.status, 3, `status final deveria ser a falha do pytest: ${r.stderr}`);
    const linhas = linhasLog(ambiente);
    assert.ok(linhas.some((l) => l.startsWith('navegador ')), 'o navegador deveria rodar depois da falha do pytest');
    assert.ok(linhas.includes('npm run tipos'), 'os tipos deveriam rodar depois da falha do pytest');
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

test('afetados execução: rodada sem alvo não roda (só Python não chama node nem navegador; só spec não chama pytest nem tipos)', () => {
  const pastaPy = repoAfetados(BASE_EXEC, { 'servidor/app/modulo.py': 'x = 2\n' });
  const ambientePy = ambienteExecucao();
  try {
    const r = executarAfetados(pastaPy, ambientePy);
    assert.equal(r.status, 0, r.stderr);
    const linhas = linhasLog(ambientePy);
    assert.ok(linhas.includes('npm run tipos'));
    assert.ok(!linhas.some((l) => l.startsWith('navegador') || l.startsWith('node ')), linhas.join(' | '));
  } finally {
    fs.rmSync(pastaPy, { recursive: true, force: true });
    fs.rmSync(ambientePy.tmp, { recursive: true, force: true });
  }
  const pastaSpec = repoAfetados(BASE_EXEC, { 'navegador/tela.spec.js': '// mudou\n' });
  const ambienteSpec = ambienteExecucao();
  try {
    const r = executarAfetados(pastaSpec, ambienteSpec);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(linhasLog(ambienteSpec), ['navegador navegador/tela.spec.js']);
  } finally {
    fs.rmSync(pastaSpec, { recursive: true, force: true });
    fs.rmSync(ambienteSpec.tmp, { recursive: true, force: true });
  }
});

// Execução dos ramos do front (svelte-check e vitest em web/) e do harness Rust: executáveis falsos no commit da base.
const FAKE_SVELTE_CHECK = script('#!/usr/bin/env bash', 'printf "svelte-check %s cwd=%s\\n" "$*" "$(basename "$PWD")" >>"$FAKE_LOG"', 'exit "${FAKE_SAIDA_SVELTE:-0}"');
const FAKE_VITEST = script('#!/usr/bin/env bash', 'printf "vitest %s cwd=%s\\n" "$*" "$(basename "$PWD")" >>"$FAKE_LOG"', 'exit "${FAKE_SAIDA_VITEST:-0}"');
const FAKE_HARNESS_RUST = script('#!/usr/bin/env bash', 'printf "navegador-rust %s\\n" "$*" >>"$FAKE_LOG"', 'exit "${FAKE_SAIDA_NAVEGADOR_RUST:-0}"');
// Função, não constante: BASE_WEB é definida mais abaixo no arquivo e ainda não existe nesta linha.
const baseWebExec = () => ({
  ...BASE_WEB,
  'web/node_modules/.bin/svelte-check': FAKE_SVELTE_CHECK,
  'web/node_modules/.bin/vitest': FAKE_VITEST,
  'scripts/turbo/testes-navegador-rust.sh': FAKE_HARNESS_RUST,
});
const ALTERACOES_WEB_RUST = { 'web/src/lib/Mapa.svelte': '<p>mudou</p>\n', 'navegador/rust-mapa.spec.js': '// mudou\n' };

test('afetados execução web e rust: svelte-check e vitest rodam em web/ com alvo relativo, e o harness Rust recebe o spec', () => {
  const pasta = repoAfetados(baseWebExec(), ALTERACOES_WEB_RUST);
  const ambiente = ambienteExecucao();
  try {
    const r = executarAfetados(pasta, ambiente);
    assert.equal(r.status, 0, r.stderr);
    const linhas = linhasLog(ambiente);
    assert.ok(linhas.includes('navegador-rust navegador/rust-mapa.spec.js'), linhas.join(' | '));
    assert.ok(linhas.includes('svelte-check --tsconfig ./tsconfig.json cwd=web'), linhas.join(' | '));
    assert.ok(linhas.includes('vitest run src/lib/Mapa.test.ts cwd=web'), linhas.join(' | '));
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

test('afetados execução: falha do harness Rust sai com o rc dele e o svelte-check e o vitest continuam', () => {
  const pasta = repoAfetados(baseWebExec(), ALTERACOES_WEB_RUST);
  const ambiente = ambienteExecucao();
  try {
    const r = executarAfetados(pasta, ambiente, { FAKE_SAIDA_NAVEGADOR_RUST: '5' });
    assert.equal(r.status, 5, `status final deveria ser a falha do harness Rust: ${r.stderr}`);
    const linhas = linhasLog(ambiente);
    assert.ok(linhas.some((l) => l.startsWith('svelte-check ')), 'o svelte-check deveria rodar depois da falha Rust');
    assert.ok(linhas.some((l) => l.startsWith('vitest ')), 'o vitest deveria rodar depois da falha Rust');
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

test('afetados execução: falha do vitest sai com o rc dele (rc não zero não vira sucesso)', () => {
  const pasta = repoAfetados(baseWebExec(), ALTERACOES_WEB_RUST);
  const ambiente = ambienteExecucao();
  try {
    const r = executarAfetados(pasta, ambiente, { FAKE_SAIDA_VITEST: '4' });
    assert.equal(r.status, 4, `status final deveria ser a falha do vitest: ${r.stderr}`);
    assert.ok(linhasLog(ambiente).includes('navegador-rust navegador/rust-mapa.spec.js'), 'o harness Rust deveria ter rodado');
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

test('testes-navegador.sh sem alvo recusa antes do Docker (a trava nega a suíte completa)', () => {
  const { CI, PHATI_SUITE_LOCAL, PHATI_SUITE_ALVO, ...resto } = process.env;
  const r = spawnSync('bash', [path.join(RAIZ, 'scripts', 'turbo', 'testes-navegador.sh')], { cwd: RAIZ, encoding: 'utf8', env: resto, timeout: 60000 });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /Suíte completa local negada/);
});

test('turbo.json repassa ao runner toda PHATI_TESTES_* que o limites.js lê', () => {
  const tarefa = JSON.parse(fs.readFileSync(path.join(RAIZ, 'turbo.json'), 'utf8')).tasks['testes:python'];
  const lidas = new Set(fs.readFileSync(path.join(RAIZ, 'scripts', 'turbo', 'limites.js'), 'utf8').match(/PHATI_TESTES_[A-Z_]+/g));
  assert.ok(lidas.size >= 3, 'o limites.js deveria ler ao menos as três sobrescritas');
  for (const nome of lidas) {
    assert.ok(tarefa.env.includes(nome), `${nome} não está no env de testes:python do turbo.json (não entraria na chave de cache)`);
  }
});

test('turbo.json repassa PHATI_CARGO à tarefa de tipos Rust', () => {
  const tarefa = JSON.parse(fs.readFileSync(path.join(RAIZ, 'turbo.json'), 'utf8')).tasks.tipos;
  assert.ok(tarefa.env.includes('PHATI_CARGO'), 'tipos sem PHATI_CARGO no env do turbo.json');
});

// ---- Rust no que mudou (spec 019, T1.9): cargo falso com o metadata do workspace num arquivo e log das chamadas. ----

// `targets` é o que o cargo metadata devolve: o doctest só roda onde há alvo de biblioteca (lib, rlib, dylib, proc-macro).
const ALVO_LIB = [{ kind: ['lib'], crate_types: ['lib'], name: 'x' }];
const METADATA_RUST = JSON.stringify({
  packages: [
    { name: 'dominio', manifest_path: '/x/crates/dominio/Cargo.toml', dependencies: [], targets: ALVO_LIB },
    { name: 'app', manifest_path: '/x/crates/app/Cargo.toml', dependencies: [{ name: 'dominio' }], targets: ALVO_LIB },
    { name: 'outro', manifest_path: '/x/crates/outro/Cargo.toml', dependencies: [], targets: ALVO_LIB },
  ],
});
const FAKE_CARGO = script('#!/usr/bin/env bash', 'if [ "$1" = metadata ]; then cat "$FAKE_METADATA"; exit "${FAKE_SAIDA_METADATA:-0}"; fi', 'printf "cargo %s\\n" "$*" >>"$FAKE_LOG"', 'exit "${FAKE_SAIDA_CARGO:-0}"');
const BASE_RUST = {
  ...BASE_PAR,
  'crates/dominio/Cargo.toml': '[package]\n',
  'crates/dominio/src/lib.rs': 'pub fn x() {}\n#[cfg(test)]\nmod tests {}\n',
  'crates/app/Cargo.toml': '[package]\n',
  'crates/app/src/lib.rs': '#[cfg(test)]\nmod tests {}\n',
  'crates/app/tests/fluxo.rs': '#[test]\nfn fluxo() {}\n',
  'crates/outro/Cargo.toml': '[package]\n',
  'crates/outro/src/lib.rs': '#[cfg(test)]\nmod tests {}\n',
};

function ambienteRust(metadata = METADATA_RUST) {
  const ambiente = ambienteExecucao();
  const meta = path.join(ambiente.tmp, 'metadata.json');
  fs.writeFileSync(meta, metadata);
  fs.writeFileSync(path.join(ambiente.bin, 'cargo'), FAKE_CARGO, { mode: 0o755 });
  return { ...ambiente, meta };
}

function planoRust(pasta, ambiente) {
  return spawnSync('bash', ['scripts/turbo/testes-afetados.sh'], {
    cwd: pasta, encoding: 'utf8',
    env: { ...process.env, PHATI_BASE: 'HEAD', PHATI_AFETADOS_PLANO: '1', PHATI_CARGO: path.join(ambiente.bin, 'cargo'), PATH: `${ambiente.bin}:${process.env.PATH}`, FAKE_LOG: ambiente.log, FAKE_METADATA: ambiente.meta },
  });
}

test('afetados rust: sem PHATI_CARGO usa fallback em $HOME/.cargo/bin/cargo', () => {
  const pasta = repoAfetados(BASE_RUST, { 'crates/dominio/src/lib.rs': 'pub fn y() {}\n#[cfg(test)]\nmod tests {}\n' });
  const ambiente = ambienteRust();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cargo-home-'));
  try {
    fs.mkdirSync(path.join(home, '.cargo', 'bin'), { recursive: true });
    fs.copyFileSync(path.join(ambiente.bin, 'cargo'), path.join(home, '.cargo', 'bin', 'cargo'));
    fs.chmodSync(path.join(home, '.cargo', 'bin', 'cargo'), 0o755);
    const { PHATI_CARGO, ...semCargo } = process.env;
    const r = spawnSync('bash', ['scripts/turbo/testes-afetados.sh'], {
      cwd: pasta, encoding: 'utf8',
      env: {
        ...semCargo,
        HOME: home,
        PHATI_BASE: 'HEAD',
        PHATI_AFETADOS_PLANO: '1',
        PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
        FAKE_LOG: ambiente.log,
        FAKE_METADATA: ambiente.meta,
      },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^rust: app dominio$/m);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('afetados rust: sem PHATI_CARGO usa cargo encontrado no PATH', () => {
  const pasta = repoAfetados(BASE_RUST, { 'crates/dominio/src/lib.rs': 'pub fn y() {}\n#[cfg(test)]\nmod tests {}\n' });
  const ambiente = ambienteRust();
  try {
    const { PHATI_CARGO, ...semCargo } = process.env;
    const r = spawnSync('bash', ['scripts/turbo/testes-afetados.sh'], {
      cwd: pasta, encoding: 'utf8',
      env: { ...semCargo, PHATI_BASE: 'HEAD', PHATI_AFETADOS_PLANO: '1', PATH: `${ambiente.bin}:${process.env.PATH}`, FAKE_LOG: ambiente.log, FAKE_METADATA: ambiente.meta },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^rust: app dominio$/m);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

function executarRust(pasta, ambiente, falhas = {}) {
  return executarAfetados(pasta, ambiente, { PHATI_CARGO: path.join(ambiente.bin, 'cargo'), FAKE_METADATA: ambiente.meta, ...falhas });
}

test('afetados rust: .rs em dominio escolhe dominio e o dependente app pelo cargo metadata', () => {
  const pasta = repoAfetados(BASE_RUST, { 'crates/dominio/src/lib.rs': 'pub fn y() {}\n#[cfg(test)]\nmod tests {}\n' });
  const ambiente = ambienteRust();
  try {
    const r = planoRust(pasta, ambiente);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^rust: app dominio$/m);
    assert.match(r.stdout, /^tipos: sim$/m);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

test('afetados rust: .rs sem #[cfg(test)] e sem tests/ no crate é recusado (rc 2), sem chamar cargo', () => {
  const pasta = repoAfetados(BASE_RUST, { 'crates/dominio/src/novo.rs': 'pub fn z() {}\n' });
  const ambiente = ambienteRust();
  try {
    const r = planoRust(pasta, ambiente);
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /sem par ou mapa para: crates\/dominio\/src\/novo\.rs/);
    assert.deepEqual(linhasLog(ambiente), []);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

test('afetados rust: .rs sem cfg(test) passa quando o crate tem tests/, e .rs dentro de tests/ conta como teste', () => {
  const pasta = repoAfetados(BASE_RUST, { 'crates/app/src/nova.rs': 'pub fn n() {}\n', 'crates/outro/tests/novo.rs': '#[test]\nfn n() {}\n' });
  const ambiente = ambienteRust();
  try {
    const r = planoRust(pasta, ambiente);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^rust: app outro$/m);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

test('afetados rust: crate alterado sem pacote no workspace recusa com rc 2', () => {
  const pasta = repoAfetados(BASE_RUST, { 'crates/fantasma/src/lib.rs': '#[cfg(test)]\nmod tests {}\n' });
  const ambiente = ambienteRust();
  try {
    const r = executarRust(pasta, ambiente);
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /crate alterado sem pacote no workspace: fantasma/);
    assert.ok(!linhasLog(ambiente).some((l) => l.includes('nextest')));
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

test('afetados rust: crate apagado com a raiz do Cargo alterada não recusa e roda os pacotes que sobram', () => {
  const pasta = repoAfetados({ ...BASE_RUST, 'Cargo.lock': '# base\n', 'crates/removido/Cargo.toml': '[package]\n', 'crates/removido/src/lib.rs': 'pub fn r() {}\n' }, { 'Cargo.lock': '# mudou\n' });
  fs.rmSync(path.join(pasta, 'crates', 'removido'), { recursive: true, force: true });
  const ambiente = ambienteRust();
  try {
    const r = planoRust(pasta, ambiente);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /sem pacote no workspace/);
    assert.match(r.stdout, /^rust: .*app.*dominio/m);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

test('afetados rust: crate fantasma (nunca existiu) com raiz do Cargo alterada continua recusado', () => {
  const pasta = repoAfetados(BASE_RUST, { 'Cargo.lock': '# mudou\n', 'crates/fantasma/src/lib.rs': '#[cfg(test)]\nmod tests {}\n' });
  const ambiente = ambienteRust();
  try {
    const r = executarRust(pasta, ambiente);
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /crate alterado sem pacote no workspace: fantasma/);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

test('afetados rust: crate real junto com crate fantasma recusa antes de rodar qualquer crate', () => {
  const pasta = repoAfetados(BASE_RUST, {
    'crates/dominio/src/lib.rs': 'pub fn y() {}\n#[cfg(test)]\nmod tests {}\n',
    'crates/fantasma/src/lib.rs': '#[cfg(test)]\nmod tests {}\n',
  });
  const ambiente = ambienteRust();
  try {
    const r = executarRust(pasta, ambiente);
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /crate alterado sem pacote no workspace: fantasma/);
    assert.ok(!linhasLog(ambiente).some((l) => l.includes('nextest')));
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

test('afetados rust: falha do cargo metadata recusa com rc 2 e não roda nextest', () => {
  const pasta = repoAfetados(BASE_RUST, { 'crates/dominio/src/lib.rs': 'pub fn y() {}\n#[cfg(test)]\nmod tests {}\n' });
  const ambiente = ambienteRust();
  try {
    const r = executarRust(pasta, ambiente, { FAKE_SAIDA_METADATA: '1' });
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /cargo metadata falhou/);
    assert.ok(!linhasLog(ambiente).some((l) => l.includes('nextest')));
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

test('afetados rust execução: .rs em dominio roda nextest e doctest de dominio e app, clippy uma vez, e tipos', () => {
  const pasta = repoAfetados(BASE_RUST, { 'crates/dominio/src/lib.rs': 'pub fn y() {}\n#[cfg(test)]\nmod tests {}\n' });
  const ambiente = ambienteRust();
  try {
    const r = executarRust(pasta, ambiente);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    const linhas = linhasLog(ambiente);
    for (const esperada of ['cargo nextest run -p dominio', 'cargo nextest run -p app', 'cargo test --doc -p dominio', 'cargo test --doc -p app', 'npm run tipos']) {
      assert.ok(linhas.includes(esperada), `${esperada} ausente em: ${linhas.join(' | ')}`);
    }
    assert.equal(linhas.filter((l) => l === 'cargo clippy --all-targets -- -D warnings').length, 1, linhas.join(' | '));
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

test('afetados rust execução: falha do nextest sai com o rc e o clippy ainda roda', () => {
  const pasta = repoAfetados(BASE_RUST, { 'crates/dominio/src/lib.rs': 'pub fn y() {}\n#[cfg(test)]\nmod tests {}\n' });
  const ambiente = ambienteRust();
  try {
    const r = executarRust(pasta, ambiente, { FAKE_SAIDA_CARGO: '101' });
    assert.equal(r.status, 101, r.stderr);
    assert.ok(linhasLog(ambiente).includes('cargo clippy --all-targets -- -D warnings'));
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

test('afetados rust execução: sem .rs alterado o cargo não é chamado', () => {
  const pasta = repoAfetados({ ...BASE_EXEC, ...BASE_RUST }, { 'servidor/app/modulo.py': 'x = 2\n' });
  const ambiente = ambienteRust();
  try {
    const r = executarRust(pasta, ambiente);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!linhasLog(ambiente).some((l) => l.startsWith('cargo ')), linhasLog(ambiente).join(' | '));
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

test('afetados rust: Cargo.toml da raiz (workspace) escolhe todos os pacotes; Cargo.toml de crate escolhe o crate e os dependentes', () => {
  const pasta = repoAfetados(BASE_RUST, { 'Cargo.toml': '[workspace]\nresolver = "3"\nmembers = ["crates/*"]\n' });
  const ambiente = ambienteRust();
  try {
    const r = planoRust(pasta, ambiente);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^rust: app dominio outro$/m);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
  const pasta2 = repoAfetados(BASE_RUST, { 'crates/dominio/Cargo.toml': '[package]\nname = "dominio"\n' });
  const ambiente2 = ambienteRust();
  try {
    const r = planoRust(pasta2, ambiente2);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^rust: app dominio$/m);
  } finally {
    fs.rmSync(pasta2, { recursive: true, force: true });
    fs.rmSync(ambiente2.tmp, { recursive: true, force: true });
  }
});

test('afetados: .sh de scripts/turbo com teste irmão vai ao irmão, sem puxar o teste do Turborepo', () => {
  const pasta = repoAfetados(BASE_PAR, { 'scripts/turbo/cobertura-rust.sh': '#!/usr/bin/env bash\n', 'scripts/turbo/cobertura-rust.test.js': '// x\n' });
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^node: scripts\/turbo\/cobertura-rust\.test\.js$/m);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados: .sh de scripts/turbo sem teste irmão recusa (exit 2), como antes', () => {
  const pasta = repoAfetados(BASE_PAR, { 'scripts/turbo/limites.sh': '#!/usr/bin/env bash\n' });
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /sem par ou mapa para: scripts\/turbo\/limites\.sh/);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados: configs do runner usam o teste que as valida', () => {
  for (const nome of ['turbo.json', '.gitignore', 'package.json', '.sonarcloud.properties']) {
    const pasta = repoAfetados({ ...BASE_PAR, 'scripts/turbo.test.js': '// base\n' }, { [nome]: '{}\n' });
    try {
      fs.copyFileSync(path.join(RAIZ, 'scripts', 'turbo.test.js'), path.join(pasta, 'scripts', 'turbo.test.js'));
      const r = planoAfetados(pasta);
      assert.equal(r.status, 0, `${nome}: ${r.stderr}`);
      assert.match(r.stdout, /^node: scripts\/turbo\.test\.js$/m);
    } finally {
      fs.rmSync(pasta, { recursive: true, force: true });
    }
  }
});

const BASE_IMPLANTACAO = {
  'scripts/implantar.sh': '#!/usr/bin/env bash\n',
  'scripts/implantacao.test.js': '// base\n',
  'scripts/banco-ativo-destino.test.js': '// base\n',
  'scripts/implantar-comando-forcado.test.js': '// base\n',
  'scripts/estado-implantacao.sh': '#!/usr/bin/env bash\n',
  'scripts/estado-implantacao.test.js': '// base\n',
  'scripts/infra-rust.test.js': '// base\n',
  'scripts/nginx-rust.test.js': '// base\n',
  'scripts/revisao-pr-workflow.test.js': '// base\n',
  'scripts/ensaio-restauracao.test.js': '// base\n',
};

test('afetados: estado-implantacao.sh vai ao próprio teste; scripts e infra da pilha Rust acionam os testes certos', () => {
  const casos = [
    { arq: 'scripts/estado-implantacao.sh', esperado: /^node: scripts\/estado-implantacao\.test\.js$/m },
    { arq: 'scripts/ensaio-restauracao.sh', esperado: /^node: scripts\/ensaio-restauracao\.test\.js$/m },
    { arq: 'scripts/restaurar.sh', esperado: /^node: scripts\/banco-ativo-destino\.test\.js scripts\/ensaio-restauracao\.test\.js scripts\/implantacao\.test\.js scripts\/implantar-comando-forcado\.test\.js$/m },
    { arq: 'scripts/implantar.sh', esperado: /^node: scripts\/banco-ativo-destino\.test\.js scripts\/ensaio-restauracao\.test\.js scripts\/implantacao\.test\.js scripts\/implantar-comando-forcado\.test\.js$/m },
    { arq: 'infra/rust/compose.yaml', esperado: /^node: scripts\/implantacao\.test\.js scripts\/infra-rust\.test\.js$/m },
    { arq: 'infra/rust/nginx/default.conf', esperado: /^node: scripts\/implantacao\.test\.js scripts\/infra-rust\.test\.js scripts\/nginx-rust\.test\.js$/m },
    { arq: '.github/workflows/implantar-rust.yml', esperado: /^node: scripts\/implantacao\.test\.js$/m },
    { arq: '.github/workflows/pr-code-review.yml', esperado: /^node: scripts\/revisao-pr-workflow\.test\.js$/m },
  ];
  for (const { arq, esperado } of casos) {
    const pasta = repoAfetados(BASE_IMPLANTACAO, { [arq]: 'mudou\n' });
    try {
      const r = planoAfetados(pasta);
      assert.equal(r.status, 0, `${arq}: ${r.stderr}`);
      assert.match(r.stdout, esperado, `${arq}:\n${r.stdout}`);
    } finally {
      fs.rmSync(pasta, { recursive: true, force: true });
    }
  }
});

test('afetados: script/infra/workflow novo sem o teste obrigatório recusa (exit 2)', () => {
  const casos = [
    { base: { 'scripts/implantar.sh': '#!/usr/bin/env bash\n' }, arq: 'scripts/implantar.sh', falta: 'scripts/implantacao.test.js' },
    { base: { 'scripts/implantar.sh': '#!/usr/bin/env bash\n', 'scripts/implantacao.test.js': '// base\n', 'scripts/implantar-comando-forcado.test.js': '// base\n' }, arq: 'scripts/implantar.sh', falta: 'scripts/banco-ativo-destino.test.js' },
    { base: { 'scripts/estado-implantacao.sh': '#!/usr/bin/env bash\n' }, arq: 'scripts/estado-implantacao.sh', falta: 'scripts/estado-implantacao.test.js' },
    { base: { 'scripts/ensaio-restauracao.sh': '#!/usr/bin/env bash\n' }, arq: 'scripts/ensaio-restauracao.sh', falta: 'scripts/ensaio-restauracao.test.js' },
    { base: { 'scripts/implantacao.test.js': '// base\n', 'scripts/banco-ativo-destino.test.js': '// base\n', 'scripts/implantar-comando-forcado.test.js': '// base\n' }, arq: 'scripts/restaurar.sh', falta: 'scripts/ensaio-restauracao.test.js' },
    { base: { 'scripts/implantacao.test.js': '// base\n' }, arq: 'infra/rust/compose.yaml', falta: 'scripts/infra-rust.test.js' },
    { base: { 'scripts/infra-rust.test.js': '// base\n' }, arq: 'infra/rust/compose.yaml', falta: 'scripts/implantacao.test.js' },
    { base: { 'scripts/implantacao.test.js': '// base\n' }, arq: 'infra/rust/nginx/default.conf', falta: 'scripts/nginx-rust.test.js' },
    { base: {}, arq: '.github/workflows/implantar-rust.yml', falta: 'scripts/implantacao.test.js' },
    { base: {}, arq: '.github/workflows/pr-code-review.yml', falta: 'scripts/revisao-pr-workflow.test.js' },
  ];
  for (const { base, arq, falta } of casos) {
    const pasta = repoAfetados(base, { [arq]: 'mudou\n' });
    try {
      const r = planoAfetados(pasta);
      assert.equal(r.status, 2, `${arq} sem ${falta}: ${r.stdout}`);
      assert.match(r.stderr, new RegExp(`sem par ou mapa para: .*${arq.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    } finally {
      fs.rmSync(pasta, { recursive: true, force: true });
    }
  }
});

// Revisão (spec 019): a config do cargo (.cargo/audit.toml, .cargo/config) muda o que o cargo check e o clippy leem, então entra nos inputs de tipos.
test('tipos tem .cargo/** nos inputs (a config do cargo muda o resultado do cargo check)', () => {
  const inputs = [].concat(turbo.tasks.tipos.inputs);
  assert.ok(inputs.includes('$TURBO_ROOT$/.cargo/**'), 'tipos sem .cargo/** nos inputs');
  const semCargo = inputs.filter((i) => i !== '$TURBO_ROOT$/.cargo/**');
  assert.equal(semCargo.includes('$TURBO_ROOT$/.cargo/**'), false, 'a checagem deveria pegar a ausência de .cargo/**');
});

// ---- Rust: migração, seed e pgbouncer.ini vão ao crate banco; crate sem src/lib.rs não roda doctest. ----

const METADATA_BANCO = JSON.stringify({
  packages: [
    { name: 'dominio', manifest_path: '/x/crates/dominio/Cargo.toml', dependencies: [], targets: ALVO_LIB },
    { name: 'banco', manifest_path: '/x/crates/banco/Cargo.toml', dependencies: [{ name: 'dominio' }], targets: ALVO_LIB },
    { name: 'web', manifest_path: '/x/crates/web/Cargo.toml', dependencies: [], targets: [{ kind: ['bin'], crate_types: ['bin'], name: 'web' }] },
  ],
});
const BASE_BANCO = {
  ...BASE_PAR,
  'crates/dominio/Cargo.toml': '[package]\n',
  'crates/dominio/src/lib.rs': 'pub fn x() {}\n',
  'crates/banco/Cargo.toml': '[package]\n',
  'crates/banco/src/lib.rs': 'pub fn b() {}\n',
  'crates/banco/migrations/0001_base.sql': '-- base\n',
  'crates/banco/seed/sintetico.sql': '-- base\n',
  'infra/rust/pgbouncer.ini': '; base\n',
  'crates/web/Cargo.toml': '[package]\n',
  'crates/web/src/main.rs': 'fn main() {}\n',
};

test('afetados rust: migração SQL do banco escolhe só o pacote banco, sem tipos', () => {
  const pasta = repoAfetados(BASE_BANCO, { 'crates/banco/migrations/0001_base.sql': '-- mudou\n' });
  const ambiente = ambienteRust(METADATA_BANCO);
  try {
    const r = planoRust(pasta, ambiente);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^rust: banco$/m);
    assert.match(r.stdout, /^tipos: nao$/m);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

test('afetados rust: lista de dado embutida (src/*.txt, include_str!) escolhe o crate dono, sem recusa', () => {
  const pasta = repoAfetados(BASE_BANCO, { 'crates/web/src/senhas_comuns.txt': 'senha\n' });
  const ambiente = ambienteRust(METADATA_BANCO);
  try {
    const r = planoRust(pasta, ambiente);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^rust: web$/m);
    assert.doesNotMatch(r.stderr, /sem par ou mapa/);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

test('afetados rust: seed SQL e pgbouncer.ini escolhem o pacote banco', () => {
  for (const arquivo of ['crates/banco/seed/sintetico.sql', 'infra/rust/pgbouncer.ini']) {
    const pasta = repoAfetados(BASE_BANCO, { [arquivo]: 'mudou\n' });
    const ambiente = ambienteRust(METADATA_BANCO);
    try {
      const r = planoRust(pasta, ambiente);
      assert.equal(r.status, 0, `${arquivo}: ${r.stderr}`);
      assert.match(r.stdout, /^rust: banco$/m, arquivo);
    } finally {
      fs.rmSync(pasta, { recursive: true, force: true });
      fs.rmSync(ambiente.tmp, { recursive: true, force: true });
    }
  }
});

test('afetados rust execução: migração do banco roda nextest, doctest (banco tem lib.rs) e clippy, sem tipos', () => {
  const pasta = repoAfetados(BASE_BANCO, { 'crates/banco/migrations/0001_base.sql': '-- mudou\n' });
  const ambiente = ambienteRust(METADATA_BANCO);
  try {
    const r = executarRust(pasta, ambiente);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    const linhas = linhasLog(ambiente);
    assert.ok(linhas.includes('cargo nextest run -p banco'), linhas.join(' | '));
    assert.ok(linhas.includes('cargo test --doc -p banco'), linhas.join(' | '));
    assert.ok(linhas.includes('cargo clippy --all-targets -- -D warnings'), linhas.join(' | '));
    assert.ok(!linhas.includes('npm run tipos'), linhas.join(' | '));
    assert.ok(!linhas.some((l) => l.includes('-p dominio') || l.includes('-p web')), linhas.join(' | '));
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

// Regressão: ponte_mapa é só cdylib (sem alvo de lib); `cargo test --doc` sai com rc 101 ("no library targets found").
// Antes da correção o script chamava o doctest por causa do src/lib.rs; agora decide pelo alvo do cargo metadata.
test('afetados rust execução: crate só cdylib (sem alvo de lib) roda nextest e não roda doctest, rc 0', () => {
  const metadata = JSON.stringify({
    packages: [
      { name: 'dominio', manifest_path: '/x/crates/dominio/Cargo.toml', dependencies: [], targets: ALVO_LIB },
      { name: 'ponte_mapa', manifest_path: '/x/crates/ponte_mapa/Cargo.toml', dependencies: [], targets: [{ kind: ['cdylib'], crate_types: ['cdylib'], name: 'ponte_mapa' }] },
    ],
  });
  const pasta = repoAfetados({ ...BASE_PAR, 'crates/dominio/Cargo.toml': '[package]\n', 'crates/dominio/src/lib.rs': 'pub fn x() {}\n', 'crates/ponte_mapa/Cargo.toml': '[package]\n', 'crates/ponte_mapa/src/lib.rs': 'pub fn p() {}\n' }, { 'crates/ponte_mapa/src/lib.rs': 'pub fn p() {}\n#[cfg(test)]\nmod tests {}\n' });
  const ambiente = ambienteRust(metadata);
  try {
    const r = executarRust(pasta, ambiente);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    const linhas = linhasLog(ambiente);
    assert.ok(linhas.includes('cargo nextest run -p ponte_mapa'), linhas.join(' | '));
    assert.ok(!linhas.some((l) => l.startsWith('cargo test --doc')), linhas.join(' | '));
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

test('afetados rust execução: crate sem alvo de lib (só bin) roda nextest e não roda doctest', () => {
  const pasta = repoAfetados(BASE_BANCO, { 'crates/web/src/main.rs': '#[cfg(test)]\nfn main() {}\n' });
  const ambiente = ambienteRust(METADATA_BANCO);
  try {
    const r = executarRust(pasta, ambiente);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    const linhas = linhasLog(ambiente);
    assert.ok(linhas.includes('cargo nextest run -p web'), linhas.join(' | '));
    assert.ok(!linhas.some((l) => l.startsWith('cargo test --doc')), linhas.join(' | '));
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

// ---- Runner dos testes Rust de navegador (scripts/turbo/testes-navegador-rust.sh) e guarda do runner Django ----

const SCRIPT_NOVEGADOR_RUST = path.join(RAIZ, 'scripts', 'turbo', 'testes-navegador-rust.sh');
const SCRIPT_NOVEGADOR = path.join(RAIZ, 'scripts', 'turbo', 'testes-navegador.sh');

function ambienteNavegadorRust({ reusa = false, falhaUp = false, bancoTcpIndisponivel = false, manter = false, falhaCompilacao = false, montagemHost = false } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rust-nav-'));
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  const log = path.join(tmp, 'log.txt');
  const saudeOk = path.join(tmp, 'saude-ok');
  if (reusa) fs.writeFileSync(saudeOk, '1');
  const escrever = (nome, corpo) => {
    fs.writeFileSync(path.join(bin, nome), `#!/usr/bin/env bash\n${corpo}\n`, { mode: 0o755 });
  };
  escrever('cargo', 'printf \'cargo %s\\n\' "$*" >>"$FAKE_LOG"');
  escrever('wasm-bindgen', 'printf \'wasm-bindgen %s\\n\' "$*" >>"$FAKE_LOG"');
  escrever('curl', `if [ -f "$FAKE_SAUDE_OK" ]; then exit 0; fi; printf 'curl %s\\n' "$*" >>"$FAKE_LOG"; exit 1`);
  escrever('docker', [
    'printf \'docker %s\\n\' "$*" >>"$FAKE_LOG"',
    // Pilha reusada: o app mostra a montagem do target e a imagem (o runner confere antes de compilar).
    `if [ "$1" = inspect ]; then case "$*" in *Mounts*) printf '${montagemHost ? 'bind:/home/ubuntu/phati-dev/target' : 'volume:phati020-rust-target'}\\n';; *Config.Image*) printf '%s\\n' "$FAKE_IMAGEM";; *) printf 'true\\n';; esac; exit 0; fi`,
    `if [ "$1" = run ]; then ${falhaCompilacao ? 'exit 101' : 'exit 0'}; fi`,
    `if [[ " $* " == *" up -d "* ]]; then ${bancoTcpIndisponivel ? 'printf \"banco unhealthy: pg_isready TCP indisponivel\\n\" >&2; exit 1' : falhaUp ? 'exit 1' : 'touch \"$FAKE_SAUDE_OK\"'}; fi`,
    'exit 0',
  ].join('\n'));
  escrever('npx', 'printf \'npx %s url=%s alvo=%s\\n\' "$*" "${PHATI_URL_NAVEGADOR:-}" "${PHATI_ALVO_RUST:-}" >>"$FAKE_LOG"');
  // npm real faria `npm ci` e build do web/ dentro do teste (rede, minutos): o passo usa este substituto.
  escrever('npm', 'printf \'npm %s\\n\' "$*" >>"$FAKE_LOG"');
  return {
    tmp, log,
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      FAKE_LOG: log,
      FAKE_SAUDE_OK: saudeOk,
      FAKE_IMAGEM: 'rust:1.100-trixie@sha256:d8efef4176c256ac3b3a94cb964ce570e37906df5a818b4e8a0993a886b5932f',
      TMPDIR: tmp,
      PHATI_RUST_MANTER_PILHA: manter ? '1' : '0',
    },
  };
}

function executarNavegadorRust(args, ambiente) {
  return spawnSync('bash', [SCRIPT_NOVEGADOR_RUST, ...args], { cwd: RAIZ, encoding: 'utf8', env: ambiente.env, timeout: 30000 });
}

const logNavegadorRust = (ambiente) => (fs.existsSync(ambiente.log) ? fs.readFileSync(ambiente.log, 'utf8').split('\n').filter(Boolean) : []);

test('runner Rust de navegador: sem alvo e alvo inválido recusam sem subir nada', () => {
  const ambiente = ambienteNavegadorRust();
  try {
    const sem = executarNavegadorRust([], ambiente);
    assert.equal(sem.status, 2);
    assert.match(sem.stderr, /exija ao menos um alvo/);
    const invalido = executarNavegadorRust(['navegador/mapa.spec.js'], ambiente);
    assert.equal(invalido.status, 2);
    assert.match(invalido.stderr, /alvo inválido/);
    assert.deepEqual(logNavegadorRust(ambiente), []);
  } finally {
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

test('runner Rust de navegador: criação prepara banco/web, sobe a pilha, popula e limpa ao fim', () => {
  const ambiente = ambienteNavegadorRust();
  try {
    const r = executarNavegadorRust(['navegador/rust-mapa.spec.js'], ambiente);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    const linhas = logNavegadorRust(ambiente);
    // O build do web/ passa pelo npm substituto: nenhum npm de verdade roda no teste.
    assert.ok(linhas.includes('npm ci --ignore-scripts'), `npm ci deve ser o substituto: ${linhas.join(' | ')}`);
    assert.ok(linhas.includes('npm run build'), `build do web deve ser o substituto: ${linhas.join(' | ')}`);
    const compilacao = linhas.filter((l) => l.startsWith('docker run '));
    assert.equal(compilacao.length, 1, `compilação deve ser um docker run: ${linhas.join(' | ')}`);
    assert.ok(compilacao[0].includes('rust:1.100-trixie@sha256:d8efef4176c256ac3b3a94cb964ce570e37906df5a818b4e8a0993a886b5932f'), compilacao[0]);
    assert.ok(compilacao[0].includes('cargo build --locked -p banco -p web'), compilacao[0]);
    assert.ok(!/wasm|ponte_mapa/.test(compilacao[0]), `compilação sem passo wasm: ${compilacao[0]}`);
    assert.ok(compilacao[0].includes('apt-get install -y -qq --no-install-recommends libgdal-dev'), compilacao[0]);
    assert.ok(compilacao[0].includes('phati020-rust-target:/workspace/target'), 'alvo deve ser volume nomeado, não o target/ do host');
    assert.ok(!linhas.some((l) => l.startsWith('cargo ') || l.startsWith('wasm-bindgen ')), `não compila no host: ${linhas.join(' | ')}`);
    assert.ok(linhas.some((l) => l.startsWith('docker compose -p phati020-rust') && l.includes(' up -d')), linhas.join(' | '));
    const composeDev = path.join(RAIZ, 'infra', 'rust', 'compose.dev.yaml');
    assert.ok(linhas.some((l) => l.startsWith('docker compose -p phati020-rust') && l.includes(`-f ${composeDev}`)), `runner não usa compose.dev.yaml: ${linhas.join(' | ')}`);
    assert.ok(linhas.some((l) => l.includes(' exec ') && l.endsWith(' app target/debug/banco seed')), linhas.join(' | '));
    assert.ok(linhas.some((l) => l.startsWith('npx playwright test navegador/rust-mapa.spec.js') && l.includes('url=http://localhost:30001') && l.includes('alvo=1')), linhas.join(' | '));
    assert.ok(linhas.some((l) => l.startsWith('docker compose -p phati020-rust') && l.includes(' down ')), `limpeza ausente: ${linhas.join(' | ')}`);
  } finally {
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

test('runner Rust de navegador: delega a prontidão TCP ao healthcheck do banco no compose', () => {
  const ambiente = ambienteNavegadorRust();
  try {
    const r = executarNavegadorRust(['navegador/rust-mapa.spec.js'], ambiente);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    const linhas = logNavegadorRust(ambiente);
    assert.ok(linhas.some((l) => l.endsWith(' up -d --build')), linhas.join(' | '));
    assert.ok(!linhas.some((l) => l.includes('pg_isready -h 127.0.0.1')), `runner repete o healthcheck TCP: ${linhas.join(' | ')}`);
    const compose = fs.readFileSync(path.join(RAIZ, 'infra', 'rust', 'compose.dev.yaml'), 'utf8');
    assert.match(compose, /healthcheck:[\s\S]*?pg_isready -h 127\.0\.0\.1/);
    const dependenciaMigracao = /\n  migracao:\n(?:    .*\n)*?    depends_on:\n      banco: \{condition: service_healthy\}/;
    assert.match(compose, dependenciaMigracao);
    assert.doesNotMatch(compose.replace('banco: {condition: service_healthy}', 'banco: {condition: service_started}'), dependenciaMigracao);
  } finally {
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

test('runner Rust de navegador: falha de compilação na imagem trixie para antes de subir a pilha', () => {
  const ambiente = ambienteNavegadorRust({ falhaCompilacao: true });
  try {
    const r = executarNavegadorRust(['navegador/rust-mapa.spec.js'], ambiente);
    assert.notEqual(r.status, 0, `${r.stdout}\n${r.stderr}`);
    const linhas = logNavegadorRust(ambiente);
    assert.ok(linhas.some((l) => l.startsWith('docker run ')), linhas.join(' | '));
    assert.ok(!linhas.some((l) => l.includes(' up -d')), `subiu pilha após falha: ${linhas.join(' | ')}`);
    assert.ok(!linhas.some((l) => l.startsWith('npx ')), `rodou navegador após falha: ${linhas.join(' | ')}`);
  } finally {
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

test('runner Rust de navegador: reuso não sobe nem derruba a pilha, mas reconstrói app e reinicia app', () => {
  const ambiente = ambienteNavegadorRust({ reusa: true });
  try {
    const r = executarNavegadorRust(['navegador/rust-mapa-ui.spec.js'], ambiente);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    const linhas = logNavegadorRust(ambiente);
    assert.ok(linhas.some((l) => l.startsWith('docker run ') && l.includes('cargo build --locked -p banco -p web')), linhas.join(' | '));
    assert.ok(!linhas.some((l) => l.includes(' up -d')), linhas.join(' | '));
    assert.ok(!linhas.some((l) => l.includes(' down ')), linhas.join(' | '));
    assert.ok(linhas.some((l) => l.includes(' restart app')), linhas.join(' | '));
    assert.ok(!linhas.some((l) => l.includes('exec ') && l.includes('seed')), linhas.join(' | '));
  } finally {
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

test('runner Rust de navegador: pilha reusada com target do host (transição host → volume) para antes da compilação e não derruba a pilha', () => {
  const ambiente = ambienteNavegadorRust({ reusa: true, montagemHost: true });
  try {
    const r = executarNavegadorRust(['navegador/rust-mapa-ui.spec.js'], ambiente);
    assert.notEqual(r.status, 0, `${r.stdout}\n${r.stderr}`);
    assert.match(r.stderr, /pilha reusada incompatível/);
    assert.match(r.stderr, /docker compose -p phati020-rust .* down --remove-orphans --volumes/);
    const linhas = logNavegadorRust(ambiente);
    assert.ok(!linhas.some((l) => l.startsWith('docker run ')), `compilou com pilha incompatível: ${linhas.join(' | ')}`);
    assert.ok(!linhas.some((l) => l.includes(' down ')), `derrubou a pilha reusada: ${linhas.join(' | ')}`);
    assert.ok(!linhas.some((l) => l.startsWith('npx ')), 'rodou navegador com pilha incompatível');
  } finally {
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

test('runner Rust de navegador: banco sem prontidão TCP interrompe o up antes do seed e do Playwright', () => {
  const ambiente = ambienteNavegadorRust({ bancoTcpIndisponivel: true });
  try {
    const r = executarNavegadorRust(['navegador/rust-mapa.spec.js'], ambiente);
    assert.notEqual(r.status, 0, 'banco sem prontidão TCP deve reprovar o runner');
    assert.match(r.stderr, /banco unhealthy: pg_isready TCP indisponivel/);
    const linhas = logNavegadorRust(ambiente);
    assert.ok(linhas.some((l) => l.includes(' up -d --build')), linhas.join(' | '));
    assert.ok(linhas.some((l) => l.includes(' down ')), `trap não limpou após falha TCP: ${linhas.join(' | ')}`);
    assert.ok(!linhas.some((l) => l.includes(' exec ')), `executou seed com banco indisponível: ${linhas.join(' | ')}`);
  } finally {
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

test('runner Rust de navegador: falha parcial do up ainda limpa a pilha criada', () => {
  const ambiente = ambienteNavegadorRust({ falhaUp: true });
  try {
    const r = executarNavegadorRust(['navegador/rust-mapa.spec.js'], ambiente);
    assert.notEqual(r.status, 0, 'o up que falha deveria reprovar o runner');
    const linhas = logNavegadorRust(ambiente);
    assert.ok(linhas.some((l) => l.includes(' up -d')), linhas.join(' | '));
    assert.ok(linhas.some((l) => l.includes(' down ')), `trap não limpou após falha do up: ${linhas.join(' | ')}`);
    assert.ok(!linhas.some((l) => l.startsWith('npx ')), 'não deveria rodar Playwright depois do up falhar');
  } finally {
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

test('runner Rust de navegador: PHATI_RUST_MANTER_PILHA mantém a pilha criada', () => {
  const ambiente = ambienteNavegadorRust({ manter: true });
  try {
    const r = executarNavegadorRust(['navegador/rust-mapa.spec.js'], ambiente);
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    const linhas = logNavegadorRust(ambiente);
    assert.ok(linhas.some((l) => l.includes(' up -d')));
    assert.ok(!linhas.some((l) => l.includes(' down ')));
  } finally {
    fs.rmSync(ambiente.tmp, { recursive: true, force: true });
  }
});

test('runner Django recusa spec Rust antes de qualquer Docker', () => {
  const { CI, PHATI_SUITE_LOCAL, PHATI_SUITE_ALVO, ...resto } = process.env;
  const r = spawnSync('bash', [SCRIPT_NOVEGADOR, 'navegador/rust-mapa.spec.js'], { cwd: RAIZ, encoding: 'utf8', env: resto, timeout: 30000 });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /spec Rust exige o job local infra\/rust/);
});

// ---- Front SvelteKit (web/, T5.9.12): svelte-check e vitest do par alterado; sem par recusa (rc 2). ----

const BASE_WEB = {
  'web/src/lib/Mapa.svelte': '<p>base</p>\n',
  'web/src/lib/Mapa.test.ts': 'export {};\n',
  'web/package.json': '{}\n',
  'web/tests/configuracao.test.ts': 'export {};\n',
};

test('afetados web: componente .svelte com par alterado roda svelte-check e o vitest do par', () => {
  const pasta = repoAfetados(BASE_WEB, { 'web/src/lib/Mapa.svelte': '<p>mudou</p>\n' });
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^web: web\/src\/lib\/Mapa\.test\.ts$/m);
    assert.match(r.stdout, /^svelte-check: sim$/m);
    assert.match(r.stdout, /^node: $/m);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados web: .svelte sem teste irmão é recusado com rc 2 (nunca passa com zero testes)', () => {
  const pasta = repoAfetados({ 'web/src/lib/Sem.svelte': '<p>base</p>\n' }, { 'web/src/lib/Sem.svelte': '<p>mudou</p>\n' });
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /sem par ou mapa para: web\/src\/lib\/Sem\.svelte/);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados web: arquivo de front sem classificação segura (imagem) é recusado com rc 2', () => {
  const pasta = repoAfetados(BASE_WEB, { 'web/static/logo.png': 'binario\n' });
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /sem par ou mapa para: web\/static\/logo\.png/);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados web: package.json do web/ roda a suíte do web/ e o svelte-check', () => {
  const pasta = repoAfetados(BASE_WEB, { 'web/package.json': '{"x":1}\n' });
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^web: $/m);
    assert.match(r.stdout, /^web suíte: sim$/m);
    assert.match(r.stdout, /^svelte-check: sim$/m);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados web: spec do Playwright em web/tests ainda é recusado (runner vem com T5.9.14)', () => {
  const pasta = repoAfetados(BASE_WEB, { 'web/tests/configuracao.spec.ts': 'export {};\n' });
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 2, r.stdout);
    assert.match(r.stderr, /sem par ou mapa para: web\/tests\/configuracao\.spec\.ts/);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

// app.html (casca do build, com a CSP que o kit grava) aciona o svelte-check e o teste de CSP do build; .gitignore do web/ não exige teste.
test('afetados web: app.html alterado roda svelte-check e o teste de CSP do build', () => {
  const pasta = repoAfetados({ ...BASE_WEB, 'web/tests/csp.test.ts': 'export {};\n', 'web/src/app.html': '<html></html>\n' }, { 'web/src/app.html': '<html>mudou</html>\n' });
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^web: web\/tests\/csp\.test\.ts$/m);
    assert.match(r.stdout, /^svelte-check: sim$/m);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('afetados web: .gitignore do web/ não exige teste (rc 0, sem recusa)', () => {
  const pasta = repoAfetados(BASE_WEB, { 'web/.gitignore': 'node_modules\n' });
  try {
    const r = planoAfetados(pasta);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /sem par ou mapa para/);
    assert.match(r.stdout, /nada de código a testar/);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

// web/ (SvelteKit) não é workspace: o `tipos` da raiz chama o svelte-check do web/ por --prefix (T5.9.11).
test('npm run tipos da raiz inclui o svelte-check do web/', () => {
  assert.match(pacote.scripts.tipos, /npm --prefix web run tipos/, 'tipos da raiz sem o web/');
  const webPacote = lerJson(path.join('web', 'package.json'));
  assert.match(webPacote.scripts.tipos, /svelte-check/, 'tipos do web/ sem svelte-check');
});
