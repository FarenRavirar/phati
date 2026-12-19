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
//   allow com updatedInput  -> {"action":"modify","args":...}       (o Hermes troca os argumentos)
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
// Título do wrapper: `phati-executor-<pid>-<epoch em nanossegundos>`. A forma estrita, somada
// ao marcador da sessão gravado pelo wrapper (título e pid vivo), impede que um título definido
// pelo usuário vire marca de executor.
const TITULO_EXECUTOR = new RegExp(`^${PREFIXO_TITULO_EXECUTOR}[0-9]+-[0-9]+$`);
const BANCO_ESTADO = 'state.db';
// Aprovações e marcadores ficam em `~/.phati-executor`, fora do `HERMES_HOME`: o gateway do
// Bot B e o wrapper podem ser iniciados com `HERMES_HOME` diferente, e o home do usuário é o
// único ponto comum previsível. As variáveis abaixo existem para teste e para instalações
// fora do home; o wrapper usa exatamente as mesmas.
const BASE_EXECUTOR = path.join(os.homedir(), '.phati-executor');
const DIR_APROVADOS = path.join(BASE_EXECUTOR, 'aprovados');
const DIR_SESSOES = path.join(BASE_EXECUTOR, 'sessoes');

// Nomes de ferramenta do Hermes (conferidos em tools/terminal_tool.py e tools/builtin/files/tool.py,
// Hermes v1.0.3, commit 0d1146454c1f98757ec420f14ab480c29dc8367e) para os do Claude Code.
const MAPA = { terminal: 'Bash', write_file: 'Write', patch: 'Edit', read_file: 'Read' };

function bloqueio(message) { return { action: 'block', message: String(message || 'bloqueado sem motivo') }; }
function aprovacao(message) { return { action: 'approve', message: String(message) }; }
function modificacao(args) { return { action: 'modify', args }; }

// Home de outro usuário para `~usuario`: o Hermes expande com `Path.expanduser` (pwd), então o
// deny tem de casar o mesmo caminho. Sem a entrada, o caminho não é resolvível e a chamada nega.
function homeDoUsuario(usuario) {
  if (!/^[A-Za-z0-9_.-]+$/.test(usuario)) return null;
  try {
    for (const linha of fs.readFileSync('/etc/passwd', 'utf8').split('\n')) {
      const campos = linha.split(':');
      if (campos[0] === usuario && campos[5]) return campos[5];
    }
  } catch { /* sem /etc/passwd: não há como resolver outro usuário */ }
  return null;
}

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
  // Normaliza `~`/`~usuario`, relativo, `..` e link simbólico antes do casamento: o Hermes abre o
  // caminho real, o deny casaria o alias. `null` = caminho não resolvível aqui.
  const caminho = caminhoDoArquivo(a.path, entrada.cwd);
  if (caminho === null) return { erro: `${entrada.tool_name} com caminho não resolvível: ${a.path}` };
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

// Tira aspas e escapes como o shell os interpreta: `ha"lt"` e `ha\lt` executam `halt`, e a regra
// deny tem de ver o texto executado, não o texto cru. Semântica aproximada do POSIX sh (basta para
// negar; falso positivo é bloqueio, nunca liberação).
function desquotar(comando) {
  let saida = '';
  let simples = false;
  let duplas = false;
  for (let i = 0; i < comando.length; i++) {
    const c = comando[i];
    if (simples) {
      if (c === "'") simples = false;
      else saida += c;
      continue;
    }
    if (duplas) {
      if (c === '"') { duplas = false; continue; }
      if (c === '\\' && i + 1 < comando.length && '"\\$`'.includes(comando[i + 1])) { saida += comando[++i]; continue; }
      saida += c;
      continue;
    }
    if (c === "'") { simples = true; continue; }
    if (c === '"') { duplas = true; continue; }
    if (c === '\\' && i + 1 < comando.length) { saida += comando[++i]; continue; }
    saida += c;
  }
  return saida;
}

// O deny/ask nativo casa cada subcomando (&&, ||, ;, |, &, quebra de linha e substituição). Casa o
// comando inteiro e cada parte, no texto cru e no texto sem aspas/escapes: `ls & halt` e
// `ls; ha"lt"` executam `halt` e têm de casar a regra.
function variantesBash(comando) {
  const textos = [comando, desquotar(comando)];
  const partes = new Set();
  for (const texto of textos) {
    partes.add(texto.trim());
    for (const parte of texto.split(/&&|\|\||[;&|\n]|\$\(|`/)) {
      const limpa = parte.trim();
      if (limpa) partes.add(limpa);
    }
  }
  partes.delete('');
  return [...partes];
}

function expandeTil(valor) {
  const casa = os.homedir();
  if (valor === '~') return casa;
  if (valor.startsWith('~/')) return path.join(casa, valor.slice(2));
  if (!valor.startsWith('~')) return valor;
  // O Hermes expande `~usuario` (Path.expanduser); sem isto a regra de `~/.ssh` não casaria.
  const barra = valor.indexOf('/');
  const usuario = barra === -1 ? valor.slice(1) : valor.slice(1, barra);
  const resto = barra === -1 ? '' : valor.slice(barra + 1);
  const home = homeDoUsuario(usuario);
  if (!home) return null;
  return resto ? path.join(home, resto) : home;
}

// Resolve o caminho real (link simbólico incluso) preservando o trecho que ainda não existe: o
// Hermes abre o alvo do link, então o deny tem de casar o alvo, não o nome do link.
function realpathDoPossivel(alvo) {
  let atual = path.resolve(alvo);
  const resto = [];
  for (;;) {
    try { return path.join(fs.realpathSync(atual), ...resto); } catch {
      const pai = path.dirname(atual);
      if (pai === atual) return path.join(atual, ...resto);
      resto.unshift(path.basename(atual));
      atual = pai;
    }
  }
}

// Caminho do arquivo como o Hermes vai abrir: `~` expandido, relativo resolvido no cwd, `..`
// normalizado e link simbólico resolvido. `null` quando não há como resolver (ex.: `~desconhecido`).
function caminhoDoArquivo(caminho, cwd) {
  const expandido = expandeTil(caminho);
  if (expandido === null) return null;
  const absoluto = path.isAbsolute(expandido)
    ? expandido
    : (typeof cwd === 'string' && cwd ? path.resolve(cwd, expandido) : path.normalize(expandido));
  return realpathDoPossivel(absoluto);
}

// `regra` no formato do settings: "Bash(...)", "Read(...)", "Edit(...)" ou "Write(...)" sem argumento casa a ferramenta toda.
function regraCasa(regra, ferramenta, entrada) {
  const m = /^(\w+)(?:\(([\s\S]*)\))?$/.exec(String(regra));
  if (!m || m[1] !== ferramenta) return false;
  const padrao = m[2];
  if (padrao === undefined) return true;
  if (ferramenta === 'Bash') return variantesBash(entrada.command).some((p) => casaBash(padrao, p));
  if (typeof entrada.file_path !== 'string') return false;
  const expandido = expandeTil(padrao);
  if (expandido === null) return false;
  // Padrão relativo casa o caminho absoluto pela forma do glob: resolver contra o cwd o quebraria.
  const canonico = path.isAbsolute(expandido) ? realpathDoPossivel(expandido) : path.normalize(expandido);
  return globParaRegex(canonico).test(entrada.file_path);
}

function lerPermissoes(settingsPath) {
  const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
  const perm = settings?.permissions;
  if (!perm || !Array.isArray(perm.deny) || !Array.isArray(perm.ask)) {
    throw new Error('settings.json sem permissions.deny/ask em lista');
  }
  return perm;
}

function dormir(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Linha da sessão no banco do Hermes. Ausente ou sem linha = não é executor (falha fechada para
// escrita). Banco presente e ilegível (corrupção, trava que não passa) devolve `{erro}`: o chamador
// bloqueia com motivo, em vez de tratar uma sessão real do executor como não marcada.
function dadosDaSessao(sessionId, bancoPath) {
  if (typeof sessionId !== 'string' || !sessionId) return null;
  const home = process.env.HERMES_HOME || path.join(os.homedir(), '.hermes');
  const caminho = bancoPath || path.join(home, BANCO_ESTADO);
  if (!fs.existsSync(caminho)) return null;
  let ultimoErro;
  for (let tentativa = 0; tentativa < 3; tentativa++) {
    let banco;
    try {
      const { DatabaseSync } = require('node:sqlite');
      banco = new DatabaseSync(caminho, { readOnly: true, timeout: 1000 });
      const linha = banco.prepare('SELECT title, title_source, parent_session_id FROM sessions WHERE id = ?').get(sessionId);
      if (!linha) return null;
      // Subagente do Hermes (delegate_task) nasce sem título: a linha existe, o título é nulo.
      const titulo = typeof linha.title === 'string' ? linha.title : null;
      return { titulo, fonteDoTitulo: linha.title_source, pai: linha.parent_session_id || null };
    } catch (e) {
      ultimoErro = e;
      const codigo = String(e?.code || '');
      if (!/BUSY|LOCKED/.test(`${codigo} ${e?.message || ''}`)) break;
      dormir(50);
    } finally {
      try { banco?.close(); } catch { /* conexão já fechada */ }
    }
  }
  return { erro: String(ultimoErro?.message || ultimoErro || 'erro desconhecido') };
}

function pidVivo(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}

// Marcador que o wrapper grava antes de abrir a sessão: `<sessoes>/<título>` com o pid do wrapper.
// O título sozinho é forjável (o usuário renomeia a sessão); o marcador só existe enquanto o
// wrapper, processo vivo, está esperando o `hermes chat`, e o /proc do pid tem de ser o wrapper.
function sessaoDoWrapper(titulo, sessoesDir) {
  if (typeof titulo !== 'string' || !TITULO_EXECUTOR.test(titulo)) return false;
  const dir = sessoesDir || process.env.PHATI_HERMES_SESSOES_DIR || DIR_SESSOES;
  let pid;
  try { pid = Number.parseInt(fs.readFileSync(path.join(dir, titulo), 'utf8').trim(), 10); } catch { return false; }
  if (!Number.isInteger(pid) || pid <= 0 || !pidVivo(pid)) return false;
  // No Linux o /proc é a prova de que o pid é o wrapper (zumbi tem cmdline vazio: não vale).
  if (process.platform === 'linux') {
    try {
      return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('phati-executor-hermes');
    } catch { return false; }
  }
  return true;
}

function ehSessaoExecutor(dados, sessoesDir) {
  return Boolean(dados && !dados.erro && dados.fonteDoTitulo === 'user' && sessaoDoWrapper(dados.titulo, sessoesDir));
}

// Subagente do executor (medido em 2026-12-14: sessão `source=subagent`, título nulo, `parent_session_id`
// apontando para a sessão `oneshot` com título `phati-executor-*`) herda a marca da sessão-pai. Sobe a
// cadeia de pais até uma sessão marcada; sem pai marcado, devolve null (falha fechada). Limite de 4 níveis
// e corte por ciclo, para o banco corrompido não prender o hook.
function dadosDoExecutorDaSessao(dados, bancoPath, sessoesDir) {
  const visto = new Set();
  let atual = dados;
  for (let nivel = 0; nivel < 4 && atual && !atual.erro; nivel++) {
    if (ehSessaoExecutor(atual, sessoesDir)) return atual;
    if (!atual.pai || visto.has(atual.pai)) return null;
    visto.add(atual.pai);
    atual = dadosDaSessao(atual.pai, bancoPath);
  }
  return null;
}

function arquivoDeAprovados(titulo, aprovadosDir) {
  const base = aprovadosDir || process.env.PHATI_HERMES_APROVADOS_DIR || DIR_APROVADOS;
  return path.join(base, titulo);
}

// Comandos aprovados da sessão do executor: o wrapper grava um arquivo por título em
// `~/.phati-executor/aprovados/<título>` antes de chamar o Hermes e o apaga no fim.
// Não vem do `PHATI_APROVADOS` do gateway: numa sessão anexada, esse ambiente é o do gateway,
// compartilhado por todas as sessões (medido: Bot B carrega a variável herdada do tmux).
function comandosAprovadosDaSessao(titulo, aprovadosDir) {
  if (typeof titulo !== 'string' || !TITULO_EXECUTOR.test(titulo)) return new Set();
  try {
    const texto = fs.readFileSync(arquivoDeAprovados(titulo, aprovadosDir), 'utf8');
    return new Set(texto.split(/\r?\n/).filter(Boolean));
  } catch {
    return new Set();
  }
}

// Consome a aprovação: `--aprovado` vale para uma chamada, não para a sessão inteira. Reescrita
// atômica; sem consumo, a chamada não segue (a reapresentação do mesmo comando exigiria nova
// autorização do mantenedor).
function consumirAprovacao(titulo, comando, aprovadosDir) {
  if (typeof comando !== 'string') return false;
  const arquivo = arquivoDeAprovados(titulo, aprovadosDir);
  const trava = `${arquivo}.lock`;
  try {
    fs.mkdirSync(trava);
  } catch {
    return false;
  }
  try {
    const linhas = fs.readFileSync(arquivo, 'utf8').split(/\r?\n/).filter(Boolean);
    let removido = false;
    const restantes = linhas.filter((linha) => {
      if (!removido && linha === comando) { removido = true; return false; }
      return true;
    });
    if (!removido) return false;
    const tmp = `${arquivo}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, restantes.length ? `${restantes.join('\n')}\n` : '', { mode: 0o600 });
    fs.renameSync(tmp, arquivo);
    return true;
  } catch {
    return false;
  } finally {
    try { fs.rmdirSync(trava); } catch { /* outra falha já nega a chamada */ }
  }
}

// Volta o `updatedInput` dos hooks (formato do Claude Code) para os argumentos do Hermes. Só o
// que o hook reescreveu muda; o resto do argumento original fica como veio.
function devolverModificacao(entrada, atualizado) {
  const nome = MAPA[entrada.tool_name];
  const novo = { ...entrada.tool_input };
  if (nome === 'Bash') {
    if ('command' in atualizado) novo.command = atualizado.command;
  } else if (nome === 'Write') {
    if ('file_path' in atualizado) novo.path = atualizado.file_path;
    if ('content' in atualizado) novo.content = atualizado.content;
  } else if (nome === 'Edit') {
    if ('file_path' in atualizado) novo.path = atualizado.file_path;
    for (const chave of ['old_string', 'new_string', 'replace_all']) {
      if (chave in atualizado) novo[chave] = atualizado[chave];
    }
  } else if (nome === 'Read') {
    if ('file_path' in atualizado) novo.path = atualizado.file_path;
    for (const chave of ['offset', 'limit']) {
      if (chave in atualizado) novo[chave] = atualizado[chave];
    }
  }
  return novo;
}

// Veredito do adaptador: null (allow), {action:'block'|'approve'|'modify', ...}.
function decidir(entrada, { settingsPath = SETTINGS, bancoPath, aprovadosDir, sessoesDir } = {}) {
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
  if (dados?.erro) return bloqueio(`não foi possível ler o estado da sessão do Hermes (${dados.erro}): falha fechada`);
  const dadosExecutor = dadosDoExecutorDaSessao(dados, bancoPath, sessoesDir);
  const marcaExecutor = dadosExecutor !== null;
  // Fora da sessão do executor, nem a aprovação do arquivo nem a do ambiente valem: o
  // conjunto vazio fecha o `ask` do gateway compartilhado. Subagente usa a aprovação da sessão-pai.
  const tituloExecutor = marcaExecutor ? dadosExecutor.titulo : null;
  const aprovados = marcaExecutor ? comandosAprovadosDaSessao(tituloExecutor, aprovadosDir) : new Set();
  const hooks = adaptar({ ...entrada, ...t }, { settingsPath, marcaExecutor, aprovados });
  if (hooks.decisao === 'deny') {
    // O marcador é o contrato com o wrapper (status `aprovacao`, código 8): não se perde na tradução.
    if (hooks.motivo.startsWith(PREFIXO_APROVACAO)) return aprovacao(hooks.motivo);
    return bloqueio(hooks.motivo);
  }

  const comando = t.tool_name === 'Bash' ? t.tool_input.command : null;
  const regraAsk = perm.ask.find((r) => regraCasa(r, t.tool_name, t.tool_input));
  let usouAprovacao = Boolean(hooks.aprovacaoUtilizada);
  if (regraAsk) {
    if (!(typeof comando === 'string' && aprovados.has(comando))) {
      return aprovacao(`pedido de OK: regra ask de .claude/settings.json: ${regraAsk}`);
    }
    usouAprovacao = true;
  }
  if (usouAprovacao && !consumirAprovacao(tituloExecutor, comando, aprovadosDir)) {
    return bloqueio('não foi possível consumir a aprovação da sessão: falha fechada');
  }
  if (hooks.updatedInput && typeof hooks.updatedInput === 'object' && Object.keys(hooks.updatedInput).length) {
    return modificacao(devolverModificacao(entrada, hooks.updatedInput));
  }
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
  variantesBash,
  desquotar,
  caminhoDoArquivo,
  responder,
  ehSessaoExecutor,
  dadosDaSessao,
  comandosAprovadosDaSessao,
  consumirAprovacao,
  MAPA,
  PREFIXO_TITULO_EXECUTOR,
  TITULO_EXECUTOR,
  DIR_APROVADOS,
  DIR_SESSOES,
};
if (require.main === module) principal();
