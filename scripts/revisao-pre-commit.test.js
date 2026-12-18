// Testes do marcador da revisão pré-commit (scripts/revisao-pre-commit.js). Repositório git
// temporário e HOME temporário: nada grava no estado real do mantenedor.
'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { raizRepo, registrar, verificar, arquivoEstado, hashStaged, minimoDoLock, executavel, ambienteFixo, caminhosExcluidos, mudancaForaDoStage, skillsObrigatorias, stageTocaClaudeApi } = require('./revisao-pre-commit.js');

// Marcador do diff staged atual (no git-dir do repositório de teste).
function marcador() {
  return arquivoEstado(raiz, hashStaged(raiz).hash);
}

// Nomes das skills do skills-lock de teste (fixture; o código lê a lista do lock).
const TODAS = ['differential-review', 'insecure-defaults', 'sharp-edges', 'karpathy-guidelines'];
let raiz;
let homeAntigo;
let home;

function git(args) {
  const r = spawnSync('git', args, { cwd: raiz, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')} falhou: ${r.stderr}`);
  return r.stdout;
}

const SHA_TESTE = 'a'.repeat(40);

// Skills em .agents/skills com entrada no skills-lock.json (origem e SHA fixos de teste).
function instalarSkills(skills = TODAS, sha = SHA_TESTE) {
  const lock = { version: 2, skills: {} };
  for (const s of skills) {
    const dir = path.join(raiz, '.agents', 'skills', s);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${s}\n---\n`);
    lock.skills[s] = { source: 'fixture/teste', commit: sha, skillPath: `${s}/SKILL.md` };
  }
  fs.writeFileSync(path.join(raiz, 'skills-lock.json'), JSON.stringify(lock));
}

// Plugin user-level: registro em HOME/.claude/plugins/installed_plugins.json, com a skill no installPath.
function instalarPluginUser(skills, sha) {
  const installPath = path.join(home, 'cache', 'plugin-teste');
  for (const s of skills) {
    fs.mkdirSync(path.join(installPath, 'skills', s), { recursive: true });
    fs.writeFileSync(path.join(installPath, 'skills', s, 'SKILL.md'), `---\nname: ${s}\n---\n`);
  }
  const dir = path.join(home, '.claude', 'plugins');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'installed_plugins.json'), JSON.stringify({
    version: 2,
    plugins: { 'plugin-teste@fixture': [{ scope: 'user', installPath, gitCommitSha: sha }] },
  }));
}

function escrever(nome, conteudo) {
  fs.mkdirSync(path.dirname(path.join(raiz, nome)), { recursive: true });
  fs.writeFileSync(path.join(raiz, nome), conteudo);
}

// Linha de base commitada, como no repositório real (skills e lock já rastreados). Sem ela, tudo seria não rastreado.
function baseline() {
  git(['add', '-A']);
  git(['-c', 'user.name=teste', '-c', 'user.email=teste@exemplo.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'base']);
}

// Depois de mudar o stage, o marcador antigo vale só para o hash antigo. Copia-o para o hash novo, para a
// conferência chegar ao motivo que o teste quer provar (e não parar antes no "mudança fora do stage").
function reexpor(conteudoAntigo) {
  git(['add', '-A']);
  const estado = JSON.parse(conteudoAntigo);
  estado.hash = hashStaged(raiz).hash;
  fs.writeFileSync(marcador(), JSON.stringify(estado));
}

beforeEach(() => {
  raiz = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-repo-')));
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-home-')));
  homeAntigo = process.env.HOME;
  process.env.HOME = home;
  git(['init', '-q']);
  instalarSkills();
  baseline();
});

afterEach(() => {
  process.env.HOME = homeAntigo;
  fs.rmSync(raiz, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

test('feliz: registra com zero bloqueante e as quatro skills, e verificar libera o mesmo stage', () => {
  escrever('a.txt', 'um\n');
  git(['add', 'a.txt']);
  const r = registrar(raiz, { skills: TODAS, bloqueantes: 0 });
  assert.equal(r.ok, true, r.motivo);
  assert.equal(verificar(raiz).ok, true);
});

test('infeliz: diff mudou depois da revisão nega (hash do stage diferente do marcador)', () => {
  escrever('a.txt', 'um\n');
  git(['add', 'a.txt']);
  assert.equal(registrar(raiz, { skills: TODAS, bloqueantes: 0 }).ok, true);
  escrever('a.txt', 'dois\n');
  git(['add', 'a.txt']);
  const v = verificar(raiz);
  assert.equal(v.ok, false);
  assert.match(v.motivo, /sem marcador de revisão para este diff/);
});

test('infeliz: sem marcador nega', () => {
  escrever('a.txt', 'um\n');
  git(['add', 'a.txt']);
  const v = verificar(raiz);
  assert.equal(v.ok, false);
  assert.match(v.motivo, /sem marcador/);
});

test('infeliz: marcador ilegível nega', () => {
  escrever('a.txt', 'um\n');
  git(['add', 'a.txt']);
  fs.mkdirSync(path.dirname(marcador()), { recursive: true });
  fs.writeFileSync(marcador(), '{não é json');
  const v = verificar(raiz);
  assert.equal(v.ok, false);
  assert.match(v.motivo, /ilegível/);
});

test('infeliz: achado bloqueante não registra marcador', () => {
  escrever('a.txt', 'um\n');
  git(['add', 'a.txt']);
  const r = registrar(raiz, { skills: TODAS, bloqueantes: 2 });
  assert.equal(r.ok, false);
  assert.match(r.motivo, /achados bloqueantes: 2/);
  assert.equal(fs.existsSync(marcador()), false);
});

test('infeliz: bloqueante ausente ou não numérico não registra (valor hostil)', () => {
  escrever('a.txt', 'um\n');
  git(['add', 'a.txt']);
  assert.equal(registrar(raiz, { skills: TODAS, bloqueantes: Number('x') }).ok, false);
  assert.equal(registrar(raiz, { skills: TODAS, bloqueantes: undefined }).ok, false);
});

test('infeliz: falta uma das skills obrigatórias não registra', () => {
  escrever('a.txt', 'um\n');
  git(['add', 'a.txt']);
  const r = registrar(raiz, { skills: ['differential-review', 'sharp-edges'], bloqueantes: 0 });
  assert.equal(r.ok, false);
  assert.match(r.motivo, /skills não aplicadas: insecure-defaults, karpathy-guidelines/);
});

test('infeliz: skill aplicada mas não instalada em .agents/skills não registra', () => {
  fs.rmSync(path.join(raiz, '.agents', 'skills', 'karpathy-guidelines'), { recursive: true });
  escrever('a.txt', 'um\n');
  git(['add', 'a.txt']);
  const r = registrar(raiz, { skills: TODAS, bloqueantes: 0 });
  assert.equal(r.ok, false);
  assert.match(r.motivo, /skills indisponíveis.*karpathy-guidelines/);
});

test('feliz: o marcador grava origem e SHA de cada skill aplicada', () => {
  escrever('a.txt', 'um\n');
  git(['add', 'a.txt']);
  assert.equal(registrar(raiz, { skills: TODAS, bloqueantes: 0 }).ok, true);
  const estado = JSON.parse(fs.readFileSync(marcador(), 'utf8'));
  for (const s of TODAS) {
    assert.deepEqual(estado.origens[s], { origem: 'skills-lock', fonte: 'fixture/teste', sha: SHA_TESTE, computedHash: null });
  }
});

test('feliz: skill sem .agents/skills vem do plugin user-level, com o SHA do plugin', () => {
  git(['rm', '-r', '-q', '.agents']);
  const sha = 'b'.repeat(40);
  instalarPluginUser(TODAS, sha);
  escrever('a.txt', 'um\n');
  git(['add', 'a.txt']);
  const r = registrar(raiz, { skills: TODAS, bloqueantes: 0 });
  assert.equal(r.ok, true, r.motivo);
  const estado = JSON.parse(fs.readFileSync(marcador(), 'utf8'));
  assert.deepEqual(estado.origens['sharp-edges'],{ origem: 'plugin-user', fonte: 'plugin-teste@fixture', sha });
  assert.equal(verificar(raiz).ok, true);
});

test('infeliz: skill trocada depois da revisão (SHA diferente) nega', () => {
  escrever('a.txt', 'um\n');
  git(['add', 'a.txt']);
  assert.equal(registrar(raiz, { skills: TODAS, bloqueantes: 0 }).ok, true);
  const antigo = fs.readFileSync(marcador(), 'utf8');
  instalarSkills(TODAS, 'c'.repeat(40));
  reexpor(antigo);
  const v = verificar(raiz);
  assert.equal(v.ok, false);
  assert.match(v.motivo, /mudou depois da revisão|mudou ou sumiu desde a revisão/);
});

test('infeliz: sem skills-lock.json não há lista e o registro nega', () => {
  fs.rmSync(path.join(raiz, 'skills-lock.json'));
  escrever('a.txt', 'um\n');
  git(['add', 'a.txt']);
  const r = registrar(raiz, { skills: TODAS, bloqueantes: 0 });
  assert.equal(r.ok, false);
  assert.match(r.motivo, /skills-lock.json ausente/);
});

test('infeliz: stage vazio não registra e não verifica', () => {
  assert.equal(registrar(raiz, { skills: TODAS, bloqueantes: 0 }).ok, false);
  const v = verificar(raiz);
  assert.equal(v.ok, false);
  assert.match(v.motivo, /nada em stage/);
});

test('infeliz: mudança fora do stage nega a verificação (fecha git commit -a e por caminho)', () => {
  escrever('a.txt', 'um\n');
  git(['add', 'a.txt']);
  assert.equal(registrar(raiz, { skills: TODAS, bloqueantes: 0 }).ok, true);
  escrever('a.txt', 'um-e-meio\n');
  const v = verificar(raiz);
  assert.equal(v.ok, false);
  assert.match(v.motivo, /mudança fora do stage/);
});

test('infeliz: arquivo novo não rastreado fora do stage nega o registro', () => {
  escrever('a.txt', 'um\n');
  git(['add', 'a.txt']);
  escrever('novo.txt', 'solto\n');
  const r = registrar(raiz, { skills: TODAS, bloqueantes: 0 });
  assert.equal(r.ok, false);
  assert.match(r.motivo, /mudança fora do stage/);
});

test('infeliz: arquivo novo não rastreado depois do registro nega a verificação', () => {
  escrever('a.txt', 'um\n');
  git(['add', 'a.txt']);
  assert.equal(registrar(raiz, { skills: TODAS, bloqueantes: 0 }).ok, true);
  escrever('novo.txt', 'solto\n');
  const v = verificar(raiz);
  assert.equal(v.ok, false);
  assert.match(v.motivo, /mudança fora do stage/);
});

test('feliz: arquivo ignorado pelo .gitignore fora do stage não nega', () => {
  escrever('.gitignore', 'ignorado.log\n');
  escrever('ignorado.log', 'lixo\n');
  escrever('a.txt', 'um\n');
  git(['add', '.gitignore', 'a.txt']);
  assert.equal(registrar(raiz, { skills: TODAS, bloqueantes: 0 }).ok, true);
  assert.equal(verificar(raiz).ok, true);
});

test('feliz: executavel acha git em diretório fixo, com caminho absoluto', () => {
  const bin = executavel('git');
  assert.ok(bin && path.isAbsolute(bin), String(bin));
  assert.equal(fs.existsSync(bin), true);
});

test('infeliz: executavel de comando inexistente devolve null', () => {
  assert.equal(executavel('comando-que-nao-existe-phati'), null);
});

test('feliz e infeliz: ambienteFixo troca PATH hostil pelo fixo e mantém o resto', () => {
  const env = ambienteFixo({ PATH: '/tmp/hostil', HOME: '/h', X: '1' });
  assert.ok(!env.PATH.split(path.delimiter).includes('/tmp/hostil'), env.PATH);
  assert.ok(env.PATH.split(path.delimiter).includes('/usr/bin'), env.PATH);
  assert.equal(env.HOME, '/h');
  assert.equal(env.X, '1');
});

test('infeliz: marcador com bloqueante gravado à mão nega', () => {
  escrever('a.txt', 'um\n');
  git(['add', 'a.txt']);
  assert.equal(registrar(raiz, { skills: TODAS, bloqueantes: 0 }).ok, true);
  const estado = JSON.parse(fs.readFileSync(marcador(), 'utf8'));
  estado.bloqueantes = 1;
  fs.writeFileSync(marcador(), JSON.stringify(estado));
  const v = verificar(raiz);
  assert.equal(v.ok, false);
  assert.match(v.motivo, /achados bloqueantes/);
});

test('raizRepo fora de repositório devolve null', () => {
  const fora = fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-fora-'));
  try {
    assert.equal(raizRepo(fora), null);
  } finally {
    fs.rmSync(fora, { recursive: true, force: true });
  }
});

test('feliz e infeliz: skill local (source local) registra o SHA-256 do SKILL.md e nega se o conteúdo mudar', () => {
  const lock = JSON.parse(fs.readFileSync(path.join(raiz, 'skills-lock.json'), 'utf8'));
  lock.skills['insecure-defaults'] = { source: 'local', commit: null, fonteRef: 'https://exemplo/local' };
  fs.writeFileSync(path.join(raiz, 'skills-lock.json'), JSON.stringify(lock));
  escrever('a.txt', 'um\n');
  git(['add', 'a.txt', 'skills-lock.json']);
  const r = registrar(raiz, { skills: TODAS, bloqueantes: 0 });
  assert.equal(r.ok, true, r.motivo);
  assert.equal(r.origens['insecure-defaults'].origem, 'local');
  assert.equal(verificar(raiz).ok, true);
  const antigo = fs.readFileSync(marcador(), 'utf8');
  fs.writeFileSync(path.join(raiz, '.agents', 'skills', 'insecure-defaults', 'SKILL.md'), 'alterado\n');
  reexpor(antigo);
  const v = verificar(raiz);
  assert.equal(v.ok, false);
  assert.match(v.motivo, /skill insecure-defaults mudou/);
});

test('infeliz: lock sem karpathy-guidelines não registra (mínimo do conjunto)', () => {
  const lock = JSON.parse(fs.readFileSync(path.join(raiz, 'skills-lock.json'), 'utf8'));
  delete lock.skills['karpathy-guidelines'];
  fs.writeFileSync(path.join(raiz, 'skills-lock.json'), JSON.stringify(lock));
  escrever('a.txt', 'um\n');
  git(['add', 'a.txt']);
  const r = registrar(raiz, { skills: Object.keys(lock.skills), bloqueantes: 0 });
  assert.equal(r.ok, false);
  assert.match(r.motivo, /lock sem karpathy-guidelines/);
});

test('infeliz: lock só com karpathy (sem skill de revisão de código) não registra', () => {
  fs.writeFileSync(path.join(raiz, 'skills-lock.json'), JSON.stringify({ version: 2, skills: { 'karpathy-guidelines': { source: 'fixture/teste', commit: SHA_TESTE } } }));
  assert.equal(minimoDoLock(['karpathy-guidelines']), 'lock sem skill de revisão (differential-review, sharp-edges, insecure-defaults)');
  escrever('a.txt', 'um\n');
  git(['add', 'a.txt']);
  const r = registrar(raiz, { skills: ['karpathy-guidelines'], bloqueantes: 0 });
  assert.equal(r.ok, false);
  assert.match(r.motivo, /sem skill de revisão/);
});

test('infeliz: skills-lock.json mudou depois da revisão nega (skill atualizada → revisar de novo)', () => {
  escrever('a.txt', 'um\n');
  git(['add', 'a.txt']);
  assert.equal(registrar(raiz, { skills: TODAS, bloqueantes: 0 }).ok, true);
  const antigo = fs.readFileSync(marcador(), 'utf8');
  const lock = JSON.parse(fs.readFileSync(path.join(raiz, 'skills-lock.json'), 'utf8'));
  lock.skills['sharp-edges'].computedHash = 'f'.repeat(64);
  fs.writeFileSync(path.join(raiz, 'skills-lock.json'), JSON.stringify(lock));
  reexpor(antigo);
  const v = verificar(raiz);
  assert.equal(v.ok, false);
  assert.match(v.motivo, /skills-lock.json mudou depois da revisão/);
});

test('feliz: o marcador grava computedHash do lock e fica no git-dir, por hash do diff', () => {
  const lock = JSON.parse(fs.readFileSync(path.join(raiz, 'skills-lock.json'), 'utf8'));
  lock.skills['sharp-edges'].computedHash = 'e'.repeat(64);
  fs.writeFileSync(path.join(raiz, 'skills-lock.json'), JSON.stringify(lock));
  escrever('a.txt', 'um\n');
  git(['add', 'a.txt', 'skills-lock.json']);
  assert.equal(registrar(raiz, { skills: TODAS, bloqueantes: 0 }).ok, true);
  const arquivo = marcador();
  assert.ok(arquivo.includes(path.join('.git', 'revisao-pre-commit')), arquivo);
  assert.ok(fs.existsSync(arquivo));
  assert.equal(JSON.parse(fs.readFileSync(arquivo, 'utf8')).origens['sharp-edges'].computedHash, 'e'.repeat(64));
});

// Nome acentuado: sem `-z` o git devolve o caminho entre aspas com escape octal, e a exclusão pelo nome literal não casava.
test('feliz: arquivo com nome acentuado excluído pelo mantenedor, modificado fora do stage, não bloqueia', () => {
  escrever('nota-ação.txt', 'um\n');
  baseline();
  escrever('nota-ação.txt', 'dois\n');
  fs.writeFileSync(path.join(raiz, '.git', 'phati-excluir-do-commit'), 'nota-ação.txt\n');
  assert.equal(mudancaForaDoStage(raiz).existe, false);
});

test('infeliz: arquivo acentuado excluído mas parcialmente staged continua bloqueando', () => {
  escrever('nota-ação.txt', 'um\n');
  baseline();
  escrever('nota-ação.txt', 'dois\n');
  git(['add', 'nota-ação.txt']);
  escrever('nota-ação.txt', 'tres\n');
  fs.writeFileSync(path.join(raiz, '.git', 'phati-excluir-do-commit'), 'nota-ação.txt\n');
  assert.equal(mudancaForaDoStage(raiz).existe, true);
});

test('infeliz: arquivo novo com nome acentuado fora do stage bloqueia', () => {
  escrever('a.txt', 'um\n');
  git(['add', 'a.txt']);
  escrever('ação nova.txt', 'solto\n');
  assert.equal(mudancaForaDoStage(raiz).existe, true);
});

// Sem --no-renames o git lista só o destino no stage; a origem recriada fora do stage e
// excluída passaria como "não staged", escondendo a renomeação.
test('infeliz: renomeação com origem recriada fora do stage e excluída continua bloqueando', () => {
  escrever('origem.txt', 'um\n');
  baseline();
  git(['mv', 'origem.txt', 'destino.txt']);
  escrever('origem.txt', 'solto\n');
  fs.writeFileSync(path.join(raiz, '.git', 'phati-excluir-do-commit'), 'origem.txt\n');
  assert.equal(mudancaForaDoStage(raiz).existe, true);
});

test('infeliz: caminhosExcluidos rejeita linha absoluta, glob, barra final, .., ., diretório e arquivo inexistente', () => {
  escrever('novo.txt', 'solto\n');
  fs.mkdirSync(path.join(raiz, 'pasta'), { recursive: true });
  escrever('pasta/arquivo.txt', 'solto\n');
  const linhas = [
    path.join(raiz, 'novo.txt'),
    '*.txt',
    'novo.txt/',
    'pasta/../novo.txt',
    './novo.txt',
    'pasta',
    'inexistente.txt',
  ];
  fs.writeFileSync(path.join(raiz, '.git', 'phati-excluir-do-commit'), `${linhas.join('\n')}\n`);
  assert.deepEqual([...caminhosExcluidos(raiz)], []);
});

test('feliz: arquivo novo não rastreado excluído explicitamente não bloqueia', () => {
  escrever('novo.txt', 'solto\n');
  fs.writeFileSync(path.join(raiz, '.git', 'phati-excluir-do-commit'), 'novo.txt\n');
  assert.deepEqual([...caminhosExcluidos(raiz)], ['novo.txt']);
  assert.equal(mudancaForaDoStage(raiz).existe, false);
});

// claude-api (decisão do mantenedor, 2026-12-18): exigida só quando o stage toca o que ela revisa.
// O lock com claude-api é staged junto (senão a árvore fica fora do stage e o registro nega antes).
function comClaudeApi() {
  const lock = JSON.parse(fs.readFileSync(path.join(raiz, 'skills-lock.json'), 'utf8'));
  lock.skills['claude-api'] = { source: 'fixture/teste', commit: SHA_TESTE };
  fs.writeFileSync(path.join(raiz, 'skills-lock.json'), JSON.stringify(lock));
  git(['add', 'skills-lock.json']);
}

test('feliz: stage só Rust não exige claude-api (as demais do lock continuam)', () => {
  comClaudeApi();
  escrever('crates/x/src/lib.rs', 'pub fn soma(a: u32) -> u32 { a }\n');
  git(['add', 'crates/x/src/lib.rs']);
  const obrigatorias = skillsObrigatorias(raiz);
  assert.equal(obrigatorias.includes('claude-api'), false, obrigatorias.join(','));
  assert.ok(obrigatorias.includes('differential-review'));
  assert.equal(registrar(raiz, { skills: TODAS, bloqueantes: 0 }).ok, true);
});

test('feliz: config de agente com linha Anthropic não exige claude-api (fica fora da revisão)', () => {
  comClaudeApi();
  escrever('.claude/hooks/x.js', 'use anthropic;\n');
  escrever('AGENTS.md', 'claude-opus-5-5\n');
  git(['add', '.claude/hooks/x.js', 'AGENTS.md']);
  assert.equal(stageTocaClaudeApi(raiz), false);
  assert.equal(skillsObrigatorias(raiz).includes('claude-api'), false);
});

test('feliz: stage misto (config com Anthropic + código Rust sem SDK) registra sem exigir claude-api', () => {
  comClaudeApi();
  escrever('.claude/hooks/x.js', 'use anthropic;\n');
  escrever('crates/x/src/lib.rs', 'pub fn f() {}\n');
  git(['add', '.claude/hooks/x.js', 'crates/x/src/lib.rs']);
  assert.equal(skillsObrigatorias(raiz).includes('claude-api'), false);
  assert.equal(registrar(raiz, { skills: TODAS, bloqueantes: 0 }).ok, true);
});

// Config de agente (decisão do mantenedor, 2026-12-18): fica fora da revisão, do hash do marcador e do diff.
test('feliz: stage só com config de agente passa a verificação sem marcador', () => {
  escrever('.githooks/pre-commit', '#!/bin/sh\n');
  git(['add', '.githooks/pre-commit']);
  const v = verificar(raiz);
  assert.equal(v.ok, true, v.motivo);
  assert.equal(fs.existsSync(path.join(raiz, '.git', 'revisao-pre-commit')), false);
});

test('infeliz: registrar com stage só de config de agente nega (nada de código para revisar)', () => {
  escrever('.githooks/pre-commit', '#!/bin/sh\n');
  git(['add', '.githooks/pre-commit']);
  const r = registrar(raiz, { skills: TODAS, bloqueantes: 0 });
  assert.equal(r.ok, false);
  assert.match(r.motivo, /nada de código para revisar/);
});

test('infeliz: stage só de config com código modificado fora do stage continua negando', () => {
  escrever('.claude/hooks/x.js', 'um\n');
  git(['add', '.claude/hooks/x.js']);
  escrever('a.txt', 'solto\n');
  git(['add', 'a.txt']);
  git(['reset', '-q', 'a.txt']);
  const v = verificar(raiz);
  assert.equal(v.ok, false);
  assert.match(v.motivo, /mudança fora do stage/);
});

test('feliz: stage misto, mudar só o config depois de registrar (sem reestagiar) não invalida o marcador', () => {
  escrever('a.txt', 'um\n');
  escrever('.claude/hooks/x.js', 'um\n');
  git(['add', 'a.txt', '.claude/hooks/x.js']);
  assert.equal(registrar(raiz, { skills: TODAS, bloqueantes: 0 }).ok, true);
  escrever('.claude/hooks/x.js', 'dois\n');
  assert.equal(verificar(raiz).ok, true);
});

// Alvo da mutação: sem o pathspec no hash, reestagiar o config muda o hash e este teste falha.
test('feliz: stage misto, mudar o config e reestagiar depois de registrar não invalida o marcador', () => {
  escrever('a.txt', 'um\n');
  escrever('.claude/hooks/x.js', 'um\n');
  git(['add', 'a.txt', '.claude/hooks/x.js']);
  assert.equal(registrar(raiz, { skills: TODAS, bloqueantes: 0 }).ok, true);
  escrever('.claude/hooks/x.js', 'dois\n');
  git(['add', '.claude/hooks/x.js']);
  const v = verificar(raiz);
  assert.equal(v.ok, true, v.motivo);
});

test('infeliz: mudar o código staged depois de registrar invalida o marcador', () => {
  escrever('a.txt', 'um\n');
  escrever('.claude/hooks/x.js', 'um\n');
  git(['add', 'a.txt', '.claude/hooks/x.js']);
  assert.equal(registrar(raiz, { skills: TODAS, bloqueantes: 0 }).ok, true);
  escrever('a.txt', 'dois\n');
  git(['add', 'a.txt']);
  const v = verificar(raiz);
  assert.equal(v.ok, false);
  assert.match(v.motivo, /sem marcador de revisão para este diff/);
});

test('infeliz: erro de git ao medir o stage nega a verificação (fail-closed)', () => {
  escrever('a.txt', 'um\n');
  git(['add', 'a.txt']);
  fs.writeFileSync(path.join(raiz, '.git', 'index'), 'não é um índice do git');
  const v = verificar(raiz);
  assert.equal(v.ok, false);
  assert.match(v.motivo, /falhou/);
});

test('feliz: linha com modelo Claude em arquivo .rs exige claude-api', () => {
  comClaudeApi();
  escrever('crates/x/src/lib.rs', 'const MODELO: &str = "claude-opus-5-5";\n');
  git(['add', 'crates/x/src/lib.rs']);
  assert.equal(stageTocaClaudeApi(raiz), true);
  assert.equal(skillsObrigatorias(raiz).includes('claude-api'), true);
});

test('feliz: linha de SDK Anthropic (caixa livre) exige claude-api', () => {
  comClaudeApi();
  escrever('crates/x/src/lib.rs', 'use ANTHROPIC_SDK::Client;\n');
  git(['add', 'crates/x/src/lib.rs']);
  assert.equal(skillsObrigatorias(raiz).includes('claude-api'), true);
});

test('infeliz: lock sem claude-api devolve exatamente as chaves do lock, mesmo com harness no stage', () => {
  escrever('.claude/hooks/x.js', 'module.exports = 1;\n');
  git(['add', '.claude/hooks/x.js']);
  assert.deepEqual(skillsObrigatorias(raiz), TODAS);
});

test('infeliz: erro ao medir o stage (fora de repositório) exige todas as do lock, nunca menos', () => {
  const semGit = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-semgit-')));
  try {
    const lock = { version: 2, skills: { 'claude-api': {}, 'karpathy-guidelines': {}, 'differential-review': {} } };
    fs.writeFileSync(path.join(semGit, 'skills-lock.json'), JSON.stringify(lock));
    assert.throws(() => stageTocaClaudeApi(semGit), /falhou/);
    assert.deepEqual(skillsObrigatorias(semGit), ['claude-api', 'karpathy-guidelines', 'differential-review']);
  } finally {
    fs.rmSync(semGit, { recursive: true, force: true });
  }
});

test('feliz: stage só com ferramenta de agente (scripts só de hooks) passa sem marcador', () => {
  escrever('scripts/revisao-pre-commit.js', '// ferramenta\n');
  escrever('scripts/phati-executor-hermes', '#!/bin/sh\n');
  git(['add', '-A']);
  const v = verificar(raiz);
  assert.equal(v.ok, true, v.motivo);
  assert.match(v.motivo, /fora da revisão/);
});

test('infeliz: stage com script do produto (fora da lista de agente) exige marcador', () => {
  escrever('scripts/particao.js', '// produto\n');
  git(['add', '-A']);
  const v = verificar(raiz);
  assert.equal(v.ok, false);
  assert.match(v.motivo, /sem marcador de revisão/);
});

test('infeliz: ferramenta de agente junto com código do produto no stage exige marcador', () => {
  escrever('scripts/revisao-delta.js', '// ferramenta\n');
  escrever('scripts/escopo-ci.js', '// CI do produto\n');
  git(['add', '-A']);
  const v = verificar(raiz);
  assert.equal(v.ok, false);
  assert.match(v.motivo, /sem marcador de revisão/);
});
