#!/usr/bin/env node
'use strict';

// Adaptador do Hermes (Bot B, spec 018, R7 e R18). Hook `pre_tool_call` do Hermes:
// recebe o JSON do Hermes no stdin, traduz para o formato do Claude Code, roda os
// mesmos hooks PreToolUse e lê as regras `permissions.deny` e `permissions.ask` de
// .claude/settings.json (fonte única, lida a cada chamada, sem lista copiada aqui).
//
// Saída para o Hermes (formato de agent/shell_hooks.py, `_parse_pre_tool_call`):
//   deny ou exit 2 do hook  -> {"action":"block","message":...}
//   ask                     -> {"action":"approve","message":...}  (gate humano do Hermes)
//   allow                   -> nada na saída (o Hermes segue)
// Falha, timeout, JSON inválido, payload incompleto ou ferramenta sem mapeamento
// -> block (falha fechada). Config do hook no Hermes: `fail_closed: true`.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { adaptar } = require('./adaptador-executor.js');
const { lerPayload } = require('./ler-payload.js');

const RAIZ = path.resolve(__dirname, '..', '..');
const SETTINGS = path.join(RAIZ, '.claude', 'settings.json');
const PREFIXO_APROVACAO = 'APROVACAO_PENDENTE: ';
// Marca de executor do Hermes (spec 018, R19). O wrapper phati-executor-hermes abre a
// sessão com `-c phati-executor-<nonce> --create-if-missing`; o Bot B do Telegram abre
// com título próprio. `--source` não serve: o schema do Hermes só aceita os rótulos de
// `SURFACES` (cli, tui, gui, acp, tool, oneshot) e um rótulo novo falha na conexão do
// modelo (medido em 2026-12-13).
const PREFIXO_TITULO_EXECUTOR = 'phati-executor-';
// Título do wrapper: `phati-executor-<pid>-<epoch em nanossegundos>`. A forma estrita evita que um
// título automático de conversa (Telegram, LLM) caia no prefixo; somado a `title_source='user'`,
// só a sessão aberta com `-c` pelo wrapper casa.
const TITULO_EXECUTOR = new RegExp(`^${PREFIXO_TITULO_EXECUTOR}[0-9]+-[0-9]+$`);
const BANCO_ESTADO = 'state.db';
const DIR_APROVADOS = path.join('phati-executor', 'aprovados');

// Nomes de ferramenta do Hermes (conferidos em tools/terminal_tool.py e tools/builtin/files/tool.py,
// Hermes v1.0.3, commit 0d1146454c1f98757ec420f14ab480c29dc8367e) para os do Claude Code.
const MAPA = { terminal: 'Bash', write_file: 'Write', patch: 'Edit', read_file: 'Read' };

function bloqueio(message) { return { action: 'block', message: String(message || 'bloqueado sem motivo') }; }
function aprovacao(message) { return { action: 'approve', message: String(message) }; }

// Converte os argumentos do Hermes no que os hooks esperam (file_path, command).
// Argumento ausente ou de forma não prevista é erro: sem caminho medido, não há veredito.
function traduzir(entrada) {
  const nome = MAPA[entrada.tool_name];
  if (!nome) return { erro: `ferramenta sem mapeamento no adaptador: ${entrada.tool_name}` };
  const a = entrada.tool_input;
  if (nome === 'Bash') {
    if (typeof a.command !== 'string') return { erro: 'terminal sem command' };
    return { tool_name: 'Bash', tool_input: { command: a.command } };
  }
  if (typeof a.path !== 'string' || !a.path) return { erro: `${entrada.tool_name} sem path` };
  // Normaliza `~`/`~usuario`, relativo e `..` antes do casamento: o Hermes expande ao abrir, o deny não.
  const caminho = caminhoDoArquivo(a.path, entrada.cwd);
  if (nome === 'Write') return { tool_name: 'Write', tool_input: { file_path: caminho, content: a.content } };
  if (nome === 'Edit') {
    // patch em formato V4A (campo `patch`) pode mexer em vários arquivos: sem caminho único, nega.
    if (a.patch !== undefined && a.patch !== null) return { erro: 'patch V4A sem caminho único não é avaliado' };
    return { tool_name: 'Edit', tool_input: { file_path: caminho, old_string: a.old_string, new_string: a.new_string, replace_all: a.replace_all } };
  }
  return { tool_name: 'Read', tool_input: { file_path: caminho, offset: a.offset, limit: a.limit } };
}

// Glob de permissão do Claude Code para caminhos: `**/` qualquer pasta, `**` qualquer coisa,
// `*` sem barra, `[!x]` classe negada. Comando Bash usa `bashParaRegex` (`*` casa tudo).
function globParaRegex(padrao, { bash = false } = {}) {
  let r = '';
  for (let i = 0; i < padrao.length; i++) {
    const c = padrao[i];
    if (!bash && padrao.startsWith('**/', i)) { r += '(?:.*/)?'; i += 2; }
    else if (!bash && padrao.startsWith('**', i)) { r += '.*'; i += 1; }
    else if (c === '*') r += bash ? '[\\s\\S]*' : '[^/]*';
    else if (c === '?' && !bash) r += '[^/]';
    else if (c === '[' && !bash && padrao.indexOf(']', i) > i) {
      const fim = padrao.indexOf(']', i);
      const classe = padrao.slice(i + 1, fim);
      r += classe.startsWith('!') ? `[^${classe.slice(1)}]` : `[${classe}]`;
      i = fim;
    } else r += c.replace(/[.+^${}()|[\]\\/]/g, '\\$&');
  }
  return new RegExp(`^${r}$`);
}

// Padrão Bash: `prefixo:*` casa o comando e tudo que vem depois de espaço (forma do settings).
function casaBash(padrao, comando) {
  if (padrao.endsWith(':*')) {
    const base = padrao.slice(0, -2);
    return comando === base || comando.startsWith(`${base} `);
  }
  return globParaRegex(padrao, { bash: true }).test(comando);
}

// O deny/ask nativo casa cada subcomando (&&, ||, ;, |, quebra de linha). Casa o comando inteiro e cada parte.
function partesBash(comando) {
  return [comando, ...comando.split(/&&|\|\||[;|\n]/).map((p) => p.trim()).filter(Boolean)];
}

function expandeTil(valor) {
  const casa = os.homedir();
  if (valor === '~') return casa;
  if (valor.startsWith('~/')) return path.join(casa, valor.slice(2));
  // O Hermes expande `~usuario` (Path.expanduser); sem isto a regra de `~/.ssh` não casaria.
  const usuario = path.basename(casa);
  if (valor === `~${usuario}`) return casa;
  if (valor.startsWith(`~${usuario}/`)) return path.join(casa, valor.slice(usuario.length + 2));
  return valor;
}

// Caminho do arquivo como o Hermes vai abrir: `~` expandido, relativo resolvido no cwd e `..`
// normalizado. O payload do hook traz o argumento cru; sem isto `x/../.ssh/id_rsa` escapa do deny.
function caminhoDoArquivo(caminho, cwd) {
  const expandido = expandeTil(caminho);
  if (path.isAbsolute(expandido)) return path.normalize(expandido);
  if (typeof cwd === 'string' && cwd) return path.resolve(cwd, expandido);
  return path.normalize(expandido);
}

// `regra` no formato do settings: "Bash(...)", "Read(...)", "Edit(...)" ou "Write(...)" sem argumento casa a ferramenta toda.
function regraCasa(regra, ferramenta, entrada) {
  const m = /^(\w+)(?:\(([\s\S]*)\))?$/.exec(String(regra));
  if (!m || m[1] !== ferramenta) return false;
  const padrao = m[2];
  if (padrao === undefined) return true;
  if (ferramenta === 'Bash') return partesBash(entrada.command).some((p) => casaBash(padrao, p));
  if (typeof entrada.file_path !== 'string') return false;
  return globParaRegex(expandeTil(padrao)).test(entrada.file_path);
}

function lerPermissoes(settingsPath) {
  const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  const perm = settings?.permissions;
  if (!perm || !Array.isArray(perm.deny) || !Array.isArray(perm.ask)) {
    throw new Error('settings.json sem permissions.deny/ask em lista');
  }
  return perm;
}

// A marca de executor é o título da sessão, congelado na criação pelo `-c <título>` do
// wrapper (`phati-executor-<nonce>`). Não é ambiente: numa sessão anexada a um gateway já
// em execução, o ambiente do hook é o do gateway, fixo desde o start (medido em
// 2026-12-13: o gateway do Bot B tem PHATI_EXECUTOR_ATIVO e PHATI_APROVADOS herdados do
// servidor tmux, e nenhuma marca do wrapper chegaria a ele). O comando do agente não
// altera o título da própria sessão. Banco ausente, ilegível ou sem a linha = não é
// executor (falha fechada para escrita).
function dadosDaSessao(sessionId, bancoPath) {
  if (typeof sessionId !== 'string' || !sessionId) return null;
  const home = process.env.HERMES_HOME || path.join(os.homedir(), '.hermes');
  const caminho = bancoPath || path.join(home, BANCO_ESTADO);
  let banco;
  try {
    const { DatabaseSync } = require('node:sqlite');
    banco = new DatabaseSync(caminho, { readOnly: true, timeout: 1000 });
    const linha = banco.prepare('SELECT title, title_source FROM sessions WHERE id = ?').get(sessionId);
    if (!linha || typeof linha.title !== 'string') return null;
    return { titulo: linha.title, fonteDoTitulo: linha.title_source };
  } catch {
    return null;
  } finally {
    try { banco?.close(); } catch { /* conexão já fechada */ }
  }
}

function ehSessaoExecutor(dados) {
  return Boolean(dados && dados.fonteDoTitulo === 'user' && TITULO_EXECUTOR.test(dados.titulo));
}

// Comandos aprovados da sessão do executor: o wrapper grava um arquivo por título em
// `<HERMES_HOME>/phati-executor/aprovados/<título>` antes de chamar o Hermes e o apaga no fim.
// Não vem do `PHATI_APROVADOS` do gateway: numa sessão anexada, esse ambiente é o do gateway,
// compartilhado por todas as sessões (medido: Bot B carrega a variável herdada do tmux).
function comandosAprovadosDaSessao(titulo, aprovadosDir) {
  if (typeof titulo !== 'string' || !TITULO_EXECUTOR.test(titulo)) return new Set();
  const home = process.env.HERMES_HOME || path.join(os.homedir(), '.hermes');
  const base = aprovadosDir || path.join(home, DIR_APROVADOS);
  try {
    const texto = fs.readFileSync(path.join(base, titulo), 'utf8');
    return new Set(texto.split(/\r?\n/).filter(Boolean));
  } catch {
    return new Set();
  }
}

// Veredito do adaptador: null (allow), {action:'block'|'approve', message}.
function decidir(entrada, { settingsPath = SETTINGS, bancoPath, aprovadosDir } = {}) {
  if (!entrada || typeof entrada !== 'object' || Array.isArray(entrada)) return bloqueio('payload inválido');
  if (!entrada.tool_input || typeof entrada.tool_input !== 'object' || Array.isArray(entrada.tool_input)) {
    return bloqueio('payload inválido: tool_input');
  }
  if (typeof entrada.cwd !== 'string' || !entrada.cwd) return bloqueio('payload inválido: cwd');
  const t = traduzir(entrada);
  if (t.erro) return bloqueio(t.erro);
  let perm;
  try { perm = lerPermissoes(settingsPath); } catch (e) { return bloqueio(`não foi possível ler permissões: ${e.message}`); }

  const regraDeny = perm.deny.find((r) => regraCasa(r, t.tool_name, t.tool_input));
  if (regraDeny) return bloqueio(`regra deny de .claude/settings.json: ${regraDeny}`);

  const dados = dadosDaSessao(entrada.session_id, bancoPath);
  const marcaExecutor = ehSessaoExecutor(dados);
  // Fora da sessão do executor, nem a aprovação do arquivo nem a do ambiente valem: o
  // conjunto vazio fecha o `ask` do gateway compartilhado.
  const aprovados = marcaExecutor ? comandosAprovadosDaSessao(dados.titulo, aprovadosDir) : new Set();
  const hooks = adaptar({ ...entrada, ...t }, { settingsPath, marcaExecutor, aprovados });
  if (hooks.decisao === 'deny') {
    if (hooks.motivo.startsWith(PREFIXO_APROVACAO)) return aprovacao(`pedido de OK: ${hooks.motivo.slice(PREFIXO_APROVACAO.length)}`);
    return bloqueio(hooks.motivo);
  }

  const regraAsk = perm.ask.find((r) => regraCasa(r, t.tool_name, t.tool_input));
  if (regraAsk) return aprovacao(`pedido de OK: regra ask de .claude/settings.json: ${regraAsk}`);
  return null;
}

function responder(raw) {
  let entrada;
  try { entrada = JSON.parse(raw); } catch { return bloqueio('payload inválido: JSON'); }
  try { return decidir(entrada); } catch (e) { return bloqueio(`erro no adaptador do Hermes: ${e.message}`); }
}

function principal() {
  lerPayload((raw) => {
    const veredito = responder(raw);
    if (veredito) process.stdout.write(`${JSON.stringify(veredito)}\n`);
  });
}

module.exports = {
  decidir,
  traduzir,
  regraCasa,
  casaBash,
  globParaRegex,
  responder,
  ehSessaoExecutor,
  dadosDaSessao,
  comandosAprovadosDaSessao,
  MAPA,
  PREFIXO_TITULO_EXECUTOR,
  TITULO_EXECUTOR,
  DIR_APROVADOS,
};
if (require.main === module) principal();
