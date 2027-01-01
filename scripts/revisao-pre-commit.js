#!/usr/bin/env node
// Marcador da revisão pré-commit (AGENTS.md §Git). Liga o diff staged ao registro da revisão e às
// versões das skills aplicadas.
//
// Lista e versões vêm do skills-lock.json (dinâmico: nenhuma lista de skills ou SHA no código).
// Cada skill da lista tem origem resolvida em tempo de execução:
//   - `.agents/skills/<skill>/SKILL.md` com entrada no lock: origem `skills-lock` (fonte e commit do
//     lock) ou, para `source: "local"`, `local` (SHA-256 do SKILL.md, manutenção manual);
//   - sem cópia em .agents/skills: plugin user-level em ~/.claude/plugins/installed_plugins.json
//     com `skills/<skill>/SKILL.md` no installPath (origem `plugin-user`, gitCommitSha).
//
// O revisor-pre-commit (.claude/agents/revisor-pre-commit.md) roda as skills do lock sobre
// `git diff --cached`; o hook SubagentStop chama `registrar`, que grava o SHA-256 do diff staged, as origens e a data.
// `verificar` (gate PreToolUse e .githooks/pre-commit) libera só se o hash do stage for o do marcador,
// zero bloqueante, e cada origem atual for a registrada (mesma fonte e mesmo SHA). Skill trocada nega.
//
// Uso (na raiz do repositório): node scripts/revisao-pre-commit.js verificar
// rc 0 = ok; rc 1 = revisão ausente ou vencida; rc 2 = uso ou fora de repositório.
// O registro (`registrar`) não tem subcomando de CLI: só o hook SubagentStop (.claude/hooks/revisor-registro-stop.js)
// importa a função e grava o marcador.
//
// Chave do marcador: a raiz do repositório (o registrador não conhece a sessão).
//
// Ferramenta de agente e hook (config do agente e os scripts só de hooks/agentes, em `CAMINHOS_CONFIG_AGENTE`) fica
// fora da revisão: o hash e o diff do revisor usam o pathspec dessa lista. Stage só com ferramenta passa sem marcador.
//
// shortcut: o marcador prova o registro com o hash e as origens certas, não que as skills foram lidas;
//   a leitura é disciplina do revisor. Upgrade: o revisor gravar o relatório das skills e o registro
//   conferir o trecho.
// shortcut: o hash cobre o stage, não a árvore. O gate nega mudança fora do stage (git diff sem
//   --cached não vazio), o que fecha `git commit -a` e commit por caminho.
//
// Marcador em <git-dir>/revisao-pre-commit/<hash-do-diff>.json, gravação atômica (tmp + rename).
// Vale por diff (o hash é o nome do arquivo), por worktree (git-dir) e não vaza entre repositórios.

'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const sha256 = (dados) => crypto.createHash('sha256').update(dados).digest('hex');

// Diretórios fixos e não graváveis por usuário comum. Comando externo sai daqui, nunca de um PATH livre.
const DIRS_FIXOS = ['/usr/local/bin', '/usr/bin', '/bin'];

// Diretório do node que roda este script (o do setup-node no CI, o do nvm localmente) vem antes dos fixos:
// lá estão npx e o `#!/usr/bin/env node` deles. Medido (2026-12-11): git, npx, gh e node em /usr/bin.
const dirsDeBusca = () => [path.dirname(process.execPath), ...DIRS_FIXOS];

// Caminho absoluto de um comando externo nos diretórios de busca, ou null se não existe.
function executavel(nome) {
  for (const dir of dirsDeBusca()) {
    const p = path.join(dir, nome);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

// Ambiente do filho: o do pai com PATH fixo. O PATH de quem chamou não entra no comando externo.
function ambienteFixo(base = process.env) {
  return { ...base, PATH: dirsDeBusca().join(path.delimiter) };
}

function git(cwd, args) {
  const bin = executavel('git');
  if (!bin) return { status: -1, out: Buffer.alloc(0) };
  const r = spawnSync(bin, args, { cwd, env: ambienteFixo(), maxBuffer: 512 * 1024 * 1024 });
  return { status: r.error ? -1 : r.status, out: r.stdout || Buffer.alloc(0) };
}

// Raiz real do repositório, ou null (fora de repositório).
function raizRepo(cwd) {
  const r = git(cwd, ['rev-parse', '--show-toplevel']);
  if (r.status !== 0) return null;
  return fs.realpathSync(r.out.toString('utf8').trim());
}

// Entradas do skills-lock.json (objeto skill -> entrada), ou null se ausente ou ilegível.
function lerLock(raiz) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(raiz, 'skills-lock.json'), 'utf8'));
    return j?.skills && typeof j.skills === 'object' ? j.skills : null;
  } catch {
    return null;
  }
}

// Ferramenta de agente e hook (decisão do mantenedor, 2026-12-18): fica fora da revisão, do hash do marcador e do
// diff do delta. Inclui a config do agente (.claude, .agents, .githooks, AGENTS.md, CLAUDE.md) e os scripts em
// scripts/ que só servem a hooks, gates e agentes, com seus testes. Scripts usados pelo produto ou pelo CI
// (.github, package.json, turbo.json, servidor/, apps/, crates/) ficam na revisão. Fonte única destes caminhos;
// os pathspecs de exclusão do git saem daqui. Caminho de diretório exclui tudo abaixo dele. Espelhado em
// AGENTS.md §Review guidelines, .coderabbit.yaml e .sonarcloud.properties (mesmo conjunto).
const CAMINHOS_CONFIG_AGENTE = [
  '.claude', '.agents', '.githooks', 'AGENTS.md', 'CLAUDE.md',
  'scripts/revisao-pre-commit.js', 'scripts/revisao-pre-commit.test.js',
  'scripts/revisao-delta.js', 'scripts/revisao-delta.test.js',
  'scripts/fase-sem-pendencia.js', 'scripts/fase-sem-pendencia.test.js',
  'scripts/codex-hooks.json',
  'scripts/phati-executor-deepseek', 'scripts/phati-executor-gemini', 'scripts/phati-executor-hermes',
];
const PATHSPEC_SEM_CONFIG = ['--', '.', ...CAMINHOS_CONFIG_AGENTE.map((c) => `:(exclude)${c}`)];

// Condição de claude-api (decisão do mantenedor, 2026-12-18): só é exigida quando o código revisado toca a API ou o
// SDK Anthropic (linha com `anthropic` ou modelo Claude). Config de agente não conta: já sai da revisão. Única fonte
// desta regra; o hook SubagentStop (.claude/hooks/revisor-registro-stop.js) usa skillsObrigatorias, sem lógica própria.
const SKILL_CLAUDE_API = 'claude-api';
const CLAUDE_API_LINHAS = /anthropic|claude-(opus|sonnet|haiku|fable|mythos)|@anthropic-ai\//i;

// true se o código do stage (sem config de agente) toca a API Anthropic. Falha de git lança: quem chama decide (fail-closed).
function stageTocaClaudeApi(raiz) {
  const diff = git(raiz, ['diff', '--cached', '-U0', '--no-ext-diff', '--no-textconv', ...PATHSPEC_SEM_CONFIG]);
  if (diff.status !== 0) throw new Error('git diff --cached falhou');
  return diff.out.toString('utf8').split('\n').some((l) => l.startsWith('+') && !l.startsWith('+++') && CLAUDE_API_LINHAS.test(l));
}

// Regra única de leitura das skills do lock por turno (hook SubagentStop e wrapper --revisor):
// Skill(input.skill), Read de .agents/skills/<skill>/SKILL.md, ou Bash com `rtk read` único e ancorado.
const RTK_READ_SKILL = /^rtk read( +-\S+)* +(?:"|')?(\S*\.agents\/skills\/([^/\s"']+)\/SKILL\.md)(?:"|')?$/;
const COMANDO_ENCADEADO = /[;&|`<>\r\n]|\$\(/;

function skillsDeChamadas(chamadas) {
  const achadas = new Set();
  for (const chamada of Array.isArray(chamadas) ? chamadas : []) {
    if (!chamada || typeof chamada !== 'object') continue;
    const nome = String(chamada.nome || '').replace(/^.*__/, '').toLowerCase();
    const entrada = chamada.entrada && typeof chamada.entrada === 'object' ? chamada.entrada : {};
    if (nome === 'skill' && typeof entrada.skill === 'string') achadas.add(entrada.skill.replace(/^.*:/, ''));
    if (nome === 'read' || nome === 'read_file') {
      const caminho = [entrada.file_path, entrada.filePath, entrada.path].find((v) => typeof v === 'string') || '';
      const m = caminho.match(/\.agents\/skills\/([^/]+)\/SKILL\.md$/);
      if (m) achadas.add(m[1]);
    }
    if ((nome === 'bash' || nome === 'shell') && typeof entrada.command === 'string') {
      const comando = entrada.command.trim();
      if (!COMANDO_ENCADEADO.test(comando)) {
        const m = comando.match(RTK_READ_SKILL);
        if (m) achadas.add(m[3]);
      }
    }
  }
  return achadas;
}

// Lista de skills obrigatórias = chaves do lock, menos claude-api quando o stage não a toca. Sem lock, lista vazia
// (o registro nega). Erro ao medir o stage exige todas as do lock (fail-closed: nunca menos).
function skillsObrigatorias(raiz) {
  const lock = lerLock(raiz);
  if (!lock) return [];
  const todas = Object.keys(lock);
  if (!todas.includes(SKILL_CLAUDE_API)) return todas;
  let toca;
  try {
    toca = stageTocaClaudeApi(raiz);
  } catch {
    return todas;
  }
  return toca ? todas : todas.filter((s) => s !== SKILL_CLAUDE_API);
}

// Hash do código que o commit vai gravar (sem config de agente). Mesma chamada para registrar e verificar.
function hashStaged(raiz) {
  const r = git(raiz, ['diff', '--cached', '--binary', '--no-ext-diff', '--no-textconv', ...PATHSPEC_SEM_CONFIG]);
  if (r.status !== 0) return { erro: 'git diff --cached falhou' };
  if (r.out.length === 0) return { erro: 'nada em stage' };
  return { hash: sha256(r.out) };
}

// Contagem de caminhos no stage: `total` (tudo) e `codigo` (sem config de agente). Erro de git devolve `erro`.
function stageContagem(raiz) {
  const base = ['diff', '--cached', '--name-only', '-z', '--no-ext-diff', '--no-renames'];
  const todos = git(raiz, base);
  const codigo = git(raiz, [...base, ...PATHSPEC_SEM_CONFIG]);
  if (todos.status !== 0 || codigo.status !== 0) return { erro: 'git diff --cached --name-only falhou' };
  const conta = (r) => r.out.toString('utf8').split('\0').filter(Boolean).length;
  return { total: conta(todos), codigo: conta(codigo) };
}

// Exclusão explícita do mantenedor: <git-dir>/phati-excluir-do-commit, um caminho de arquivo por linha, relativo
// à raiz. Ausente = nada excluído. Linha vazia e `#` ignoradas. Inválida (absoluta, com `..`, glob, diretório
// ou arquivo que não existe) é ignorada e continua barrando (fail-closed).
const ARQUIVO_EXCLUSAO = 'phati-excluir-do-commit';
const GLOB = /[*?[\]{}]/;

function caminhosExcluidos(raiz) {
  const r = git(raiz, ['rev-parse', '--git-dir']);
  if (r.status !== 0) return new Set();
  const gitDir = path.resolve(raiz, r.out.toString('utf8').trim());
  let texto;
  try {
    texto = fs.readFileSync(path.join(gitDir, ARQUIVO_EXCLUSAO), 'utf8');
  } catch {
    return new Set();
  }
  const aceitos = new Set();
  for (const bruta of texto.split(/\r?\n/)) {
    const linha = bruta.trim();
    if (!linha || linha.startsWith('#')) continue;
    if (path.isAbsolute(linha) || GLOB.test(linha) || linha.endsWith('/')) continue;
    const partes = linha.split('/');
    if (partes.includes('..') || partes.includes('.') || partes.includes('')) continue;
    try {
      if (!fs.statSync(path.join(raiz, linha)).isFile()) continue;
    } catch {
      continue;
    }
    aceitos.add(linha);
  }
  return aceitos;
}

// Mudança na árvore fora do stage: rastreada modificada ou arquivo novo não rastreado (sem ignorado pelo
// .gitignore). Não vazia: o commit deixaria algo de fora. Caminho excluído pelo mantenedor não conta, desde que
// não esteja no stage: se estiver, conta como qualquer outro.
// Saída com -z (NUL): sem ela o git põe o nome acentuado entre aspas com escape octal e a comparação com a
// exclusão (nome literal) não casa. Config de agente fora do stage não conta (CAMINHOS_CONFIG_AGENTE).
function mudancaForaDoStage(raiz) {
  const r = git(raiz, ['diff', '--name-only', '-z', '--no-ext-diff', '--no-renames', ...PATHSPEC_SEM_CONFIG]);
  if (r.status !== 0) return { erro: 'git diff falhou' };
  const novos = git(raiz, ['ls-files', '--others', '--exclude-standard', '-z', ...PATHSPEC_SEM_CONFIG]);
  if (novos.status !== 0) return { erro: 'git ls-files falhou' };
  const staged = git(raiz, ['diff', '--cached', '--name-only', '-z', '--no-ext-diff', '--no-renames']);
  if (staged.status !== 0) return { erro: 'git diff --cached falhou' };
  const excluidos = caminhosExcluidos(raiz);
  const lista = (saida) => saida.toString('utf8').split('\0').filter(Boolean);
  const noStage = new Set(lista(staged.out));
  const pendentes = [...lista(r.out), ...lista(novos.out)].filter((p) => !(excluidos.has(p) && !noStage.has(p)));
  return { existe: pendentes.length > 0 };
}

// Plugin user-level que traz a skill: entrada de installed_plugins.json cujo installPath tem o SKILL.md.
function pluginUserDaSkill(skill) {
  let registro;
  try {
    registro = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude', 'plugins', 'installed_plugins.json'), 'utf8'));
  } catch {
    return null;
  }
  for (const [chave, entradas] of Object.entries(registro?.plugins || {})) {
    for (const e of Array.isArray(entradas) ? entradas : []) {
      if (e?.installPath && fs.existsSync(path.join(e.installPath, 'skills', skill, 'SKILL.md'))) {
        return { origem: 'plugin-user', fonte: chave, sha: e.gitCommitSha || null };
      }
    }
  }
  return null;
}

// Origem atual da skill: `.agents/skills` com entrada no lock, senão plugin user-level. Null se nenhuma.
function origemDaSkill(raiz, skill) {
  const entrada = lerLock(raiz)?.[skill];
  if (!entrada) return null;
  const skillMd = path.join(raiz, '.agents', 'skills', skill, 'SKILL.md');
  if (fs.existsSync(skillMd)) {
    if (entrada.source === 'local') return { origem: 'local', fonte: entrada.fonteRef || 'local', sha: sha256(fs.readFileSync(skillMd)) };
    if (entrada.commit) return { origem: 'skills-lock', fonte: entrada.source, sha: entrada.commit, computedHash: entrada.computedHash || null };
    return null;
  }
  return pluginUserDaSkill(skill);
}

// Regra mínima do conjunto de skills (não é lista: a lista é a do lock). Tem de haver karpathy-guidelines e
// ao menos uma das três de revisão de código.
const OBRIGATORIA_KARPATHY = 'karpathy-guidelines';
const REVISAO_CODIGO = ['differential-review', 'sharp-edges', 'insecure-defaults'];

function minimoDoLock(obrigatorias) {
  if (!obrigatorias.includes(OBRIGATORIA_KARPATHY)) return `lock sem ${OBRIGATORIA_KARPATHY}`;
  if (!obrigatorias.some((s) => REVISAO_CODIGO.includes(s))) return `lock sem skill de revisão (${REVISAO_CODIGO.join(', ')})`;
  return null;
}

// Hash do skills-lock.json inteiro: mudou o lock, a revisão vence (skill atualizada → revisar de novo).
function hashLock(raiz) {
  try {
    return sha256(fs.readFileSync(path.join(raiz, 'skills-lock.json')));
  } catch {
    return null;
  }
}

// Marcador no git-dir do repositório: <git-dir>/revisao-pre-commit/<hash-do-diff>.json. Por hash do diff,
// então marcador de outro diff não vale; fica no git-dir, então não vaza entre repositórios.
function arquivoEstado(raiz, hash) {
  const r = git(raiz, ['rev-parse', '--git-dir']);
  if (r.status !== 0) return null;
  const gitDir = path.resolve(raiz, r.out.toString('utf8').trim());
  return path.join(gitDir, 'revisao-pre-commit', `${hash}.json`);
}

function registrar(raiz, { skills, bloqueantes, executor, modelo, data = new Date().toISOString() }) {
  if (bloqueantes !== 0) {
    return { ok: false, motivo: `achados bloqueantes: ${bloqueantes}. Corrija e rode a revisão de novo; sem zero bloqueante não há marcador.` };
  }
  const obrigatorias = skillsObrigatorias(raiz);
  if (!obrigatorias.length) return { ok: false, motivo: 'skills-lock.json ausente ou sem skills: não há lista de skills obrigatórias' };
  const minimo = minimoDoLock(obrigatorias);
  if (minimo) return { ok: false, motivo: minimo };
  const faltam = obrigatorias.filter((s) => !skills.includes(s));
  if (faltam.length) return { ok: false, motivo: `skills não aplicadas: ${faltam.join(', ')}` };
  const origens = {};
  const ausentes = [];
  for (const s of obrigatorias) {
    const o = origemDaSkill(raiz, s);
    if (o) origens[s] = o;
    else ausentes.push(s);
  }
  if (ausentes.length) return { ok: false, motivo: `skills indisponíveis (sem .agents/skills com lock nem plugin user-level): ${ausentes.join(', ')}` };
  const fora = mudancaForaDoStage(raiz);
  if (fora.erro) return { ok: false, motivo: fora.erro };
  if (fora.existe) return { ok: false, motivo: 'há mudança fora do stage: rode git add antes de registrar' };
  const stage = stageContagem(raiz);
  if (stage.erro) return { ok: false, motivo: stage.erro };
  if (stage.total === 0) return { ok: false, motivo: 'nada em stage' };
  if (stage.codigo === 0) return { ok: false, motivo: 'stage só com config de agente: nada de código para revisar' };
  const h = hashStaged(raiz);
  if (h.erro) return { ok: false, motivo: h.erro };
  const arquivo = arquivoEstado(raiz, h.hash);
  if (!arquivo) return { ok: false, motivo: 'git-dir não lido' };
  fs.mkdirSync(path.dirname(arquivo), { recursive: true });
  const tmp = `${arquivo}.${process.pid}.tmp`;
  // Ordem por código (não por locale): o marcador é o mesmo em qualquer máquina.
  const ordenadas = [...skills].sort((a, b) => Number(a > b) - Number(a < b));
  const conteudo = { hash: h.hash, skills: ordenadas, lockHash: hashLock(raiz), origens, bloqueantes: 0, ...(executor ? { executor } : {}), ...(modelo ? { modelo } : {}), data };
  fs.writeFileSync(tmp, `${JSON.stringify(conteudo, null, 2)}\n`);
  fs.renameSync(tmp, arquivo);
  return { ok: true, hash: h.hash, arquivo, origens };
}

function verificar(raiz, escolhaExecutor) {
  const obrigatorias = skillsObrigatorias(raiz);
  if (!obrigatorias.length) return { ok: false, motivo: 'skills-lock.json ausente ou sem skills: não há lista de skills obrigatórias' };
  const minimo = minimoDoLock(obrigatorias);
  if (minimo) return { ok: false, motivo: minimo };
  const fora = mudancaForaDoStage(raiz);
  if (fora.erro) return { ok: false, motivo: fora.erro };
  if (fora.existe) return { ok: false, motivo: 'há mudança fora do stage: rode git add antes do commit' };
  const stage = stageContagem(raiz);
  if (stage.erro) return { ok: false, motivo: stage.erro };
  if (stage.total === 0) return { ok: false, motivo: 'nada em stage' };
  // Stage só com config de agente: fora da revisão, não há hash de código para conferir com o marcador.
  if (stage.codigo === 0) return { ok: true, motivo: 'stage só com config de agente: fora da revisão' };
  const h = hashStaged(raiz);
  if (h.erro) return { ok: false, motivo: h.erro };
  const arquivo = arquivoEstado(raiz, h.hash);
  if (!arquivo) return { ok: false, motivo: 'git-dir não lido' };
  let estado;
  try {
    estado = JSON.parse(fs.readFileSync(arquivo, 'utf8'));
  } catch (error_) {
    return { ok: false, motivo: error_.code === 'ENOENT' ? 'sem marcador de revisão para este diff' : 'marcador de revisão ilegível' };
  }
  const validacao = conferirMarcador(raiz, obrigatorias, h.hash, estado);
  if (!validacao.ok || !escolhaExecutor) return validacao;
  if (escolhaExecutor.invalido || !escolhaExecutor.padrao) return { ok: false, motivo: 'escolha do executor ausente ou inválida; escolha o executor' };
  const executorAtual = estado.executor === 'subagente' ? 'haiku' : estado.executor;
  if (executorAtual !== escolhaExecutor.padrao) return { ok: false, motivo: 'executor do marcador diferente da escolha atual; escolha o executor e rode a revisão de novo' };
  return validacao;
}

// Skill do lock mudou ou sumiu desde o marcador (origem, SHA ou computedHash). Sem marcada, mudou.
function skillMudou(raiz, s, marcada) {
  const atual = origemDaSkill(raiz, s);
  return !atual || !marcada || atual.origem !== marcada.origem || atual.sha !== marcada.sha
    || (atual.computedHash || null) !== (marcada.computedHash || null);
}

// Confere o marcador lido contra o stage atual, o lock e as origens de cada skill.
function conferirMarcador(raiz, obrigatorias, hash, estado) {
  if (!estado || typeof estado !== 'object') return { ok: false, motivo: 'marcador de revisão ilegível' };
  if (estado.hash !== hash) return { ok: false, motivo: 'diff mudou depois da revisão (o hash do stage não bate com o marcador)' };
  if (estado.bloqueantes !== 0) return { ok: false, motivo: 'marcador com achados bloqueantes' };
  if (estado.lockHash !== hashLock(raiz)) return { ok: false, motivo: 'skills-lock.json mudou depois da revisão: revise de novo' };
  const faltam = obrigatorias.filter((s) => !estado.skills?.includes(s));
  if (faltam.length) return { ok: false, motivo: `marcador sem as skills: ${faltam.join(', ')}` };
  const trocada = obrigatorias.find((s) => skillMudou(raiz, s, estado.origens?.[s]));
  if (trocada) return { ok: false, motivo: `skill ${trocada} mudou ou sumiu desde a revisão (origem, commit ou computedHash diferente do marcador)` };
  return { ok: true };
}

function main(argv) {
  const [sub] = argv;
  const raiz = raizRepo(process.cwd());
  if (!raiz) {
    console.error('revisão pré-commit: fora de repositório git');
    return 2;
  }
  if (sub === 'verificar') {
    const r = verificar(raiz);
    console.log(r.ok ? 'revisão pré-commit: ok' : `revisão pré-commit: ${r.motivo}`);
    return r.ok ? 0 : 1;
  }
  console.error('uso: node scripts/revisao-pre-commit.js verificar');
  return 2;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = { lerLock, skillsObrigatorias, skillsDeChamadas, stageTocaClaudeApi, minimoDoLock, raizRepo, hashStaged, stageContagem, origemDaSkill, registrar, verificar, arquivoEstado, hashLock, executavel, ambienteFixo, caminhosExcluidos, mudancaForaDoStage, git, CAMINHOS_CONFIG_AGENTE, PATHSPEC_SEM_CONFIG };
