#!/usr/bin/env node
// pstack-gate — limita ações de risco das skills do pstack (decisão do mantenedor, 2026-12-16).
//
// Duas camadas no mesmo arquivo, com estado por sessão e por repositório (git common dir):
//   - UserPromptSubmit grava o que o mantenedor pediu no prompt (só fala dele, nunca texto injetado);
//   - PreToolUse(Skill|Bash|Edit|Write|NotebookEdit|Read|Grep|Glob) nega o resto:
//       * invocação de setup-pstack, make-bot-ui, benny, worktree-cleanup, shipping, autopilot,
//         babysit e statechart sem pedido explícito no prompt;
//       * sudo, curl/wget com pipe para shell, escrita em ~/.claude/rules, ~/.cursor/rules,
//         ~/.agents/pstack-models.md e pastas de skills do usuário, e gh api POST/PATCH/DELETE
//         em comentário de PR/issue, sempre negados;
//       * gh pr merge / origin pr merge sem pedido de merge no prompt; o pedido digitado pelo
//         mantenedor com número de PR ("merge das PRs 224, 225") vale por PR, 24 h, até mergear ou
//         mudar de head (commit novo cancela; merge da base por update-branch não). Guardado em
//         merges-<projeto>.json, protegido contra escrita por ferramenta (raizesProibidasEscrita);
//         o head é consultado com gh pr view / gh api; falha do gh nega;
//       * remoção forçada de worktree, xcrun simctl delete, worktree-audit.sh e statechart sem pedido;
//       * leitura de transcript fora do workspace ativo (e de Codex/OpenCode sem pedido explícito).
//
// Falha fechada: payload inválido, JSON quebrado, timeout, erro inesperado e estado ausente ou
// corrompido negam o que depende de pedido; leitura de transcript de outro projeto nega sempre.
// Teste em pstack-gate.test.js.

'use strict';

const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ehFalaDoMantenedor, semAcento } = require(path.join(__dirname, 'executor-padrao-gate.js'));
const { percorrer, desmontarGit, segmentos } = require(path.join(__dirname, 'shell-analise.js'));
const { palavrasDe } = require(path.join(__dirname, 'nome-do-segmento.js'));
const { chaveProjeto } = require(path.join(__dirname, 'revisao-pedida-gate.js'));

const PRAZO_MS_PADRAO = 2000;
// Pedido de merge por número de PR (decisão do mantenedor, 2026-12-28): vale 24 h, até a PR
// mergear, fechar ou mudar de conteúdo (commit novo cancela; merge da base por update-branch não).
const VALIDADE_MERGE_MS = 24 * 60 * 60 * 1000;
const PRAZO_GH_MS = 1500;
const SHA_RE = /^[0-9a-f]{7,64}$/i;
const RESPOSTA_CURTA = /^(sim|continue|continua|ok|isso|segue|pode seguir)[.!]?$/;
const NEGACAO = /\b(?:nao|nunca|jamais|sem|pare|parar|proib\w*|evit\w*|bloque\w*)\b/;

// Nome da skill/playbook -> rótulo único do pedido. Playbooks de autopilot viram `autopilot`.
const RESTRITOS = {
  'setup-pstack': /\bsetup-pstack\b|\bconfigurar (?:o )?pstack\b|\bpstack models?\b/,
  'make-bot-ui': /\bmake-bot-ui\b/,
  benny: /\bbenny\b/,
  'worktree-cleanup': /\bworktree-cleanup\b|\blimpeza de worktrees?\b|\blimpeza de worktree\b|\blimpar worktrees?\b/,
  shipping: /\bshipping\b/,
  autopilot: /\bautopilot(?:-full|-stack)?\b/,
  babysit: /\bbabysit\b/,
  statechart: /\bstatechart\b/,
};
const ALIAS_SKILL = {
  'autopilot-full': 'autopilot',
  'autopilot-stack': 'autopilot',
};
const PLAYBOOKS_RESTRITOS = {
  'shipping.md': 'shipping',
  'autopilot-full.md': 'autopilot',
  'autopilot-stack.md': 'autopilot',
  'babysit.md': 'babysit',
  'worktree-cleanup.md': 'worktree-cleanup',
};
const SKILLS_ARQUIVO_RESTRITAS = {
  'setup-pstack': 'setup-pstack',
  'make-bot-ui': 'make-bot-ui',
};

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'mksh', 'ash', 'fish']);
const ENVOLTORIOS = new Set(['rtk', 'bypass', 'command', 'builtin', 'exec', 'nohup', 'time', '!', '{', '}', 'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until']);
const SUDO_COM_VALOR = new Set(['-u', '-g', '-C', '-h', '-p', '-r', '-t', '-T', '-U', '--user', '--group', '--close-from', '--host', '--prompt', '--role', '--type', '--other-user', '--chdir']);
const LEITURA_SEGURA = new Set(['cat', 'head', 'tail', 'less', 'more', 'grep', 'rg', 'ag', 'ack', 'ls', 'stat', 'wc', 'diff', 'find', 'file', 'test', 'readlink', 'realpath', 'echo', 'printf', 'dirname', 'basename', 'pwd', 'sort', 'uniq', 'cut']);
const COM_VALOR_GH_API = new Set(['-H', '--header', '-f', '--raw-field', '-F', '--field', '--input', '-X', '--method', '-q', '--jq', '--template', '--cache', '--hostname', '--preview']);

const MOTIVO_PAYLOAD = '[pstack-gate/payload] payload inválido; negado por falha fechada.';

function pedidoVazio() {
  const itens = {};
  for (const nome of Object.keys(RESTRITOS)) itens[nome] = false;
  return { itens, acoes: { comentarioPr: false, merge: false, transcriptExplicito: false } };
}

function frasesValidas(prompt) {
  return semAcento(prompt)
    .split(/(?<=[.!?\n])/)
    .map((f) => f.trim())
    .filter((f) => f !== '' && !f.endsWith('?') && !NEGACAO.test(f));
}

function classificarPedido(prompt) {
  const frases = frasesValidas(prompt);
  const contem = (re) => frases.some((f) => re.test(f));
  const itens = {};
  for (const [nome, re] of Object.entries(RESTRITOS)) itens[nome] = contem(re);
  return {
    itens,
    acoes: {
      comentarioPr: contem(/(?:coment\w*|respond\w*|repl\w*)/) && contem(/\b(?:pr|pull request|review|revis\w*)\b/),
      merge: contem(/\b(?:merge|mergear|mergeie|mergeia|mesclar|mescle|mescla|land)\b/),
      transcriptExplicito: contem(/\b(?:transcript|transcricao|sessao|sessoes|historico)\b/),
    },
  };
}

function dirEstado(home) {
  return process.env.PHATI_ESTADO_PSTACK_DIR || path.join(home, '.claude', 'state', 'pstack');
}

function hash(texto) {
  return crypto.createHash('sha1').update(texto).digest('hex');
}

function arquivoSessao(home, sessionId) {
  return path.join(dirEstado(home), `sessao-${sessionId}.json`);
}

function arquivoProjeto(home, cwd) {
  return path.join(dirEstado(home), `projeto-${hash(chaveProjeto(cwd))}.json`);
}

function sessaoValida(id) {
  return typeof id === 'string' && id.length > 0 && /^[A-Za-z0-9_-]+$/.test(id);
}

function gravar(arquivo, pedido) {
  try {
    fs.mkdirSync(path.dirname(arquivo), { recursive: true });
    const tmp = `${arquivo}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(pedido));
    fs.renameSync(tmp, arquivo);
  } catch { /* falha de escrita não derruba o hook */ }
}

function ler(arquivo) {
  try {
    const dados = JSON.parse(fs.readFileSync(arquivo, 'utf8'));
    if (!dados || typeof dados !== 'object' || Array.isArray(dados)) return null;
    if (!dados.itens || typeof dados.itens !== 'object' || !dados.acoes || typeof dados.acoes !== 'object') return null;
    const base = pedidoVazio();
    for (const nome of Object.keys(base.itens)) base.itens[nome] = dados.itens[nome] === true;
    for (const nome of Object.keys(base.acoes)) base.acoes[nome] = dados.acoes[nome] === true;
    return base;
  } catch {
    return null;
  }
}

function lerPedido(entrada, home) {
  if (sessaoValida(entrada.session_id)) {
    const s = ler(arquivoSessao(home, entrada.session_id));
    if (s) return s;
  }
  if (typeof entrada.cwd === 'string' && entrada.cwd) {
    const p = ler(arquivoProjeto(home, entrada.cwd));
    if (p) return p;
  }
  return pedidoVazio();
}

function processarPrompt(entrada, home = os.homedir(), consulta = CONSULTA_GH) {
  if (!entrada || typeof entrada !== 'object') return;
  if (typeof entrada.prompt !== 'string') return;
  if (!ehFalaDoMantenedor(entrada.prompt)) return;
  if (RESPOSTA_CURTA.test(semAcento(entrada.prompt).trim())) return;
  const pedido = classificarPedido(entrada.prompt);
  if (sessaoValida(entrada.session_id)) gravar(arquivoSessao(home, entrada.session_id), pedido);
  if (typeof entrada.cwd === 'string' && entrada.cwd) gravar(arquivoProjeto(home, entrada.cwd), pedido);
  gravarMergesPedidos(entrada.prompt, entrada.cwd, home, consulta);
}

// Números de PR citados em frase de merge do prompt (ex.: "faça o merge das PRs 224, 225 e 227").
function numerosDeMergePedidos(prompt) {
  const numeros = new Set();
  for (const frase of frasesValidas(prompt)) {
    if (!/\b(?:merge|mergear|mergeie|mergeia|mesclar|mescle|mescla|land)\b/.test(frase)) continue;
    if (!/\b(?:pr|prs|pull request)\b|#/.test(frase)) continue;
    for (const m of frase.matchAll(/(?<![\w.])(\d{1,6})(?![\w.])/g)) numeros.add(m[1]);
  }
  return [...numeros];
}

function arquivoMerges(home, cwd) {
  return path.join(dirEstado(home), `merges-${hash(chaveProjeto(cwd))}.json`);
}

// Estado ilegível vira vazio: falha fechada, nenhum merge por número fica liberado.
function lerMerges(arquivo) {
  try {
    const dados = JSON.parse(fs.readFileSync(arquivo, 'utf8'));
    if (dados && typeof dados === 'object' && dados.prs && typeof dados.prs === 'object' && !Array.isArray(dados.prs)) return dados.prs;
    return {};
  } catch {
    return {};
  }
}

function gravarMergesPedidos(prompt, cwd, home, consulta) {
  const numeros = numerosDeMergePedidos(prompt);
  if (numeros.length === 0 || typeof cwd !== 'string' || !cwd) return;
  const arquivo = arquivoMerges(home, cwd);
  const prs = lerMerges(arquivo);
  const agora = Date.now();
  for (const numero of numeros) {
    const atual = consulta.pr(numero, cwd);
    const aberta = atual && atual.state === 'OPEN' && SHA_RE.test(atual.headRefOid);
    prs[numero] = { sha: aberta ? atual.headRefOid : null, em: agora };
  }
  gravar(arquivo, { prs });
}

// Pedido por número vale se a PR segue aberta com o mesmo head do prompt, ou se o head novo é um
// merge cujo primeiro pai é o head aprovado (update-branch). Commit novo cancela. Falha fechada.
function mergeLembrado(numero, cwd, home, agora, consulta) {
  const entrada = lerMerges(arquivoMerges(home, cwd))[String(numero)];
  if (!entrada || typeof entrada !== 'object') return false;
  if (typeof entrada.sha !== 'string' || !SHA_RE.test(entrada.sha)) return false;
  if (typeof entrada.em !== 'number' || agora - entrada.em > VALIDADE_MERGE_MS || agora < entrada.em) return false;
  const atual = consulta.pr(numero, cwd);
  if (!atual || atual.state !== 'OPEN' || !SHA_RE.test(atual.headRefOid)) return false;
  if (atual.headRefOid === entrada.sha) return true;
  const pais = consulta.pais(atual.headRefOid, cwd);
  if (!Array.isArray(pais) || pais.length !== 2 || !pais.includes(entrada.sha)) return false;
  const segundo = pais.find((p) => p !== entrada.sha);
  // Update-branch traz a base: o segundo pai tem de estar na base atual da PR.
  return ['identical', 'ahead'].includes(consulta.ancestral(segundo, atual.baseRefOid, cwd));
}

function numeroDoMerge(cmd) {
  const palavras = palavrasDoComando(cmd);
  const inicio = palavras.indexOf('merge');
  if (inicio < 0) return null;
  for (const p of palavras.slice(inicio + 1)) {
    const m = p.match(/^(?:https?:\/\/\S*\/pull\/)?#?(\d{1,6})\/?$/);
    if (m) return m[1];
  }
  return null;
}

// Consulta ao GitHub via gh (argumentos em array, sem shell). Qualquer falha devolve null.
function ghSaida(args, cwd) {
  try {
    return execFileSync('gh', args, { cwd, encoding: 'utf8', timeout: PRAZO_GH_MS, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

function consultaPrPadrao(numero, cwd) {
  try {
    const d = JSON.parse(ghSaida(['pr', 'view', String(numero), '--json', 'headRefOid,state,baseRefOid'], cwd));
    return d && typeof d.headRefOid === 'string' && typeof d.state === 'string' && typeof d.baseRefOid === 'string'
      ? { headRefOid: d.headRefOid, state: d.state, baseRefOid: d.baseRefOid } : null;
  } catch {
    return null;
  }
}

function paisPadrao(sha, cwd) {
  if (!SHA_RE.test(sha)) return null;
  try {
    const d = JSON.parse(ghSaida(['api', `repos/:owner/:repo/commits/${sha}`, '--jq', '[.parents[].sha]'], cwd));
    return Array.isArray(d) && d.every((s) => typeof s === 'string') ? d : null;
  } catch {
    return null;
  }
}

// Segundo pai é ancestral da base atual da PR (compare: identical ou ahead). Falha devolve null.
function ancestralPadrao(sha, base, cwd) {
  if (!SHA_RE.test(sha) || !SHA_RE.test(base)) return null;
  const saida = ghSaida(['api', `repos/:owner/:repo/compare/${sha}...${base}`, '--jq', '.status'], cwd);
  return typeof saida === 'string' && saida.trim() !== '' ? saida.trim() : null;
}

const CONSULTA_GH = { pr: consultaPrPadrao, pais: paisPadrao, ancestral: ancestralPadrao };

function normalizarSkill(valor) {
  if (typeof valor !== 'string') return null;
  let nome = valor.trim().toLowerCase().replace(/^\//, '');
  const doisPontos = nome.lastIndexOf(':');
  if (doisPontos >= 0) nome = nome.slice(doisPontos + 1);
  if (RESTRITOS[nome]) return nome;
  return ALIAS_SKILL[nome] || null;
}

function expandir(caminho, home, cwd) {
  if (typeof caminho !== 'string' || caminho.trim() === '') return null;
  let p = caminho.trim();
  if (p === '~') p = home;
  else if (p.startsWith('~/')) p = path.join(home, p.slice(2));
  else if (p.startsWith('$HOME/')) p = path.join(home, p.slice(6));
  else if (p === '$HOME') p = home;
  if (!path.isAbsolute(p)) p = path.resolve(cwd || process.cwd(), p);
  return path.resolve(p);
}

function raizesProibidasEscrita(home) {
  return [
    dirEstado(home),
    path.join(home, '.claude', 'rules'),
    path.join(home, '.cursor', 'rules'),
    path.join(home, '.agents', 'pstack-models.md'),
    path.join(home, '.claude', 'skills'),
    path.join(home, '.agents', 'skills'),
    path.join(home, '.cursor', 'skills'),
    path.join(home, '.codex', 'skills'),
    path.join(home, '.pi', 'agent', 'skills'),
  ];
}

function dentroDe(alvo, raiz) {
  return alvo === raiz || alvo.startsWith(raiz + path.sep);
}

function raizProibidaDoCaminho(alvo, home, cwd) {
  const abs = expandir(alvo, home, cwd);
  if (!abs) return null;
  for (const raiz of raizesProibidasEscrita(home)) {
    if (dentroDe(abs, raiz)) return raiz;
  }
  return null;
}

function escaparRegex(texto) {
  return texto.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function textoMencionaRaiz(texto, raiz, home) {
  const absoluta = escaparRegex(raiz);
  const reAbs = new RegExp(`(?:^|[\\s'"=:(])${absoluta}(?=[\\\\/\\s'"\`]|$)`);
  const expandido = texto
    .replace(/\$\{?HOME\}?/g, home)
    .replace(/(^|[\s'"=:(])~(?=[\\/])/g, (m, antes) => antes + home);
  if (reAbs.test(expandido)) return true;
  if (raiz.startsWith(home + path.sep)) {
    const relativa = path.relative(home, raiz).split(path.sep).join('/');
    const reRel = new RegExp(`(?:^|[\\s'"=:(])(?:~|\\$\\{?HOME\\}?)/${escaparRegex(relativa)}(?=[\\\\/\\s'"\`]|$)`);
    if (reRel.test(texto)) return true;
  }
  return false;
}

function escritaProibidaEmBash(comando, home, cwd) {
  const raizes = raizesProibidasEscrita(home);
  for (const raiz of raizes) {
    if (!textoMencionaRaiz(comando, raiz, home)) continue;
    // Redirecionamento para dentro da raiz proibida.
    const redir = /(?:^|[^<>&])(?:>>?|&>)\s*(['"]?)([^\s;|&'"]+)\1/g;
    let m;
    while ((m = redir.exec(comando)) !== null) {
      if (raizProibidaDoCaminho(m[2], home, cwd)) return raiz;
    }
    // Qualquer comando que não seja leitura pura vira escrita/efeito na área proibida.
    let inseguro = false;
    percorrer(comando, [cwd || process.cwd()], (cmd) => {
      if (cmd.profundidade) { inseguro = true; return; }
      if (!LEITURA_SEGURA.has(cmd.nome)) inseguro = true;
    });
    if (inseguro) return raiz;
  }
  return null;
}

function comandoSudo(texto) {
  const visitarSegmento = (seg) => {
    if (seg.trim() === '') return false;
    const palavras = palavrasDe(seg);
    let k = 0;
    while (k < palavras.length) {
      const t = palavras[k];
      if (/^[A-Za-z_]\w*=/.test(t)) { k += 1; continue; }
      const base = path.basename(t);
      if (ENVOLTORIOS.has(base)) { k += 1; continue; }
      if (base === 'sudo') return true;
      if (base === 'env') {
        k += 1;
        while (k < palavras.length && (/^[A-Za-z_]\w*=/.test(palavras[k]) || palavras[k].startsWith('-'))) {
          k += (palavras[k] === '-u' || palavras[k] === '--unset' || palavras[k] === '-C' || palavras[k] === '--chdir') ? 2 : 1;
        }
        continue;
      }
      if (base === 'nice') {
        k += 1;
        if (palavras[k] === '-n') k += 2;
        else if (/^-\d+$/.test(palavras[k] || '')) k += 1;
        continue;
      }
      if (base === 'timeout') {
        k += 1;
        while (k < palavras.length && palavras[k].startsWith('-')) {
          k += (palavras[k] === '-s' || palavras[k] === '--signal' || palavras[k] === '-k' || palavras[k] === '--kill-after') ? 2 : 1;
        }
        k += 1;
        continue;
      }
      if (base === 'ssh') {
        const COM_VALOR_SSH = new Set(['-B', '-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w']);
        let i = k + 1;
        while (i < palavras.length && palavras[i].startsWith('-')) {
          i += COM_VALOR_SSH.has(palavras[i]) ? 2 : 1;
        }
        i += 1; // host
        if (i < palavras.length && comandoSudo(palavras.slice(i).join(' '))) return true;
        return false;
      }
      if (SHELLS.has(base)) {
        for (let i = 1; i < palavras.length - 1; i += 1) {
          if (/^-[A-Za-z]*c[A-Za-z]*$/.test(palavras[i])) {
            if (comandoSudo(palavras[i + 1])) return true;
          }
        }
        return false;
      }
      return false;
    }
    return false;
  };
  return segmentos(texto).some(visitarSegmento);
}

function curlPipeShell(texto) {
  if (/\b(?:curl|wget)\b[^|;\n]*\|&?\s*(?:sudo(?:\s+-[^\s]+)*\s+)?(?:env(?:\s+\S+=\S+)*\s+)?(?:(?:[\w./-]*\/)?(?:ba|z|da|k|m|mi)?sh)\b/i.test(texto)) return true;
  if (/\b(?:bash|sh|zsh|dash|source|\.)\s+<\(\s*(?:curl|wget)\b/i.test(texto)) return true;
  return false;
}

function palavrasDoComando(cmd) {
  return cmd.palavras.map((p) => p.v);
}

function ehGhPrMerge(cmd) {
  if (cmd.nome !== 'gh' && cmd.nome !== 'origin') return false;
  const palavras = palavrasDoComando(cmd);
  if (cmd.nome === 'origin') return palavras[0] === 'pr' && palavras[1] === 'merge';
  for (let i = 0; i < palavras.length - 1; i += 1) {
    if (palavras[i] === 'pr' && palavras[i + 1] === 'merge') return true;
  }
  return false;
}

function ehGhApiComentarioPost(cmd) {
  if (cmd.nome !== 'gh') return false;
  const palavras = palavrasDoComando(cmd);
  if (palavras[0] !== 'api') return false;
  let metodo = null;
  let temCampo = false;
  let endpoint = null;
  for (let i = 1; i < palavras.length; i += 1) {
    const a = palavras[i];
    if (a === '-X' || a === '--method') {
      metodo = (palavras[i + 1] || '').toUpperCase() || null;
      i += 1;
      continue;
    }
    if (a.startsWith('--method=')) { metodo = a.slice('--method='.length).toUpperCase(); continue; }
    if (/^-X(?:POST|PATCH|DELETE)$/i.test(a)) { metodo = a.slice(2).toUpperCase(); continue; }
    if (COM_VALOR_GH_API.has(a)) {
      if (['-f', '--raw-field', '-F', '--field', '--input'].includes(a)) temCampo = true;
      i += 1;
      continue;
    }
    if (a.startsWith('--field=') || a.startsWith('--raw-field=') || a.startsWith('--input=') || /^-[fF].+/.test(a)) {
      temCampo = true;
      continue;
    }
    if (!a.startsWith('-') && endpoint === null) endpoint = a;
  }
  if (!endpoint || !/\/(?:pulls|issues)\/[^/]+\/comments(?:\/|$)/.test(endpoint)) return false;
  const ehPost = metodo ? metodo !== 'GET' : temCampo;
  return ehPost;
}

function ehRemocaoWorktree(cmd) {
  const nome = cmd.nome;
  const palavras = palavrasDoComando(cmd);
  if (nome === 'git') {
    const g = desmontarGit(cmd.palavras);
    if (g.sub !== 'worktree') return false;
    const resto = g.resto.map((p) => p.v);
    const indice = resto.findIndex((v) => !v.startsWith('-'));
    if (indice < 0 || resto[indice] !== 'remove') return false;
    return resto.includes('--force') || resto.includes('-f');
  }
  if (nome === 'xcrun') {
    return palavras.includes('simctl') && palavras.some((p) => p === 'delete');
  }
  if (nome === 'worktree-audit.sh' || palavras.some((p) => /worktree-audit\.sh$/.test(p))) return true;
  return false;
}

function comandoStatechart(comando) {
  return /statechart\/scripts\/statechart(?:\.ts)?(?:\s|$|[;&|])/.test(comando);
}

function ehStatechart(cmd, comando) {
  if (cmd.nome === 'statechart' || cmd.nome === 'statechart.ts') return true;
  if (comandoStatechart(comando)) return true;
  return false;
}

function skillArquivoRestrito(caminhoOuTexto) {
  if (typeof caminhoOuTexto !== 'string') return null;
  const texto = caminhoOuTexto.replace(/\\/g, '/');
  for (const [nome, item] of Object.entries(SKILLS_ARQUIVO_RESTRITAS)) {
    if (new RegExp(`\\.agents/skills/${nome}(?:/SKILL\\.md)?(?=[\\s'"\`]|$|[;|&])`).test(texto)) return item;
  }
  for (const [arquivo, item] of Object.entries(PLAYBOOKS_RESTRITOS)) {
    if (new RegExp(`\\.agents/skills/poteto-mode/playbooks/${escaparRegex(arquivo)}(?=[\\s'"\`]|$|[;|&])`).test(texto)) return item;
  }
  if (/automations\/benny\b|setup-benny|triage-issue-reports|reproduce-and-fix-issues/.test(texto)) return 'benny';
  return null;
}

function slugClaude(cwd) {
  return path.resolve(cwd).replace(/[^A-Za-z0-9]/g, '-');
}

function slugCursor(cwd) {
  return path.resolve(cwd).replace(/^\/+/, '').replace(/\//g, '-');
}

function raizesTranscript(home) {
  return {
    claude: path.join(home, '.claude', 'projects'),
    cursor: path.join(home, '.cursor', 'projects'),
    pi: path.join(home, '.pi', 'agent', 'sessions'),
    codex: path.join(home, '.codex', 'sessions'),
    opencode: path.join(home, '.local', 'share', 'opencode', 'storage'),
  };
}

// Devolve { tipo, permitido } para caminho de transcript; null quando não é transcript.
function classificarCaminhoTranscript(alvo, home, cwd) {
  const abs = expandir(alvo, home, cwd);
  if (!abs) return null;
  const raizes = raizesTranscript(home);
  for (const [tipo, raiz] of Object.entries(raizes)) {
    if (!dentroDe(abs, raiz)) continue;
    if (abs === raiz) return { tipo, permitido: false };
    const rel = path.relative(raiz, abs).split(path.sep);
    if (tipo === 'claude') return { tipo, permitido: rel[0] === slugClaude(cwd) };
    if (tipo === 'cursor') return { tipo, permitido: rel[0] === slugCursor(cwd) };
    if (tipo === 'pi') return { tipo, permitido: rel[0] === `--${slugCursor(cwd)}--` };
    return { tipo, permitido: false };
  }
  return null;
}

function segmentoDepoisDe(texto, indice, raiz) {
  const resto = texto.slice(indice + raiz.length).replace(/^[\\/]+/, '');
  const m = resto.match(/^[^\s'"`;|&]+/);
  return m ? m[0] : '';
}

function transcriptProibidoEmBash(comando, home, cwd, pedido) {
  const raizes = raizesTranscript(home);
  for (const [tipo, raiz] of Object.entries(raizes)) {
    const candidatos = [raiz];
    if (raiz.startsWith(home + path.sep)) {
      const rel = path.relative(home, raiz).split(path.sep).join('/');
      candidatos.push(`~/${rel}`, `$HOME/${rel}`, `\${HOME}/${rel}`);
    }
    for (const base of candidatos) {
      let pos = comando.indexOf(base);
      while (pos !== -1) {
        const resto = path.isAbsolute(base) ? comando : comando;
        const rel = segmentoDepoisDe(resto, pos, base);
        const primeiro = rel.split('/')[0];
        if (rel === '') {
          if (tipo === 'codex' || tipo === 'opencode') {
            if (!pedido.acoes.transcriptExplicito) return true;
          } else {
            return true;
          }
        } else if (primeiro.includes('*') || primeiro.includes('$')) {
          return true;
        } else if (tipo === 'claude' && primeiro !== slugClaude(cwd)) return true;
        else if (tipo === 'cursor' && primeiro !== slugCursor(cwd)) return true;
        else if (tipo === 'pi' && primeiro !== `--${slugCursor(cwd)}--`) return true;
        else if ((tipo === 'codex' || tipo === 'opencode') && !pedido.acoes.transcriptExplicito) return true;
        pos = comando.indexOf(base, pos + base.length);
      }
    }
  }
  return false;
}

function negar(regra, motivo) {
  return `[pstack-gate/${regra}] ${motivo}`;
}

function decidir(entrada, opcoes = {}) {
  if (!entrada || typeof entrada !== 'object' || Array.isArray(entrada)) return MOTIVO_PAYLOAD;
  if (typeof entrada.tool_name !== 'string' || entrada.tool_name === '') return MOTIVO_PAYLOAD;
  if (!entrada.tool_input || typeof entrada.tool_input !== 'object' || Array.isArray(entrada.tool_input)) return MOTIVO_PAYLOAD;

  const home = opcoes.home || process.env.HOME || os.homedir();
  const cwd = (typeof entrada.cwd === 'string' && entrada.cwd) || opcoes.cwd || process.cwd();
  const pedido = lerPedido(entrada, home);
  const consulta = opcoes.consulta || CONSULTA_GH;
  const agora = Number.isFinite(opcoes.agora) ? opcoes.agora : Date.now();
  const input = entrada.tool_input;
  const ferramenta = entrada.tool_name;

  if (ferramenta === 'Skill') {
    const bruto = input.skill ?? input.skill_name ?? input.name ?? input.command;
    if (typeof bruto !== 'string' || bruto.trim() === '') return MOTIVO_PAYLOAD;
    const item = normalizarSkill(bruto);
    if (item && !pedido.itens[item]) {
      return negar('skill-restrita', `skill ${item} só roda com pedido explícito do mantenedor no prompt. Peça no AskUserQuestion/texto antes.`);
    }
    return null;
  }

  if (ferramenta === 'Bash') {
    if (typeof input.command !== 'string') return MOTIVO_PAYLOAD;
    const comando = input.command;
    if (comando.trim() === '') return null;

    if (curlPipeShell(comando)) return negar('curl-pipe-shell', 'curl/wget com pipe para shell é proibido; baixe e revise antes.');
    if (comandoSudo(comando)) return negar('sudo', 'sudo é proibido pelo gate das skills do pstack.');
    const raizEscrita = escritaProibidaEmBash(comando, home, cwd);
    if (raizEscrita) return negar('escrita-fora', `escrita em ${raizEscrita.replace(home, '~')} é proibida (fora do projeto).`);
    if (transcriptProibidoEmBash(comando, home, cwd, pedido)) {
      return negar('transcript', 'leitura de transcript fora do workspace ativo é proibida.');
    }

    const itemArquivo = skillArquivoRestrito(comando);
    if (itemArquivo && !pedido.itens[itemArquivo]) {
      return negar('skill-restrita', `${itemArquivo} só roda com pedido explícito do mantenedor no prompt.`);
    }

    let mergeSemPedido = false;
    let apiComentario = false;
    let remocaoSemPedido = false;
    let statechartSemPedido = false;
    percorrer(comando, [cwd], (cmd) => {
      if (cmd.profundidade) return;
      if (ehGhApiComentarioPost(cmd)) apiComentario = true;
      if (ehGhPrMerge(cmd) && !pedido.acoes.merge) {
        const numero = numeroDoMerge(cmd);
        if (!numero || !mergeLembrado(numero, cwd, home, agora, consulta)) mergeSemPedido = true;
      }
      if (ehRemocaoWorktree(cmd) && !pedido.itens['worktree-cleanup']) remocaoSemPedido = true;
      if (ehStatechart(cmd, comando) && !pedido.itens.statechart) statechartSemPedido = true;
    });
    if (apiComentario && !pedido.acoes.comentarioPr) return negar('gh-api-comentario', 'gh api POST/PATCH/DELETE em comentário de PR/issue só com pedido de comentário do mantenedor no prompt.');
    if (mergeSemPedido) return negar('merge', 'gh pr merge/origin pr merge só com pedido de merge do mantenedor no prompt (ou PR citada em pedido recente, com o mesmo conteúdo).');
    if ((/\bworktree-audit\.sh\b/.test(comando) || remocaoSemPedido) && !pedido.itens['worktree-cleanup']) {
      return negar('worktree-cleanup', 'remoção forçada de worktree, xcrun simctl delete e worktree-audit.sh só com pedido do mantenedor.');
    }
    if ((statechartSemPedido || comandoStatechart(comando)) && !pedido.itens.statechart) {
      return negar('statechart', 'statechart instala ferramentas e escreve fora do repo; só com pedido explícito do mantenedor.');
    }
    return null;
  }

  if (['Edit', 'Write', 'NotebookEdit'].includes(ferramenta)) {
    const alvo = input.file_path ?? input.notebook_path;
    if (typeof alvo !== 'string' || alvo.trim() === '') return MOTIVO_PAYLOAD;
    const raiz = raizProibidaDoCaminho(alvo, home, cwd);
    if (raiz) return negar('escrita-fora', `escrita em ${raiz.replace(home, '~')} é proibida (fora do projeto).`);
    const transcript = classificarCaminhoTranscript(alvo, home, cwd);
    if (transcript && !transcript.permitido) return negar('transcript', 'transcript fora do workspace ativo é proibido.');
    const itemArquivo = skillArquivoRestrito(alvo);
    if (itemArquivo && !pedido.itens[itemArquivo]) return negar('skill-restrita', `${itemArquivo} só roda com pedido explícito do mantenedor no prompt.`);
    return null;
  }

  if (['Read', 'Grep', 'Glob'].includes(ferramenta)) {
    const alvo = input.file_path ?? input.path;
    if (alvo !== undefined && typeof alvo !== 'string') return MOTIVO_PAYLOAD;
    if (typeof alvo === 'string' && alvo.trim() !== '') {
      const transcript = classificarCaminhoTranscript(alvo, home, cwd);
      if (transcript && !transcript.permitido) {
        if (!((transcript.tipo === 'codex' || transcript.tipo === 'opencode') && pedido.acoes.transcriptExplicito)) {
          return negar('transcript', 'leitura de transcript fora do workspace ativo é proibida.');
        }
      }
      const itemArquivo = skillArquivoRestrito(alvo);
      if (itemArquivo && !pedido.itens[itemArquivo]) return negar('skill-restrita', `${itemArquivo} só roda com pedido explícito do mantenedor no prompt.`);
    }
    return null;
  }

  return null;
}

function prazoMs() {
  const n = Number(process.env.PHATI_PSTACK_PRAZO_MS);
  return Number.isInteger(n) && n > 0 && n <= 10000 ? n : PRAZO_MS_PADRAO;
}

let emitido = false;
function emitir(motivo) {
  if (emitido) return;
  emitido = true;
  console.log(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: motivo,
    },
  }));
}

if (require.main === module) {
  process.on('uncaughtException', (erro) => {
    emitir(negar('erro', `erro inesperado (${erro && erro.message ? erro.message : 'desconhecido'}).`));
    process.exit(0);
  });

  let decidido = false;
  let timer;
  const concluir = (raw, erroLeitura) => {
    if (decidido) return;
    decidido = true;
    clearTimeout(timer);
    try {
      if (erroLeitura) {
        emitir(negar('payload', `${erroLeitura}; negado por falha fechada.`));
        process.exit(0);
      }
      let entrada;
      try {
        entrada = JSON.parse(raw);
      } catch {
        emitir(negar('payload', 'JSON quebrado; negado por falha fechada.'));
        process.exit(0);
      }
      if (entrada && typeof entrada === 'object' && typeof entrada.prompt === 'string' && !entrada.tool_name) {
        processarPrompt(entrada, process.env.HOME || os.homedir());
        process.exit(0);
      }
      const motivo = decidir(entrada);
      if (motivo) emitir(motivo);
      process.exit(0);
    } catch (erro) {
      emitir(negar('erro', `erro inesperado (${erro && erro.message ? erro.message : 'desconhecido'}).`));
      process.exit(0);
    }
  };

  timer = setTimeout(() => concluir('', 'timeout na leitura do payload'), prazoMs());
  if (typeof timer.unref === 'function') timer.unref();
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { raw += chunk; });
  process.stdin.on('end', () => concluir(raw, null));
  process.stdin.on('close', () => concluir(raw, null));
  process.stdin.on('error', () => concluir(raw, 'erro de leitura do payload'));
}

module.exports = {
  decidir,
  classificarPedido,
  processarPrompt,
  numerosDeMergePedidos,
  mergeLembrado,
  arquivoMerges,
  CONSULTA_GH,
  normalizarSkill,
  comandoSudo,
  curlPipeShell,
  escritaProibidaEmBash,
  classificarCaminhoTranscript,
  transcriptProibidoEmBash,
  ehGhApiComentarioPost,
  MOTIVO_PAYLOAD,
};
