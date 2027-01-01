#!/usr/bin/env node
// revisor-registro-stop — SubagentStop do agente revisor-pre-commit: só o hook grava o marcador.
//
// Medido (code.claude.com/docs/en/hooks.md, consultada em 2026-12-11, seção SubagentStop): o payload traz
// `agent_type`, `agent_transcript_path` (transcript do subagente, em subagents/) e `last_assistant_message`.
// Transcript em JSONL medido em ~/.claude/projects/.../subagents/*.jsonl: linhas com
// `message.content[]`, com blocos `tool_use` (`name`, `input`).
//
// Config de agente fora da revisão (CAMINHOS_CONFIG_AGENTE em scripts/revisao-pre-commit.js): só o código entra no delta e no marcador.
// Regra: registra o marcador só se (1) o transcript mostra cada skill do skills-lock.json carregada
// (chamada da ferramenta Skill com `input.skill`, Read de `.agents/skills/<skill>/SKILL.md`, ou Bash com
// `rtk read` único e ancorado desse mesmo `SKILL.md`) e (2) o último relatório do revisor traz a linha
// `bloqueantes: 0`. Senão não grava e diz o motivo em stderr.
// O agente não chama `registrar`: a gravação fica com este hook.
// Também grava o registro da revisão por delta (scripts/revisao-delta.js) a cada revisão com as skills carregadas,
// aprovada ou bloqueada; achado aberto no relatório ou da revisão anterior não corrigido impede o marcador.
//
// shortcut: o transcript é arquivo que o próprio Claude Code escreve; o agente não o edita pelas
//   ferramentas do revisor (sem Write). A linha `bloqueantes: 0` é texto do relatório, não é checada
//   contra o conteúdo da revisão. Upgrade: SubagentHandback com `tool_input.message` (doc, PostToolUse).
// Falha aberta: payload ilegível e agente que não é o revisor não decidem nada (exit 0).

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { lerPayload } = require(path.join(__dirname, 'ler-payload.js'));
const { spawnSync } = require('node:child_process');
const { raizRepo, skillsObrigatorias, registrar } = require(path.join(__dirname, '..', '..', 'scripts', 'revisao-pre-commit.js'));
const { planejarRevisao, consolidarRevisao, gravarRegistro } = require(path.join(__dirname, '..', '..', 'scripts', 'revisao-delta.js'));

const AGENTE = 'revisor-pre-commit';
// Último `bloqueantes: N` do relatório (o final vale; um 0 no meio, em exemplo, não conta).
const LINHA_BLOQUEANTES = /^bloqueantes:\s*(\d+)\s*$/gm;

function bloqueantesDoRelatorio(texto) {
  let ultimo = null;
  for (const m of texto.matchAll(LINHA_BLOQUEANTES)) ultimo = Number(m[1]);
  return ultimo;
}

// Skills do lock que aparecem no transcript: Skill (input.skill), Read ou Bash `rtk read` de
// .agents/skills/<s>/SKILL.md.
// `rtk read` no Bash: AGENTS.md §Ferramentas e T0 manda `rtk` no lugar do comando cru; medido em
// ~/.claude/projects/-home-ubuntu-phati-dev/783d8aee-2fb8-4332-bd0b-879aadf872a2/subagents/agent-a0eee964356ac34a9.jsonl:41
// (tool_use `Bash`, `input.command` com `rtk read .agents/skills/$s/SKILL.md`), o revisor lê os SKILL.md
// por `rtk read`. Só conta um comando único e ancorado, sem encadear (`;`, `&&`, `||`, `|`, redirecionamento,
// `$(`, crase ou quebra de linha), para não forjar leitura com `echo`/`cat`.
const RTK_READ_SKILL = /^rtk read( +-\S+)* +(?:"|')?(\S*\.agents\/skills\/([^/\s"']+)\/SKILL\.md)(?:"|')?$/;
const COMANDO_ENCADEADO = /[;&|`<>\r\n]|\$\(/;

function skillsCarregadas(transcriptPath) {
  const caminho = transcriptPath.startsWith('~') ? path.join(os.homedir(), transcriptPath.slice(1)) : transcriptPath;
  const linhas = fs.readFileSync(caminho, 'utf8').split('\n');
  const achadas = new Set();
  for (const linha of linhas) {
    let obj;
    try {
      obj = JSON.parse(linha);
    } catch {
      continue; // linha quebrada não derruba a leitura
    }
    const blocos = obj && obj.message && Array.isArray(obj.message.content) ? obj.message.content : [];
    for (const b of blocos) {
      if (!b || b.type !== 'tool_use' || !b.input) continue;
      if (b.name === 'Skill' && typeof b.input.skill === 'string') achadas.add(b.input.skill.replace(/^.*:/, ''));
      if (b.name === 'Read' && typeof b.input.file_path === 'string') {
        const m = b.input.file_path.match(/\.agents\/skills\/([^/]+)\/SKILL\.md$/);
        if (m) achadas.add(m[1]);
      }
      if (b.name === 'Bash' && typeof b.input.command === 'string') {
        const comando = b.input.command.trim();
        if (!COMANDO_ENCADEADO.test(comando)) {
          const m = comando.match(RTK_READ_SKILL);
          if (m) achadas.add(m[3]);
        }
      }
    }
  }
  return achadas;
}

// Repositório em que o revisor trabalhou. O revisor emite a linha `repositorio: <caminho absoluto>` (a
// última vale): o worktree revisado. O cwd do hook pode ser o tree principal, então a linha é o alvo.
// Valida que o caminho existe, é raiz de worktree e é do mesmo projeto (git-common-dir igual ao do cwd).
const LINHA_REPOSITORIO = /^repositorio:\s*(.+?)\s*$/gm;

function gitSaida(dir, args) {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

function repositorioDoRelatorio(texto, cwdHook) {
  let ultimo = null;
  for (const m of texto.matchAll(LINHA_REPOSITORIO)) ultimo = m[1];
  if (ultimo === null) return { raiz: raizRepo(cwdHook) };
  if (!fs.existsSync(ultimo)) return { motivo: 'repositorio do relatório não existe: ' + ultimo };
  const real = fs.realpathSync(ultimo);
  const topo = gitSaida(real, ['rev-parse', '--show-toplevel']);
  if (!topo || fs.realpathSync(topo) !== real) return { motivo: 'repositorio do relatório não é raiz de worktree: ' + ultimo };
  const comum = (dir) => {
    const c = gitSaida(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    return c ? fs.realpathSync(c) : null;
  };
  const comumDoRelatorio = comum(real);
  const comumDoHook = comum(cwdHook);
  if (!comumDoHook || comumDoRelatorio !== comumDoHook) return { motivo: 'repositorio do relatório é de outro projeto: ' + ultimo };
  return { raiz: real };
}

// Relatório entregue pela ferramenta SubagentHandback (medido: o texto final do subagente pode ficar vazio e o
// relatório vai no input `message` desse tool_use, no transcript). Devolve o último, ou ''.
function relatorioHandback(transcriptPath) {
  if (!transcriptPath) return '';
  const caminho = transcriptPath.startsWith('~') ? path.join(os.homedir(), transcriptPath.slice(1)) : transcriptPath;
  let ultimo = '';
  for (const linha of fs.readFileSync(caminho, 'utf8').split('\n')) {
    let obj;
    try {
      obj = JSON.parse(linha);
    } catch {
      continue;
    }
    const blocos = obj && obj.message && Array.isArray(obj.message.content) ? obj.message.content : [];
    for (const b of blocos) {
      if (b && b.type === 'tool_use' && b.name === 'SubagentHandback' && b.input && typeof b.input.message === 'string') ultimo = b.input.message;
    }
  }
  return ultimo;
}

function decidir(payload) {
  if (!payload || payload.agent_type !== AGENTE) return { acao: 'ignorar' };
  const cwdHook = payload.cwd || process.cwd();
  let texto = payload.last_assistant_message || '';
  // Sem texto final, o relatório vem do SubagentHandback do transcript. Esta leitura roda ANTES de
  // skillsCarregadas: transcript ilegível aqui lança erro sem catch. O hook então sai com erro (uncaught), sem
  // marcador e sem rastro: falha fechada. Não é tratado como "não gravar" com motivo.
  if (!texto) texto = relatorioHandback(payload.agent_transcript_path);
  const alvo = repositorioDoRelatorio(texto, cwdHook);
  if (alvo.motivo) return { acao: 'nao-registrar', motivo: alvo.motivo };
  const raiz = alvo.raiz;
  if (!raiz) return { acao: 'ignorar' };
  const obrigatorias = skillsObrigatorias(raiz);
  if (!obrigatorias.length) return { acao: 'nao-registrar', motivo: 'skills-lock.json ausente ou sem skills' };
  if (!payload.agent_transcript_path) return { acao: 'nao-registrar', motivo: 'payload sem agent_transcript_path' };
  let carregadas;
  try {
    carregadas = skillsCarregadas(payload.agent_transcript_path);
  } catch (erro) {
    return { acao: 'nao-registrar', motivo: `transcript do revisor ilegível: ${erro.code || erro.message}` };
  }
  const faltam = obrigatorias.filter((s) => !carregadas.has(s));
  if (faltam.length) return { acao: 'nao-registrar', motivo: `skills do lock não carregadas pelo revisor: ${faltam.join(', ')}` };
  // Registro por delta: gravado ao fim de toda revisão com as skills carregadas, aprovada ou bloqueada.
  const consolidado = consolidarRevisao(raiz, planejarRevisao(raiz), texto, bloqueantesDoRelatorio(texto));
  if (consolidado.erro) return { acao: 'nao-registrar', motivo: consolidado.erro };
  if (!gravarRegistro(raiz, consolidado.registro)) return { acao: 'nao-registrar', motivo: 'registro da revisão não gravado' };
  const abertos = consolidado.registro.achadosAbertos;
  if (abertos.length) return { acao: 'nao-registrar', motivo: `achados abertos: ${abertos.map((a) => a.arquivo).join(', ')}` };
  if (bloqueantesDoRelatorio(texto) !== 0) {
    return { acao: 'nao-registrar', motivo: 'última linha "bloqueantes:" do relatório ausente ou diferente de 0' };
  }
  const r = registrar(raiz, { skills: obrigatorias, bloqueantes: 0, executor: 'subagente', modelo: 'haiku' });
  if (!r.ok) return { acao: 'nao-registrar', motivo: r.motivo };
  return { acao: 'registrado', hash: r.hash, raiz };
}

if (require.main === module) {
  lerPayload((raw) => {
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      process.exit(0);
    }
    const v = decidir(payload);
    if (v.acao === 'nao-registrar') process.stderr.write(`[revisor-registro-stop] marcador não gravado: ${v.motivo}\n`);
    if (v.acao === 'registrado') process.stderr.write(`[revisor-registro-stop] marcador gravado: ${v.hash}\n`);
    if (payload.agent_type === AGENTE) gravarRastro(payload, v);
    process.exit(0);
  });
}

// Rastro do último evento do revisor: <git-dir>/revisao-pre-commit/ultimo-evento.json. Gravado sempre que o
// hook roda para o revisor, mesmo quando recusa: diz se o SubagentStop disparou e por que recusou.
// Escrita atômica (tmp + rename). Falha de escrita não derruba o hook.
function gravarRastro(payload, v) {
  if (!payload || payload.agent_type !== AGENTE) return null;
  try {
    const cwdHook = payload.cwd || process.cwd();
    const alvo = v.raiz || raizRepo(cwdHook);
    if (!alvo) return null;
    const gitDir = gitSaida(alvo, ['rev-parse', '--git-dir']);
    if (!gitDir) return null;
    const dir = path.join(path.resolve(alvo, gitDir), 'revisao-pre-commit');
    fs.mkdirSync(dir, { recursive: true });
    const arquivo = path.join(dir, 'ultimo-evento.json');
    const tmp = `${arquivo}.${process.pid}.tmp`;
    const rastro = { data: new Date().toISOString(), agent_type: payload.agent_type, cwd: cwdHook, acao: v.acao, motivo: v.motivo || null, hash: v.hash || null };
    fs.writeFileSync(tmp, `${JSON.stringify(rastro, null, 2)}\n`);
    fs.renameSync(tmp, arquivo);
    return arquivo;
  } catch {
    return null;
  }
}

module.exports = { decidir, skillsCarregadas, bloqueantesDoRelatorio, gravarRastro, relatorioHandback };
