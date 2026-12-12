'use strict';
// Suíte do verificar-par-teste. Roda com: npm run testes:node -- --filter=@phati/githooks

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { verificar, parEsperado } = require('./verificar-par-teste.js');
const { registrar } = require('../scripts/revisao-pre-commit.js');

const SKILLS_TESTE = ['differential-review', 'insecure-defaults', 'sharp-edges', 'karpathy-guidelines'];

test('Python de app exige o par em testes/', () => {
  assert.equal(parEsperado('servidor/permissao/pode.py'), 'servidor/permissao/testes/test_pode.py');
  assert.equal(
    parEsperado('servidor/identidade/management/commands/criar_administrador_plataforma.py'),
    'servidor/identidade/testes/test_criar_administrador_plataforma.py',
  );
});

test('isentos da lista fixa não exigem par', () => {
  for (const c of [
    'servidor/permissao/__init__.py',
    'servidor/permissao/apps.py',
    'servidor/permissao/migrations/0001_inicial.py',
    'servidor/manage.py',
    'servidor/projeto/wsgi.py',
    'servidor/projeto/asgi.py',
    'servidor/permissao/testes/test_pode.py',
    'README.md',
  ]) {
    assert.equal(parEsperado(c), null, c);
  }
});

test('specs de navegador não exigem par; auxiliares, a config do Playwright e JS fora deles seguem exigindo', () => {
  assert.equal(parEsperado('navegador/inicio.spec.js'), null);
  assert.equal(parEsperado('playwright.config.js'), 'playwright.config.test.js');
  assert.equal(parEsperado('navegador/axe.js'), 'navegador/axe.test.js');
  assert.equal(parEsperado('navegador/apoio.js'), 'navegador/apoio.test.js');
  assert.equal(parEsperado('outro/navegador/x.spec.js'), 'outro/navegador/x.spec.test.js');
  assert.equal(parEsperado('playwright.config.mjs'), 'playwright.config.test.mjs');
});

test('terceiros embutidos ficam isentos; JS do produto no mesmo static continua exigindo o par', () => {
  const base = 'servidor/projeto/static/projeto';
  assert.equal(parEsperado(`${base}/terceiros/maplibre/maplibre-gl.mjs`), null);
  assert.equal(parEsperado(`${base}/terceiros/maplibre/maplibre-gl-worker.mjs`), null);
  assert.equal(parEsperado(`${base}/terceiros/pmtiles/pmtiles.js`), null); // hash em test_pmtiles_terceiros.py
  assert.equal(parEsperado(`${base}/mapa.js`), `${base}/mapa.test.js`);
  assert.equal(parEsperado(`${base}/fundo-neutro.js`), `${base}/fundo-neutro.test.js`);
  assert.equal(parEsperado(`${base}/terceiros/outra-lib/x.mjs`), `${base}/terceiros/outra-lib/x.test.mjs`);
  assert.equal(parEsperado(`${base}/outro-terceiros/x.mjs`), `${base}/outro-terceiros/x.test.mjs`);
});

test('apagar o teste de um auxiliar de navegador ainda rastreado bloqueia', () => {
  const achados = verificar({ caminhos: [], removidos: ['navegador/axe.test.js'], rastreados: ['navegador/axe.js'] });
  assert.deepEqual(achados, [{ arquivo: 'navegador/axe.js', par: 'navegador/axe.test.js' }]);
});

test('conftest.py exige par, na raiz de servidor/ e dentro de app', () => {
  assert.equal(parEsperado('servidor/conftest.py'), 'servidor/projeto/testes/test_conftest.py');
  assert.equal(parEsperado('servidor/permissao/conftest.py'), 'servidor/permissao/testes/test_conftest.py');
});

test('JS/TS exige o .test irmão; o próprio teste e .d.ts não', () => {
  assert.equal(parEsperado('.githooks/x.js'), '.githooks/x.test.js');
  assert.equal(parEsperado('app/y.ts'), 'app/y.test.ts');
  assert.equal(parEsperado('.githooks/x.test.js'), null);
  assert.equal(parEsperado('app/tipos.d.ts'), null);
});

test('sem par existente nem no commit, bloqueia', () => {
  const achados = verificar({ caminhos: ['servidor/permissao/pode.py'], rastreados: ['servidor/permissao/pode.py'] });
  assert.deepEqual(achados, [{ arquivo: 'servidor/permissao/pode.py', par: 'servidor/permissao/testes/test_pode.py' }]);
});

test('par no índice (no mesmo commit ou já no repositório) passa', () => {
  const rastreados = ['servidor/permissao/pode.py', 'servidor/permissao/testes/test_pode.py'];
  assert.deepEqual(verificar({ caminhos: rastreados, rastreados }), []);
  assert.deepEqual(verificar({ caminhos: ['servidor/permissao/pode.py'], rastreados }), []);
});

test('apagar só o teste de um módulo rastreado bloqueia; apagar os dois passa', () => {
  const teste = 'servidor/permissao/testes/test_pode.py';
  const so = verificar({ caminhos: [], removidos: [teste], rastreados: ['servidor/permissao/pode.py'] });
  assert.deepEqual(so, [{ arquivo: 'servidor/permissao/pode.py', par: teste }]);
  assert.deepEqual(verificar({ caminhos: [], removidos: [teste, 'servidor/permissao/pode.py'], rastreados: [] }), []);
});

// Repositório temporário com os hooks copiados; devolve utilitários para os testes de ponta a ponta.
function criarRepositorio() {
  const repositorio = fs.mkdtempSync(path.join(os.tmpdir(), 'par-teste-'));
  const git = (...argumentos) => execFileSync('git', argumentos, { cwd: repositorio, stdio: 'pipe' });
  const escrever = (caminho, conteudo = '# x\n') => {
    fs.mkdirSync(path.dirname(path.join(repositorio, caminho)), { recursive: true });
    fs.writeFileSync(path.join(repositorio, caminho), conteudo);
  };
  const executar = (...comando) => {
    try {
      execFileSync(comando[0], comando.slice(1), { cwd: repositorio, stdio: 'pipe' });
      return 0;
    } catch (erro) {
      return erro.status;
    }
  };
  const executarHook = (...argumentos) => executar('node', path.join(__dirname, 'verificar-par-teste.js'), ...argumentos);
  const limpar = () => fs.rmSync(repositorio, { recursive: true, force: true });
  return { repositorio, git, escrever, executar, executarHook, limpar };
}

test('de ponta a ponta: par só no disco (fora do stage) bloqueia; par no stage passa', () => {
  const { git, escrever, executarHook, limpar } = criarRepositorio();
  try {
    git('init', '-q');
    escrever('servidor/x/y.py');
    escrever('servidor/x/testes/test_y.py');
    git('add', 'servidor/x/y.py');
    assert.equal(executarHook(), 1, 'par untracked no disco não conta');
    git('add', 'servidor/x/testes/test_y.py');
    assert.equal(executarHook(), 0, 'par no stage conta');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base', '--no-verify');
    git('rm', '-q', 'servidor/x/testes/test_y.py');
    assert.equal(executarHook(), 1, 'apagar só o teste bloqueia');
    git('rm', '-q', 'servidor/x/y.py');
    assert.equal(executarHook(), 0, 'apagar módulo e teste passa');
  } finally {
    limpar();
  }
});

test('de ponta a ponta: com <base> confere o intervalo commitado, sem olhar o stage (uso do CI)', () => {
  const { git, escrever, executarHook, limpar } = criarRepositorio();
  const commitar = (mensagem) =>
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', mensagem, '--no-verify');
  try {
    git('init', '-q', '-b', 'dev');
    escrever('LEIAME.md');
    git('add', '.');
    commitar('base');
    git('switch', '-q', '-c', 'feat/x');
    escrever('servidor/x/y.py');
    git('add', '.');
    commitar('sem par');
    assert.equal(executarHook('dev'), 1, 'módulo sem par no intervalo bloqueia, com o stage vazio');
    escrever('servidor/x/testes/test_y.py');
    git('add', '.');
    assert.equal(executarHook('dev'), 1, 'par só no stage não conta: vale a árvore de HEAD');
    commitar('par');
    assert.equal(executarHook('dev'), 0, 'par no intervalo passa');
  } finally {
    limpar();
  }
});

test('de ponta a ponta: par adicionado só com git add -N não conta', () => {
  const { git, escrever, executarHook, limpar } = criarRepositorio();
  try {
    git('init', '-q');
    escrever('servidor/x/y.py');
    escrever('servidor/x/testes/test_y.py');
    git('add', 'servidor/x/y.py');
    git('add', '-N', 'servidor/x/testes/test_y.py');
    assert.equal(executarHook(), 1, 'intent-to-add não entra no commit');
  } finally {
    limpar();
  }
});

test('de ponta a ponta: teste renomeado só com git add -N não conta (sem --no-renames o rename vira R e escapa)', () => {
  const { git, escrever, executarHook, limpar, repositorio } = criarRepositorio();
  try {
    git('init', '-q');
    escrever('servidor/x/testes/test_antigo.py');
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base', '--no-verify');
    escrever('servidor/x/y.py');
    git('add', 'servidor/x/y.py');
    fs.renameSync(path.join(repositorio, 'servidor/x/testes/test_antigo.py'), path.join(repositorio, 'servidor/x/testes/test_y.py'));
    git('add', '-N', 'servidor/x/testes/test_y.py');
    assert.equal(executarHook(), 1, 'teste renomeado só com git add -N não entra no commit');
  } finally {
    limpar();
  }
});

test('o pre-commit propaga a falha de cada verificador (vazamento e par)', () => {
  const { git, escrever, executar, limpar, repositorio } = criarRepositorio();
  // HOME temporário: o marcador da revisão pré-commit não grava no estado real do mantenedor.
  const homeAntigo = process.env.HOME;
  process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'par-home-'));
  try {
    git('init', '-q');
    for (const arquivo of ['pre-commit', 'verificar-vazamento.js', 'verificar-par-teste.js', 'verificar-migracao.js']) {
      fs.mkdirSync(path.join(repositorio, '.githooks'), { recursive: true });
      fs.copyFileSync(path.join(__dirname, arquivo), path.join(repositorio, '.githooks', arquivo));
    }
    fs.mkdirSync(path.join(repositorio, 'scripts'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, '..', 'scripts', 'revisao-pre-commit.js'), path.join(repositorio, 'scripts', 'revisao-pre-commit.js'));
    const executarPreCommit = () => executar('sh', '.githooks/pre-commit');
    escrever('servidor/x/y.py');
    escrever('servidor/x/testes/test_y.py');
    git('add', 'servidor/x/y.py', 'servidor/x/testes/test_y.py');
    // Com skills-lock.json (repositório phati), o último verificador do pre-commit exige o marcador do stage atual.
    const lock = { version: 2, skills: {} };
    for (const skill of SKILLS_TESTE) {
      escrever(`.agents/skills/${skill}/SKILL.md`, `---\nname: ${skill}\n---\n`);
      lock.skills[skill] = { source: 'fixture/teste', commit: 'a'.repeat(40) };
    }
    escrever('skills-lock.json', JSON.stringify(lock));
    // Lock e skills no stage: arquivo fora do stage nega o registro. Os hooks e o revisor copiados ficam fora
    // do stage (exclude local), como no teste original; senão o par exigido pelo próprio revisor nega o commit.
    fs.appendFileSync(path.join(repositorio, '.git', 'info', 'exclude'), '.githooks/\nscripts/\n');
    git('add', '-A');
    assert.notEqual(executarPreCommit(), 0, 'sem marcador da revisão, o último verificador nega');
    const raizReal = fs.realpathSync(repositorio);
    assert.equal(registrar(raizReal, { skills: SKILLS_TESTE, bloqueantes: 0 }).ok, true, 'marcador da revisão');
    assert.equal(executarPreCommit(), 0, 'sem problema, passa');
    git('rm', '-q', '--cached', 'servidor/x/testes/test_y.py');
    assert.notEqual(executarPreCommit(), 0, 'o primeiro verificador passa e o segundo (par) falha');
    git('add', 'servidor/x/testes/test_y.py');
    escrever('.env', 'x=1\n');
    git('add', '-f', '.env');
    assert.notEqual(executarPreCommit(), 0, 'o primeiro verificador (vazamento) falha');
  } finally {
    fs.rmSync(process.env.HOME, { recursive: true, force: true });
    process.env.HOME = homeAntigo;
    limpar();
  }
});

test('pre-commit está versionado como executável (o git ignora hook sem o bit +x)', () => {
  const saida = execFileSync('git', ['ls-files', '-s', '.githooks/pre-commit'], { encoding: 'utf8' });
  assert.match(saida, /^100755 /);
});

test('o pre-commit não exige marcador em repositório sem skills-lock.json (ex.: phati-specs)', () => {
  const { git, escrever, executar, limpar, repositorio } = criarRepositorio();
  try {
    git('init', '-q');
    for (const arquivo of ['pre-commit', 'verificar-vazamento.js', 'verificar-par-teste.js', 'verificar-migracao.js']) {
      fs.mkdirSync(path.join(repositorio, '.githooks'), { recursive: true });
      fs.copyFileSync(path.join(__dirname, arquivo), path.join(repositorio, '.githooks', arquivo));
    }
    fs.mkdirSync(path.join(repositorio, 'scripts'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, '..', 'scripts', 'revisao-pre-commit.js'), path.join(repositorio, 'scripts', 'revisao-pre-commit.js'));
    escrever('docs/nota.md', '# nota\n');
    git('add', 'docs/nota.md');
    assert.equal(executar('sh', '.githooks/pre-commit'), 0, 'sem skills-lock.json o último passo não se aplica');
  } finally {
    limpar();
  }
});
