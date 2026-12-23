'use strict';
// Suíte do verificar-par-teste. Roda com: npm run testes:node -- --filter=@phati/githooks

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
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

test('scripts de terceiro do pstack em .agents/skills/ ficam isentos; .ts novo fora da lista continua barrado', () => {
  for (const c of [
    '.agents/skills/poteto-mode/scripts/bootstrap.ts',
    '.agents/skills/poteto-mode/scripts/watch-pr/github.ts',
    '.agents/skills/poteto-mode/scripts/watch-pr/fakes.test-helper.ts',
    '.agents/skills/statechart/scripts/run.ts',
    '.agents/skills/statechart/scripts/lean/passes/check.ts',
  ]) {
    assert.equal(parEsperado(c), null, c);
  }
  assert.equal(parEsperado('.agents/skills/novo/scripts/x.ts'), null);
  assert.equal(parEsperado('crates/scripts/novo.ts'), 'crates/scripts/novo.test.ts');
  assert.equal(parEsperado('scripts/novo.ts'), 'scripts/novo.test.ts');
  assert.equal(verificar({ caminhos: ['.agents/skills/novo/scripts/x.ts'], rastreados: ['.agents/skills/novo/scripts/x.ts'] }).length, 0);
  assert.equal(verificar({ caminhos: ['crates/scripts/novo.ts'], rastreados: ['crates/scripts/novo.ts'] }).length, 1);
});

test('.agents/ fica isento de par (decisão do mantenedor, 2026-12-18); script do projeto e .claude/hooks/ seguem exigindo', () => {
  assert.equal(parEsperado('.agents/skills/x/y.mjs'), null);
  assert.equal(parEsperado('scripts/z.js'), 'scripts/z.test.js');
  assert.equal(parEsperado('.claude/hooks/h.js'), '.claude/hooks/h.test.js');
  assert.equal(verificar({ caminhos: ['.agents/skills/x/y.mjs'], rastreados: ['.agents/skills/x/y.mjs'] }).length, 0);
  assert.equal(verificar({ caminhos: ['scripts/z.js'], rastreados: ['scripts/z.js'] }).length, 1);
});

test('de ponta a ponta: .ts de terceiro do pstack passa; .ts novo em skill ou em script do projeto bloqueia', () => {
  const { git, escrever, executarHook, limpar } = criarRepositorio();
  try {
    git('init', '-q');
    escrever('.agents/skills/poteto-mode/scripts/bootstrap.ts');
    escrever('.agents/skills/statechart/scripts/lean/run.ts');
    git('add', '.');
    assert.equal(executarHook(), 0, 'script de terceiro listado passa sem teste irmão');
    escrever('.agents/skills/novo/scripts/novo.ts');
    git('add', '.');
    assert.equal(executarHook(), 0, 'script em .agents/ é isento (decisão do mantenedor, 2026-12-18)');
    git('rm', '-q', '--cached', '.agents/skills/novo/scripts/novo.ts');
    escrever('crates/scripts/novo.ts');
    git('add', 'crates/scripts/novo.ts');
    assert.equal(executarHook(), 1, 'script do projeto continua bloqueando');
  } finally {
    limpar();
  }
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
    for (const arquivo of ['pre-commit', 'verificar-vazamento.js', 'verificar-par-teste.js', 'verificar-migracao.js', 'branch-mergeada.js']) {
      fs.mkdirSync(path.join(repositorio, '.githooks'), { recursive: true });
      fs.copyFileSync(path.join(__dirname, arquivo), path.join(repositorio, '.githooks', arquivo));
    }
    fs.mkdirSync(path.join(repositorio, 'scripts'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, '..', 'scripts', 'revisao-pre-commit.js'), path.join(repositorio, 'scripts', 'revisao-pre-commit.js'));
    fs.mkdirSync(path.join(repositorio, '.claude', 'hooks'), { recursive: true });
    for (const arquivo of ['lembrete-migracao.js', 'ler-payload.js']) {
      fs.copyFileSync(path.join(__dirname, '..', '.claude', 'hooks', arquivo), path.join(repositorio, '.claude', 'hooks', arquivo));
    }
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
    fs.appendFileSync(path.join(repositorio, '.git', 'info', 'exclude'), '.githooks/\nscripts/\n.claude/\n');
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

test('pre-commit real bloqueia branch com PR mergeada e passa sem PR mergeada', () => {
  const { git, escrever, executar, limpar, repositorio } = criarRepositorio();
  const bin = path.join(repositorio, 'bin');
  fs.mkdirSync(bin);
  try {
    for (const arquivo of ['pre-commit', 'verificar-vazamento.js', 'verificar-par-teste.js', 'verificar-migracao.js', 'branch-mergeada.js']) {
      fs.mkdirSync(path.join(repositorio, '.githooks'), { recursive: true });
      fs.copyFileSync(path.join(__dirname, arquivo), path.join(repositorio, '.githooks', arquivo));
    }
    fs.mkdirSync(path.join(repositorio, 'scripts'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, '..', 'scripts', 'revisao-pre-commit.js'), path.join(repositorio, 'scripts', 'revisao-pre-commit.js'));
    fs.mkdirSync(path.join(repositorio, '.claude', 'hooks'), { recursive: true });
    for (const arquivo of ['lembrete-migracao.js', 'ler-payload.js']) {
      fs.copyFileSync(path.join(__dirname, '..', '.claude', 'hooks', arquivo), path.join(repositorio, '.claude', 'hooks', arquivo));
    }
    git('init', '-q', '-b', 'dev');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base', '--no-verify');
    git('switch', '-q', '-c', 'fix/reuso');
    escrever('mudanca.txt', 'mudanca\n');
    git('add', 'mudanca.txt');
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'mudanca', '--no-verify');
    const oid = git('rev-parse', 'HEAD').toString().trim();
    fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\nprintf '[{"headRefOid":"${oid}"}]\\n'\n`, { mode: 0o755 });
    escrever('prova.txt', 'prova\n');
    git('add', 'prova.txt');
    const bloqueado = spawnSync('sh', ['.githooks/pre-commit'], {
      cwd: repositorio, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8',
    });
    assert.notEqual(bloqueado.status, 0, `${bloqueado.stdout}\n${bloqueado.stderr}`);
    assert.match(bloqueado.stderr, /\[branch-mergeada\]/);

    fs.writeFileSync(path.join(bin, 'gh'), '#!/bin/sh\nprintf \'[]\\n\'\n', { mode: 0o755 });
    const passa = spawnSync('sh', ['.githooks/pre-commit'], {
      cwd: repositorio, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8',
    });
    assert.equal(passa.status, 0, passa.stderr);
  } finally {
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
    for (const arquivo of ['pre-commit', 'verificar-vazamento.js', 'verificar-par-teste.js', 'verificar-migracao.js', 'branch-mergeada.js']) {
      fs.mkdirSync(path.join(repositorio, '.githooks'), { recursive: true });
      fs.copyFileSync(path.join(__dirname, arquivo), path.join(repositorio, '.githooks', arquivo));
    }
    fs.mkdirSync(path.join(repositorio, 'scripts'), { recursive: true });
    fs.copyFileSync(path.join(__dirname, '..', 'scripts', 'revisao-pre-commit.js'), path.join(repositorio, 'scripts', 'revisao-pre-commit.js'));
    fs.mkdirSync(path.join(repositorio, '.claude', 'hooks'), { recursive: true });
    for (const arquivo of ['lembrete-migracao.js', 'ler-payload.js']) {
      fs.copyFileSync(path.join(__dirname, '..', '.claude', 'hooks', arquivo), path.join(repositorio, '.claude', 'hooks', arquivo));
    }
    escrever('docs/nota.md', '# nota\n');
    git('add', 'docs/nota.md');
    assert.equal(executar('sh', '.githooks/pre-commit'), 0, 'sem skills-lock.json o último passo não se aplica');
  } finally {
    limpar();
  }
});

// Rust em crates/ (spec 019 T1.10): passa com #[cfg(test)] no próprio arquivo ou tests/ no crate; reprova sem nenhum dos dois.
const RS_COM_TESTE = 'pub fn soma(a: i32, b: i32) -> i32 {\n    a + b\n}\n\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn soma_ok() {\n        assert_eq!(super::soma(1, 2), 3);\n    }\n}\n';
const RS_SEM_TESTE = 'pub fn soma(a: i32, b: i32) -> i32 {\n    a + b\n}\n';

test('Rust em crates/ passa com #[cfg(test)] no próprio arquivo', () => {
  assert.deepEqual(verificar({ caminhos: ['crates/dominio/src/lib.rs'], rastreados: [], conteudo: () => RS_COM_TESTE }), []);
});

test('Rust em crates/ passa quando o crate tem tests/ no índice, mesmo sem #[cfg(test)]', () => {
  const rastreados = ['crates/dominio/tests/regras.rs'];
  assert.deepEqual(verificar({ caminhos: ['crates/dominio/src/lib.rs'], rastreados, conteudo: (c) => c.endsWith('regras.rs') ? '#[test] fn regra() {}' : RS_SEM_TESTE }), []);
});

test('Rust em crates/ não aceita arquivo de integração vazio ou auxiliar como teste', () => {
  const rastreados = ['crates/dominio/tests/auxiliar.rs'];
  assert.deepEqual(verificar({ caminhos: ['crates/dominio/src/lib.rs'], rastreados, conteudo: () => RS_SEM_TESTE }), [
    { arquivo: 'crates/dominio/src/lib.rs', par: '#[cfg(test)] no arquivo ou tests/ em crates/dominio' },
  ]);
});

test('apagar o último teste de integração Rust revalida o módulo restante', () => {
  const rastreados = ['crates/dominio/src/lib.rs'];
  assert.deepEqual(verificar({ caminhos: [], removidos: ['crates/dominio/tests/regras.rs'], rastreados, conteudo: () => RS_SEM_TESTE }), [
    { arquivo: 'crates/dominio/src/lib.rs', par: 'teste Rust restante em crates/dominio' },
  ]);
  assert.deepEqual(verificar({ caminhos: [], removidos: ['crates/dominio/tests/regras.rs'], rastreados: ['crates/dominio/src/lib.rs', 'crates/dominio/tests/outro.rs'], conteudo: (c) => c.endsWith('outro.rs') ? '#[test] fn outro() {}' : RS_SEM_TESTE }), []);
});

test('Rust em crates/ reprova sem #[cfg(test)] e sem tests/ no crate, citando o crate', () => {
  const achados = verificar({ caminhos: ['crates/dominio/src/lib.rs'], rastreados: ['crates/dominio/src/lib.rs'], conteudo: () => RS_SEM_TESTE });
  assert.equal(achados.length, 1);
  assert.equal(achados[0].arquivo, 'crates/dominio/src/lib.rs');
  assert.match(achados[0].par, /#\[cfg\(test\)\].*crates\/dominio/);
});

test('Rust reconhece atributos de teste parametrizados', () => {
  for (const atributo of ['#[tokio::test(flavor = "multi_thread")]', '#[sqlx::test(migrations = "migrations")]']) {
    assert.deepEqual(verificar({ caminhos: ['crates/dominio/src/lib.rs'], rastreados: ['crates/dominio/src/lib.rs', 'crates/dominio/tests/regras.rs'], conteudo: (c) => c.endsWith('regras.rs') ? `${atributo}\nfn regra() {}` : RS_SEM_TESTE }), []);
  }
});

test('tests/ de outro crate não conta como teste do crate alterado', () => {
  const rastreados = ['crates/banco/tests/conexao.rs'];
  const achados = verificar({ caminhos: ['crates/dominio/src/lib.rs'], rastreados, conteudo: () => RS_SEM_TESTE });
  assert.equal(achados.length, 1);
});

test('um .rs dentro de tests/ já é o teste e não exige par', () => {
  assert.deepEqual(verificar({ caminhos: ['crates/dominio/tests/regras.rs'], rastreados: [], conteudo: () => RS_SEM_TESTE }), []);
});

test('de ponta a ponta: .rs em crates/ sem teste bloqueia; com #[cfg(test)] no stage passa', () => {
  const { git, escrever, executarHook, limpar } = criarRepositorio();
  try {
    git('init', '-q');
    escrever('crates/dominio/src/lib.rs', RS_SEM_TESTE);
    git('add', 'crates/dominio/src/lib.rs');
    assert.equal(executarHook(), 1, '.rs sem teste no stage bloqueia');
    escrever('crates/dominio/src/lib.rs', RS_COM_TESTE);
    git('add', 'crates/dominio/src/lib.rs');
    assert.equal(executarHook(), 0, '.rs com #[cfg(test)] no stage passa');
  } finally {
    limpar();
  }
});

test('#[cfg(test)] só em comentário de linha ou de bloco não conta como teste', () => {
  const linha = 'pub fn soma() {}\n// #[cfg(test)]\n';
  const bloco = 'pub fn soma() {}\n/* #[cfg(test)] */\n';
  assert.equal(verificar({ caminhos: ['crates/dominio/src/lib.rs'], rastreados: ['crates/dominio/src/lib.rs'], conteudo: () => linha }).length, 1);
  assert.equal(verificar({ caminhos: ['crates/dominio/src/lib.rs'], rastreados: ['crates/dominio/src/lib.rs'], conteudo: () => bloco }).length, 1);
});

test('#[cfg(test)] dentro de string, raw string, char literal ou comentário aninhado não conta', () => {
  const casos = [
    'pub fn f() { let x = "#[cfg(test)] // não é teste"; }\n',
    'pub fn f() { let x = r###"#[cfg(test)] // não é teste"###; }\n',
    "pub fn f() { let x = '#'; let y = '\"'; } // #[cfg(test)]\n",
    '/* externo /* interno #[cfg(test)] */ ainda comentário */\npub fn f() {}\n',
  ];
  for (const conteudo of casos) {
    assert.equal(verificar({ caminhos: ['crates/dominio/src/lib.rs'], rastreados: ['crates/dominio/src/lib.rs'], conteudo: () => conteudo }).length, 1);
  }
});

test('texto literal de #[cfg(test)] não vale como teste Rust', () => {
  const conteudo = 'const MARCADOR: &str = "#[cfg(test)]";\n';
  assert.deepEqual(verificar({ caminhos: ['crates/dominio/src/lib.rs'], rastreados: ['crates/dominio/src/lib.rs'], conteudo: () => conteudo }), [
    { arquivo: 'crates/dominio/src/lib.rs', par: '#[cfg(test)] no arquivo ou tests/ em crates/dominio' },
  ]);
});

test('byte string comum respeita escape, e não engole cfg(test) depois dela', () => {
  const q = 'const Q: &[u8] = b"\\\"";\n#[cfg(test)]\nmod tests {}\n';
  const comCfgDentro = 'const texto = b"x\\\"#[cfg(test)]";\n';
  assert.deepEqual(verificar({
    caminhos: ['crates/dominio/src/lib.rs'],
    rastreados: ['crates/dominio/src/lib.rs'],
    conteudo: () => q,
  }), []);
  assert.deepEqual(verificar({
    caminhos: ['crates/dominio/src/lib.rs'],
    rastreados: ['crates/dominio/src/lib.rs'],
    conteudo: () => comCfgDentro,
  }), [{ arquivo: 'crates/dominio/src/lib.rs', par: '#[cfg(test)] no arquivo ou tests/ em crates/dominio' }]);
});

test('lifetime não apaga o restante do Rust e raw string sem # não apaga código', () => {
  const conteudo = [
    "fn f<'a>(valor: &'a str) -> &'a str { valor }",
    'fn caminho() { let valor = r"C:\\\\#[cfg(test)]"; let _ = valor; }',
    '#[cfg(test)]\nmod tests {}',
  ].join('\n');
  assert.deepEqual(verificar({ caminhos: ['crates/dominio/src/lib.rs'], rastreados: ['crates/dominio/src/lib.rs'], conteudo: () => conteudo }), []);
});

test('#[cfg(test)] real depois de um comentário com o mesmo texto conta', () => {
  const conteudo = '// antes: #[cfg(test)] citado\n#[cfg(test)]\nmod tests {}\n';
  assert.deepEqual(verificar({ caminhos: ['crates/dominio/src/lib.rs'], rastreados: ['crates/dominio/src/lib.rs'], conteudo: () => conteudo }), []);
});

test('tests/ com só arquivo que não é .rs não isenta o crate', () => {
  const achados = verificar({
    caminhos: ['crates/dominio/src/lib.rs'],
    rastreados: ['crates/dominio/src/lib.rs', 'crates/dominio/tests/LEIAME.md'],
    conteudo: () => RS_SEM_TESTE,
  });
  assert.equal(achados.length, 1);
});

// Revisão (spec 019 T1.10): o testes-afetados.sh usa o mesmo critério do pré-commit, pelo CLI `--rs-tem-par` (lê o disco).
const CLI_PAR = path.join(__dirname, 'verificar-par-teste.js');
function crateNoDisco(arquivos) {
  const pasta = fs.mkdtempSync(path.join(os.tmpdir(), 'par-rs-'));
  for (const [nome, conteudo] of Object.entries(arquivos)) {
    fs.mkdirSync(path.dirname(path.join(pasta, nome)), { recursive: true });
    fs.writeFileSync(path.join(pasta, nome), conteudo);
  }
  return pasta;
}
const rsTemParCli = (pasta, arquivo) => spawnSync(process.execPath, [CLI_PAR, '--rs-tem-par', arquivo], { cwd: pasta, encoding: 'utf8' });

test('CLI --rs-tem-par: #[cfg(test)] só em comentário não é teste (rc 1)', () => {
  const pasta = crateNoDisco({ 'crates/dominio/src/lib.rs': '// #[cfg(test)]\n/* #[cfg(test)] */\npub fn f() {}\n' });
  try {
    assert.equal(rsTemParCli(pasta, 'crates/dominio/src/lib.rs').status, 1);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('CLI --rs-tem-par: #[cfg(test)] real no arquivo passa (rc 0)', () => {
  const pasta = crateNoDisco({ 'crates/dominio/src/lib.rs': 'pub fn f() {}\n#[cfg(test)]\nmod t {}\n' });
  try {
    assert.equal(rsTemParCli(pasta, 'crates/dominio/src/lib.rs').status, 0);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('CLI --rs-tem-par: tests/ sem arquivo .rs não isenta o crate (rc 1)', () => {
  const pasta = crateNoDisco({ 'crates/dominio/src/lib.rs': 'pub fn f() {}\n', 'crates/dominio/tests/LEIAME.md': 'x\n' });
  try {
    assert.equal(rsTemParCli(pasta, 'crates/dominio/src/lib.rs').status, 1);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('CLI --rs-tem-par: tests/ com um .rs isenta o crate (rc 0)', () => {
  const pasta = crateNoDisco({ 'crates/dominio/src/lib.rs': 'pub fn f() {}\n', 'crates/dominio/tests/regras.rs': '#[test] fn t() {}\n' });
  try {
    assert.equal(rsTemParCli(pasta, 'crates/dominio/src/lib.rs').status, 0);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('CLI --rs-tem-par: arquivo que não existe sai com rc 2 (falha, não passa em silêncio)', () => {
  const pasta = crateNoDisco({});
  try {
    assert.equal(rsTemParCli(pasta, 'crates/dominio/src/nao_existe.rs').status, 2);
  } finally {
    fs.rmSync(pasta, { recursive: true, force: true });
  }
});

test('web/ (SvelteKit): .svelte exige <nome>.test.ts ao lado; .ts exige .test.ts; spec do Playwright e o próprio teste não', () => {
  assert.equal(parEsperado('web/src/lib/Mapa.svelte'), 'web/src/lib/Mapa.test.ts');
  assert.equal(parEsperado('web/src/routes/+page.svelte'), 'web/src/routes/+page.test.ts');
  assert.equal(parEsperado('web/src/lib/mapa.ts'), 'web/src/lib/mapa.test.ts');
  assert.equal(parEsperado('web/tests/login.spec.ts'), null);
  assert.equal(parEsperado('web/src/lib/mapa.test.ts'), null);
  assert.equal(parEsperado('web/src/app.d.ts'), null);
});

test('web/: .svelte sem teste irmão reprova; com o .test.ts no índice passa (positivo e negativo)', () => {
  const sem = verificar({ caminhos: ['web/src/lib/Mapa.svelte'], rastreados: ['web/src/lib/Mapa.svelte'] });
  assert.deepEqual(sem, [{ arquivo: 'web/src/lib/Mapa.svelte', par: 'web/src/lib/Mapa.test.ts' }]);
  const com = verificar({
    caminhos: ['web/src/lib/Mapa.svelte'],
    rastreados: ['web/src/lib/Mapa.svelte', 'web/src/lib/Mapa.test.ts'],
  });
  assert.deepEqual(com, []);
});

test('web/: .ts de src sem .test.ts irmão reprova (vitest)', () => {
  const achados = verificar({ caminhos: ['web/src/lib/mapa.ts'], rastreados: ['web/src/lib/mapa.ts'] });
  assert.deepEqual(achados, [{ arquivo: 'web/src/lib/mapa.ts', par: 'web/src/lib/mapa.test.ts' }]);
});
