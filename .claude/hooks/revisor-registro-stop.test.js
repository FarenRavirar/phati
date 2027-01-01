// Testes do revisor-registro-stop (SubagentStop): decide sem rede, em repositório e transcript temporários.
'use strict';

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { decidir, skillsCarregadas, gravarRastro } = require('./revisor-registro-stop.js');
const AGENTE_TESTE = 'revisor-pre-commit';
const { verificar } = require(path.join(__dirname, '..', '..', 'scripts', 'revisao-pre-commit.js'));

const SKILLS = ['differential-review', 'insecure-defaults', 'sharp-edges', 'karpathy-guidelines', 'security-audit'];
let raiz;
let tmp;

function git(args) {
  const r = spawnSync('git', args, { cwd: raiz, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')} falhou: ${r.stderr}`);
}

// Transcript JSONL com uma chamada de ferramenta por skill (formato medido nos transcripts de subagentes).
function transcript(nomeArquivo, linhasExtra = []) {
  const linhas = SKILLS.map((s) => JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill: s } }] },
  }));
  const p = path.join(tmp, nomeArquivo);
  fs.writeFileSync(p, [...linhas, ...linhasExtra].join('\n') + '\n');
  return p;
}

function payload(extra = {}) {
  return {
    agent_type: 'revisor-pre-commit',
    cwd: raiz,
    agent_transcript_path: transcript('ok.jsonl'),
    last_assistant_message: 'Achados: zero.\nbloqueantes: 0',
    ...extra,
  };
}

function temMarcador() {
  return verificar(raiz).ok;
}

beforeEach(() => {
  raiz = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rrs-repo-')));
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rrs-tr-'));
  git(['init', '-q']);
  const lock = { version: 2, skills: {} };
  for (const s of SKILLS) {
    fs.mkdirSync(path.join(raiz, '.agents', 'skills', s), { recursive: true });
    fs.writeFileSync(path.join(raiz, '.agents', 'skills', s, 'SKILL.md'), `---\nname: ${s}\n---\n`);
    lock.skills[s] = { source: 'fixture/teste', commit: 'a'.repeat(40) };
  }
  fs.writeFileSync(path.join(raiz, 'skills-lock.json'), JSON.stringify(lock));
  git(['add', '-A']);
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'skills']);
  fs.writeFileSync(path.join(raiz, 'a.txt'), 'um\n');
  git(['add', 'a.txt']);
});

afterEach(() => {
  fs.rmSync(raiz, { recursive: true, force: true });
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('feliz: revisor com as skills do lock carregadas e bloqueantes 0 grava o marcador', () => {
  const v = decidir(payload());
  assert.equal(v.acao, 'registrado', v.motivo);
  assert.equal(temMarcador(), true);
});

// claude-api (decisão do mantenedor, 2026-12-18): o hook usa a mesma skillsObrigatorias do script.
function comClaudeApiNoLock() {
  const lock = JSON.parse(fs.readFileSync(path.join(raiz, 'skills-lock.json'), 'utf8'));
  lock.skills['claude-api'] = { source: 'fixture/teste', commit: 'a'.repeat(40) };
  fs.writeFileSync(path.join(raiz, 'skills-lock.json'), JSON.stringify(lock));
  git(['add', 'skills-lock.json']);
}

test('feliz: stage só Rust com claude-api no lock registra sem o revisor carregá-la', () => {
  comClaudeApiNoLock();
  fs.writeFileSync(path.join(raiz, 'lib.rs'), 'pub fn f() {}\n');
  git(['add', 'lib.rs']);
  const v = decidir(payload());
  assert.equal(v.acao, 'registrado', v.motivo);
});

test('infeliz: código com linha Anthropic e claude-api no lock não registra sem o revisor carregá-la', () => {
  comClaudeApiNoLock();
  fs.mkdirSync(path.join(raiz, '.claude', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(raiz, '.claude', 'hooks', 'x.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(raiz, 'lib.rs'), 'const K: &str = "claude-opus-5-5";\n');
  git(['add', '.claude/hooks/x.js', 'lib.rs']);
  const v = decidir(payload());
  assert.equal(v.acao, 'nao-registrar');
  assert.match(v.motivo, /skills do lock não carregadas pelo revisor: claude-api/);
});

test('feliz: stage só de config de agente não grava marcador (nada de código a revisar)', () => {
  git(['rm', '-q', '--cached', 'a.txt']);
  fs.rmSync(path.join(raiz, 'a.txt'));
  fs.mkdirSync(path.join(raiz, '.claude', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(raiz, '.claude', 'hooks', 'x.js'), 'module.exports = 1;\n');
  git(['add', '.claude/hooks/x.js']);
  const v = decidir(payload());
  assert.equal(v.acao, 'nao-registrar');
  assert.match(v.motivo, /nada de código para revisar/);
});

test('feliz: Read de SKILL.md também conta como carregada', () => {
  const linhas = SKILLS.slice(1).map((s) => JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: `${raiz}/.agents/skills/${s}/SKILL.md` } }] },
  }));
  const p = path.join(tmp, 'read.jsonl');
  fs.writeFileSync(p, [JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: `${raiz}/.agents/skills/differential-review/SKILL.md` } }] } }), ...linhas].join('\n'));
  assert.equal(decidir(payload({ agent_transcript_path: p })).acao, 'registrado');
});

function linhaBash(comando) {
  return JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: comando } }] },
  });
}

function transcriptBash(nomeArquivo, comandos) {
  const p = path.join(tmp, nomeArquivo);
  fs.writeFileSync(p, comandos.map(linhaBash).join('\n') + '\n');
  return p;
}

test('feliz: Bash com rtk read único de cada SKILL.md conta as 5 skills como carregadas', () => {
  const p = transcriptBash('rtk-read.jsonl', SKILLS.map((s) => `rtk read /home/ubuntu/phati-dev/.agents/skills/${s}/SKILL.md`));
  const achadas = skillsCarregadas(p);
  assert.deepEqual([...achadas].sort(), [...SKILLS].sort());
  assert.equal(achadas.size, 5);
});

test('feliz: Bash com rtk read e flag (-n) também conta como carregada', () => {
  const p = transcriptBash('rtk-read-flag.jsonl', SKILLS.map((s) => `rtk read -n .agents/skills/${s}/SKILL.md`));
  const achadas = skillsCarregadas(p);
  assert.deepEqual([...achadas].sort(), [...SKILLS].sort());
});

test('infeliz: comandos que não são rtk read único de SKILL.md não contam', () => {
  const comandos = [
    'cat .agents/skills/x/SKILL.md',
    'echo .agents/skills/x/SKILL.md',
    'rtk read a/SKILL.md; echo .agents/skills/x/SKILL.md',
    'rtk read .agents/skills/x/SKILL.md | head',
    'rtk read .agents/skills/x/OUTRO.md',
    'rtk grep -n x .agents/skills/x/SKILL.md',
    'rtk read .agents/skills/x/SKILL.md && echo ok',
    'rtk read .agents/skills/x/SKILL.md > /tmp/x',
    'rtk read $(echo .agents/skills/x/SKILL.md)',
    'rtk read .agents/skills/x/SKILL.md\necho ok',
  ];
  const p = transcriptBash('rtk-read-negativo.jsonl', comandos);
  const achadas = skillsCarregadas(p);
  assert.equal(achadas.has('x'), false);
  assert.equal(achadas.size, 0);
});

test('feliz: caso original (Bash rtk read nas 5 skills) leva decidir a registrar', () => {
  const p = transcriptBash('rtk-read-decidir.jsonl', SKILLS.map((s) => `rtk read /home/ubuntu/phati-dev/.agents/skills/${s}/SKILL.md`));
  const v = decidir(payload({ agent_transcript_path: p }));
  assert.equal(v.acao, 'registrado', v.motivo);
  assert.equal(temMarcador(), true);
});

test('infeliz: skill do lock sem carregamento no transcript não grava', () => {
  const linhas = SKILLS.slice(1).map((s) => JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill: s } }] },
  }));
  const p = path.join(tmp, 'falta.jsonl');
  fs.writeFileSync(p, linhas.join('\n'));
  const v = decidir(payload({ agent_transcript_path: p }));
  assert.equal(v.acao, 'nao-registrar');
  assert.match(v.motivo, /skills do lock não carregadas pelo revisor: differential-review/);
  assert.equal(temMarcador(), false);
});

test('infeliz: relatório com bloqueante não grava', () => {
  const v = decidir(payload({ last_assistant_message: 'achado crítico\nbloqueantes: 1' }));
  assert.equal(v.acao, 'nao-registrar');
  assert.match(v.motivo, /última linha "bloqueantes:"/);
  assert.equal(temMarcador(), false);
});

test('infeliz: relatório sem a linha de bloqueantes não grava (não basta o texto parecer aprovado)', () => {
  const v = decidir(payload({ last_assistant_message: 'tudo certo' }));
  assert.equal(v.acao, 'nao-registrar');
  assert.equal(temMarcador(), false);
});

test('infeliz: transcript inexistente não grava e não derruba', () => {
  const v = decidir(payload({ agent_transcript_path: path.join(tmp, 'nao-existe.jsonl') }));
  assert.equal(v.acao, 'nao-registrar');
  assert.match(v.motivo, /transcript do revisor ilegível/);
});

test('infeliz: payload sem agent_transcript_path não grava', () => {
  const v = decidir(payload({ agent_transcript_path: undefined }));
  assert.equal(v.acao, 'nao-registrar');
  assert.match(v.motivo, /sem agent_transcript_path/);
});

test('ignorar: outro agente (não é o revisor) não decide nada', () => {
  assert.deepEqual(decidir(payload({ agent_type: 'executor' })), { acao: 'ignorar' });
  assert.equal(temMarcador(), false);
});

test('ignorar: fora de repositório não decide', () => {
  const fora = fs.mkdtempSync(path.join(os.tmpdir(), 'rrs-fora-'));
  try {
    assert.deepEqual(decidir(payload({ cwd: fora })), { acao: 'ignorar' });
  } finally {
    fs.rmSync(fora, { recursive: true, force: true });
  }
});

test('skillsCarregadas: linha JSON quebrada é ignorada e Skill com prefixo de plugin conta', () => {
  const p = path.join(tmp, 'misto.jsonl');
  fs.writeFileSync(p, [
    '{quebrado',
    JSON.stringify({ message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill: 'trailofbits:sharp-edges' } }] } }),
  ].join('\n'));
  const achadas = skillsCarregadas(p);
  assert.equal(achadas.has('sharp-edges'), true);
  assert.equal(achadas.size, 1);
});

test('infeliz: relatório com bloqueantes 2 no fim e exemplo 0 no meio não grava (vale a última linha)', () => {
  const v = decidir(payload({ last_assistant_message: 'exemplo de saída limpa:\nbloqueantes: 0\nachado real\nbloqueantes: 2' }));
  assert.equal(v.acao, 'nao-registrar');
  assert.equal(temMarcador(), false);
});

test('feliz: relatório com exemplo bloqueantes 2 no meio e 0 no fim grava (vale a última linha)', () => {
  const v = decidir(payload({ last_assistant_message: 'exemplo: bloqueantes: 2 seria bloqueio\nachados revisados\nbloqueantes: 0' }));
  assert.equal(v.acao, 'registrado', v.motivo);
});

test('bloqueantesDoRelatorio: sem linha devolve null', () => {
  const { bloqueantesDoRelatorio } = require('./revisor-registro-stop.js');
  assert.equal(bloqueantesDoRelatorio('sem linha'), null);
});

// Projeto real com worktree (git worktree add): o cwd do hook é o tree principal e o revisor revisa o worktree.
function gitEm(dir, args) {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')} em ${dir} falhou: ${r.stderr}`);
  return r.stdout;
}

function criarRepo(prefixo) {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefixo)));
  gitEm(d, ['init', '-q']);
  gitEm(d, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'base']);
  return d;
}

function instalarLockESkills(dir) {
  const lock = { version: 2, skills: {} };
  for (const s of SKILLS) {
    fs.mkdirSync(path.join(dir, '.agents', 'skills', s), { recursive: true });
    fs.writeFileSync(path.join(dir, '.agents', 'skills', s, 'SKILL.md'), `---\nname: ${s}\n---\n`);
    lock.skills[s] = { source: 'fixture/teste', commit: 'a'.repeat(40) };
  }
  fs.writeFileSync(path.join(dir, 'skills-lock.json'), JSON.stringify(lock));
  // Commitado como no repositório real: lock e skills rastreados, fora do stage (arquivo não rastreado nega o registro).
  gitEm(dir, ['add', '-A']);
  gitEm(dir, ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'skills']);
}

function transcriptCompleto(dir) {
  const p = path.join(dir, 'transcript-revisor.jsonl');
  fs.writeFileSync(p, SKILLS.map((s) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill: s } }] } })).join('\n'));
  return p;
}

function comWorktree(fn) {
  const base = criarRepo('rrs-base-');
  const wt = path.join(path.dirname(base), `${path.basename(base)}-wt`);
  const outro = criarRepo('rrs-outro-');
  try {
    gitEm(base, ['worktree', 'add', '-q', '-b', 'feat-revisada', wt]);
    instalarLockESkills(wt);
    fs.writeFileSync(path.join(wt, 'a.txt'), 'um\n');
    gitEm(wt, ['add', 'a.txt']);
    fn({ base, wt, outro, transcript: transcriptCompleto(base) });
  } finally {
    fs.rmSync(wt, { recursive: true, force: true });
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(outro, { recursive: true, force: true });
  }
}

test('feliz (worktree real): repositorio do relatório aponta o worktree, o marcador vai para o git-dir dele', () => {
  comWorktree(({ base, wt, transcript }) => {
    const v = decidir({
      agent_type: AGENTE_TESTE,
      cwd: base,
      agent_transcript_path: transcript,
      last_assistant_message: `achados revisados\nrepositorio: ${wt}\nbloqueantes: 0`,
    });
    assert.equal(v.acao, 'registrado', v.motivo);
    assert.equal(verificar(wt).ok, true);
    assert.equal(fs.existsSync(path.join(base, '.git', 'revisao-pre-commit')), false, 'o marcador não vai ao tree principal');
  });
});

test('infeliz: repositorio de outro projeto não grava', () => {
  comWorktree(({ base, outro, transcript }) => {
    const v = decidir({ agent_type: AGENTE_TESTE, cwd: base, agent_transcript_path: transcript, last_assistant_message: `repositorio: ${outro}\nbloqueantes: 0` });
    assert.equal(v.acao, 'nao-registrar');
    assert.match(v.motivo, /é de outro projeto/);
  });
});

test('infeliz: caminho de repositorio inexistente não grava', () => {
  comWorktree(({ base, transcript }) => {
    const v = decidir({ agent_type: AGENTE_TESTE, cwd: base, agent_transcript_path: transcript, last_assistant_message: `repositorio: ${base}-nao-existe\nbloqueantes: 0` });
    assert.equal(v.acao, 'nao-registrar');
    assert.match(v.motivo, /não existe/);
  });
});

test('infeliz: repositorio que é subdiretório, não raiz de worktree, não grava', () => {
  comWorktree(({ base, wt, transcript }) => {
    const sub = path.join(wt, 'sub');
    fs.mkdirSync(sub);
    const v = decidir({ agent_type: AGENTE_TESTE, cwd: base, agent_transcript_path: transcript, last_assistant_message: `repositorio: ${sub}\nbloqueantes: 0` });
    assert.equal(v.acao, 'nao-registrar');
    assert.match(v.motivo, /não é raiz de worktree/);
  });
});

test('sem linha repositorio: usa o cwd do hook (comportamento anterior)', () => {
  comWorktree(({ base, transcript }) => {
    const v = decidir({ agent_type: AGENTE_TESTE, cwd: base, agent_transcript_path: transcript, last_assistant_message: 'bloqueantes: 0' });
    assert.equal(v.acao, 'nao-registrar');
    assert.doesNotMatch(v.motivo, /outro projeto|não existe|raiz de worktree/);
  });
});

test('rastro (feliz): ultimo-evento.json no git-dir do worktree registra a decisão registrado', () => {
  comWorktree(({ base, wt, transcript }) => {
    const v = decidir({ agent_type: AGENTE_TESTE, cwd: base, agent_transcript_path: transcript, last_assistant_message: `repositorio: ${wt}\nbloqueantes: 0` });
    const arquivo = gravarRastro({ agent_type: AGENTE_TESTE, cwd: base }, v);
    assert.ok(arquivo && arquivo.endsWith(path.join('revisao-pre-commit', 'ultimo-evento.json')), arquivo);
    assert.ok(arquivo.includes(path.basename(wt)), 'rastro no git-dir do worktree: ' + arquivo);
    const r = JSON.parse(fs.readFileSync(arquivo, 'utf8'));
    assert.equal(r.acao, 'registrado');
    assert.equal(r.agent_type, AGENTE_TESTE);
    assert.ok(r.data);
  });
});

test('rastro (infeliz): recusa grava o motivo no git-dir do cwd', () => {
  comWorktree(({ base, outro, transcript }) => {
    const v = decidir({ agent_type: AGENTE_TESTE, cwd: base, agent_transcript_path: transcript, last_assistant_message: `repositorio: ${outro}\nbloqueantes: 0` });
    const arquivo = gravarRastro({ agent_type: AGENTE_TESTE, cwd: base }, v);
    const r = JSON.parse(fs.readFileSync(arquivo, 'utf8'));
    assert.equal(r.acao, 'nao-registrar');
    assert.match(r.motivo, /outro projeto/);
  });
});

test('rastro (sem efeito): outro agente não grava rastro', () => {
  comWorktree(({ base }) => {
    const v = decidir({ agent_type: 'executor', cwd: base });
    assert.equal(gravarRastro({ agent_type: 'executor', cwd: base }, v), null);
  });
});

test('feliz: last_assistant_message vazio, relatório no SubagentHandback do transcript: grava (ferramenta de entrega)', () => {
  comWorktree(({ base, wt }) => {
    const p = path.join(path.dirname(base), `${path.basename(base)}-handback.jsonl`);
    const linhas = SKILLS.map((s) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill: s } }] } }));
    linhas.push(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'SubagentHandback', input: { message: `achados: zero\nrepositorio: ${wt}\nbloqueantes: 0` } }] } }));
    fs.writeFileSync(p, linhas.join('\n'));
    try {
      const v = decidir({ agent_type: AGENTE_TESTE, cwd: base, agent_transcript_path: p, last_assistant_message: '' });
      assert.equal(v.acao, 'registrado', v.motivo);
      assert.equal(verificar(wt).ok, true);
    } finally {
      fs.rmSync(p, { force: true });
    }
  });
});

// Transcript com o relatório entregue por SubagentHandback (ferramenta de entrega) e skills do lock carregadas.
function transcriptComHandbacks(dir, nome, relatorios) {
  const p = path.join(dir, nome);
  const linhas = SKILLS.map((s) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Skill', input: { skill: s } }] } }));
  for (const r of relatorios) {
    linhas.push(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'SubagentHandback', input: { message: r } }] } }));
  }
  fs.writeFileSync(p, linhas.join('\n'));
  return p;
}

function comHandbacks(relatorios, fn) {
  comWorktree(({ base, wt }) => {
    const p = transcriptComHandbacks(path.dirname(base), `${path.basename(base)}-hb.jsonl`, relatorios.map((r) => r.replace('REPO', wt)));
    try {
      fn({ base, wt, p });
    } finally {
      fs.rmSync(p, { force: true });
    }
  });
}

test('infeliz (handback): relatório entregue com bloqueantes 2 não grava', () => {
  comHandbacks(['achado grave\nrepositorio: REPO\nbloqueantes: 2'], ({ base, p, wt }) => {
    const v = decidir({ agent_type: AGENTE_TESTE, cwd: base, agent_transcript_path: p, last_assistant_message: '' });
    assert.equal(v.acao, 'nao-registrar');
    assert.match(v.motivo, /última linha "bloqueantes:"/);
    assert.equal(verificar(wt).ok, false);
  });
});

test('infeliz (handback): last_assistant_message vazio e transcript sem SubagentHandback não grava', () => {
  comWorktree(({ base, transcript }) => {
    instalarLockESkills(base);
    const v = decidir({ agent_type: AGENTE_TESTE, cwd: base, agent_transcript_path: transcript, last_assistant_message: '' });
    assert.equal(v.acao, 'nao-registrar');
    assert.match(v.motivo, /última linha "bloqueantes:"/);
  });
});

test('infeliz (handback): vários relatórios, o primeiro 0 e o último 2 → não grava (vale o último)', () => {
  comHandbacks(['rodada anterior\nrepositorio: REPO\nbloqueantes: 0', 'rodada final\nrepositorio: REPO\nbloqueantes: 2'], ({ base, p }) => {
    const v = decidir({ agent_type: AGENTE_TESTE, cwd: base, agent_transcript_path: p, last_assistant_message: '' });
    assert.equal(v.acao, 'nao-registrar');
  });
});

test('feliz (handback): vários relatórios, o primeiro 2 e o último 0 → grava (vale o último)', () => {
  comHandbacks(['rodada anterior\nrepositorio: REPO\nbloqueantes: 2', 'rodada final\nrepositorio: REPO\nbloqueantes: 0'], ({ base, p, wt }) => {
    const v = decidir({ agent_type: AGENTE_TESTE, cwd: base, agent_transcript_path: p, last_assistant_message: '' });
    assert.equal(v.acao, 'registrado', v.motivo);
    assert.equal(verificar(wt).ok, true);
  });
});

test('decidir: transcript ilegível sem texto final lança (falha fechada, sem marcador)', () => {
  comWorktree(({ base, wt }) => {
    assert.throws(() => decidir({ agent_type: AGENTE_TESTE, cwd: base, agent_transcript_path: path.join(os.tmpdir(), 'nao-existe-rrs.jsonl'), last_assistant_message: '' }), /ENOENT/);
    assert.equal(fs.existsSync(path.join(base, '.git', 'revisao-pre-commit')), false);
    assert.equal(verificar(wt).ok, false);
  });
});

test('relatorioHandback: transcript ilegível lança erro na própria função', () => {
  const { relatorioHandback } = require('./revisor-registro-stop.js');
  assert.throws(() => relatorioHandback(path.join(os.tmpdir(), 'nao-existe-rrs.jsonl')), /ENOENT/);
});

// Registro por delta (scripts/revisao-delta.js): gravado ao fim de toda revisão com as skills carregadas.
const { lerRegistro, treeAtual } = require(path.join(__dirname, '..', '..', 'scripts', 'revisao-delta.js'));

test('registro por delta (feliz): revisão aprovada grava ultima-revisao.json com a árvore do stage', () => {
  comWorktree(({ base, wt, transcript }) => {
    const v = decidir({ agent_type: AGENTE_TESTE, cwd: base, agent_transcript_path: transcript, last_assistant_message: `repositorio: ${wt}\nbloqueantes: 0` });
    assert.equal(v.acao, 'registrado', v.motivo);
    const reg = lerRegistro(wt);
    assert.ok(reg, 'registro ausente');
    assert.equal(reg.tree, treeAtual(wt).tree);
    assert.deepEqual(reg.achadosAbertos, []);
    assert.equal(reg.revisaoCompleta, false);
  });
});

test('registro por delta (infeliz): revisão bloqueada grava o registro com o achado aberto e não grava marcador', () => {
  comWorktree(({ base, wt, transcript }) => {
    const msg = `achado: a.txt:1 | sharp-edges | erro de uso | bloqueante: sim\nrepositorio: ${wt}\nbloqueantes: 1`;
    const v = decidir({ agent_type: AGENTE_TESTE, cwd: base, agent_transcript_path: transcript, last_assistant_message: msg });
    assert.equal(v.acao, 'nao-registrar');
    assert.match(v.motivo, /achados abertos: a\.txt/);
    const reg = lerRegistro(wt);
    assert.deepEqual(reg.achadosAbertos.map((a) => a.arquivo), ['a.txt']);
    assert.equal(verificar(wt).ok, false);
  });
});

test('registro por delta (infeliz): achado aberto de arquivo que mudou, não declarado corrigido, não libera mesmo com bloqueantes 0', () => {
  comWorktree(({ base, wt, transcript }) => {
    const bloqueada = `achado: a.txt:1 | sharp-edges | erro | bloqueante: sim\nrepositorio: ${wt}\nbloqueantes: 1`;
    decidir({ agent_type: AGENTE_TESTE, cwd: base, agent_transcript_path: transcript, last_assistant_message: bloqueada });
    fs.writeFileSync(path.join(wt, 'a.txt'), 'dois\n');
    gitEm(wt, ['add', 'a.txt']);
    const v = decidir({ agent_type: AGENTE_TESTE, cwd: base, agent_transcript_path: transcript, last_assistant_message: `repositorio: ${wt}\nbloqueantes: 0` });
    assert.equal(v.acao, 'nao-registrar');
    assert.match(v.motivo, /achados abertos: a\.txt/);
    assert.equal(verificar(wt).ok, false);
  });
});

test('registro por delta (feliz): achado aberto declarado corrigido libera a aprovação no delta', () => {
  comWorktree(({ base, wt, transcript }) => {
    const bloqueada = `achado: a.txt:1 | sharp-edges | erro | bloqueante: sim\nrepositorio: ${wt}\nbloqueantes: 1`;
    decidir({ agent_type: AGENTE_TESTE, cwd: base, agent_transcript_path: transcript, last_assistant_message: bloqueada });
    fs.writeFileSync(path.join(wt, 'a.txt'), 'dois\n');
    gitEm(wt, ['add', 'a.txt']);
    const v = decidir({ agent_type: AGENTE_TESTE, cwd: base, agent_transcript_path: transcript, last_assistant_message: `corrigido: a.txt\nrepositorio: ${wt}\nbloqueantes: 0` });
    assert.equal(v.acao, 'registrado', v.motivo);
    assert.equal(verificar(wt).ok, true);
  });
});

// Sessão com cwd fora de qualquer repositório (pasta da thread do Orca): o hook do projeto registra o worktree
// indicado no relatório. O projeto é uma cópia do hook e dos scripts que ele importa, com worktree revisado.
const ARQUIVOS_DO_HOOK = ['scripts/revisao-pre-commit.js', 'scripts/revisao-delta.js', '.claude/hooks/ler-payload.js', '.claude/hooks/revisor-registro-stop.js'];

function projetoComHook(fn) {
  const proj = criarRepo('rrs-proj-');
  const wt = path.join(path.dirname(proj), `${path.basename(proj)}-wt`);
  const fora = fs.mkdtempSync(path.join(os.tmpdir(), 'rrs-fora-'));
  try {
    for (const rel of ARQUIVOS_DO_HOOK) {
      fs.mkdirSync(path.dirname(path.join(proj, rel)), { recursive: true });
      fs.copyFileSync(path.join(__dirname, '..', '..', rel), path.join(proj, rel));
    }
    gitEm(proj, ['add', '-A']);
    gitEm(proj, ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'hook']);
    gitEm(proj, ['worktree', 'add', '-q', '-b', 'feat-fora', wt]);
    instalarLockESkills(wt);
    fs.writeFileSync(path.join(wt, 'a.txt'), 'um\n');
    gitEm(wt, ['add', 'a.txt']);
    const hook = require(path.join(proj, '.claude', 'hooks', 'revisor-registro-stop.js'));
    fn({ proj, wt, fora, hook, transcript: transcriptCompleto(fora) });
  } finally {
    fs.rmSync(wt, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
    fs.rmSync(fora, { recursive: true, force: true });
  }
}

test('feliz (cwd fora do repo): o hook do projeto registra o marcador do worktree revisado', () => {
  projetoComHook(({ wt, fora, hook, transcript }) => {
    const v = hook.decidir({ agent_type: AGENTE_TESTE, cwd: fora, agent_transcript_path: transcript, last_assistant_message: `repositorio: ${wt}\nbloqueantes: 0` });
    assert.equal(v.acao, 'registrado', v.motivo);
    assert.equal(verificar(wt).ok, true);
  });
});

test('infeliz (cwd fora do repo): repositorio de outro projeto não grava', () => {
  projetoComHook(({ fora, hook, transcript }) => {
    const outro = criarRepo('rrs-outro-');
    try {
      const v = hook.decidir({ agent_type: AGENTE_TESTE, cwd: fora, agent_transcript_path: transcript, last_assistant_message: `repositorio: ${outro}\nbloqueantes: 0` });
      assert.equal(v.acao, 'nao-registrar');
      assert.match(v.motivo, /é de outro projeto/);
    } finally {
      fs.rmSync(outro, { recursive: true, force: true });
    }
  });
});
