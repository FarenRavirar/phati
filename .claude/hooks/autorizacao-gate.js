#!/usr/bin/env node
// Camada 3 da trava de autorizacao do AGENTS.md §Decisao, pausa e duvida.
//
// Por que existe, em uma frase: as regras declarativas dos tres harnesses
// (permissions.deny/ask no Claude Code, .codex/rules/governanca.rules no Codex,
// permission.bash no OpenCode) casam o comando pelo texto que o agente escreve,
// e a propria documentacao do Claude Code declara o limite — uma regra de Bash
// "isn't a security boundary around the program". Este hook e o que enxerga o
// que elas nao enxergam.
//
// O que escapa das regras declarativas, medido em 2026-09-10:
//   - caminho absoluto:      /usr/bin/git commit         (nenhuma das tres casa)
//   - flag antes do subcomando: git -C . commit          (matchedRules vazio no Codex)
//   - aninhado em shell:     bash -lc "cd /x && git commit"
//   - substituicao:          echo "$(git commit -m x)"
// O hook alcanca os quatro porque le `tool_input.command` — o texto integral da
// chamada, inclusive o que esta dentro das aspas de um `bash -lc`.
//
// Antes de testar as regras, o comando passa pelo percorredor compartilhado
// (shell-analise.js, o mesmo do branch-gate): cada comando simples vira um texto canônico,
// sem aspas, prefixos (sudo, env, rtk, palavras de controle), opções globais do git, corpo de
// heredoc, nem o argumento de echo/grep (dado). Assim o regex das regras casa a forma real.
//
// Escopo deliberadamente estreito: este hook NAO reimplementa a lista inteira do
// AGENTS.md. As regras declarativas ja cobrem o caso comum e mostram o prompt ao
// mantenedor, que e o comportamento desejado. Aqui ficam so as acoes cujo
// escape e (a) plausivel na pratica e (b) caro de reverter. Regra que a camada
// declarativa ja cobre bem nao se duplica aqui: duplicar espalha a manutencao e
// faz as duas divergirem com o tempo.
//
// Decisao do mantenedor (2026-12-05): so COMMIT e MERGE (`git merge`, `gh pr merge`) pedem autorizacao nominal, por
// acao. Push de branch de trabalho decorre do commit autorizado e nao pergunta mais. O que continua negado aqui e o
// push proibido (dev, main, --delete, :ref, +ref, e push sem destino com a branch atual dev/main), regra
// `push-proibido`; o force segue em `push-force`. O merge
// tambem fica no `permissions.ask` de .claude/settings.json (segunda camada).
// Decisao (2027-01-01): push de branch de trabalho e `gh pr comment` voltam a pedir clique (`push-sem-autorizacao`,
// `comentario-pr-sem-autorizacao`). Sem isso a sessão principal publicava sem clique, já que o delegar-executor-gate libera o push simples.
// Na sessão principal, as regras de APROVAVEIS não usam `ask` (o clique nativo não aparece no Orca): negam e mandam
// perguntar por AskUserQuestion, e o aprovacao-clique.js libera uma vez o comando exato que o mantenedor aprovar.
// No executor e nos adaptadores o `ask` segue igual (o adaptador nega sem PHATI_APROVADOS).
// Decisao do mantenedor (2026-12-06): o repo phati-specs (../phati-specs, por realpath) recebe docs direto em main.
// Nele, so o destino main e isento de `push-proibido`; dev, --all/--branches/--mirror, --delete, `:ref`, `+ref`
// e push sem destino em dev/main seguem negados, e --force segue em `push-force`. Alvo indeterminado nao isenta.
// Sem regra de SQL: nao ha banco de producao local.
//
// Falha aberta, deliberadamente: payload ilegivel ou erro interno sai com 0. Um
// gate que derruba o turno e desligado na primeira vez que atrapalha, e ai nao
// protege mais nada. Exceção: profundidade além do limite com git/gh/sistema dentro nega.

'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { lerPayload } = require(path.join(__dirname, 'ler-payload.js'));
const { pedirAprovacao } = require(path.join(__dirname, 'aprovacao-clique.js'));
const { percorrer, desmontarGit } = require(path.join(__dirname, 'shell-analise.js'));
// Alvo do comando (cd, git -C, --git-dir) e leitura da branch: os mesmos do branch-gate, sem copia.
const { coletar, git: gitNoAlvo } = require(path.join(__dirname, 'branch-gate.js'));

// Lê branch atual, último commit e o aviso que vai no prompt de commit. Falha aberta:
// qualquer erro (cwd inválido, fora de repositório, HEAD destacado) vira `null` e o
// `ask` segue, só sem o dado. Não reaproveita o branch-gate: ele roda lerPayload no
// require e não exporta nada, então importá-lo dispararia a leitura de stdin.
function contextoRepo(cwd) {
  try {
    const dir = typeof cwd === 'string' && cwd ? cwd : process.cwd();
    const git = (args) => {
      const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      return r.status === 0 ? (r.stdout || '').trim() || null : null;
    };
    return {
      branch: git(['symbolic-ref', '--short', '-q', 'HEAD']),
      ultimo: git(['log', '-1', '--format=%h %s']),
    };
  } catch {
    return { branch: null, ultimo: null };
  }
}

function avisoCommit({ branch, ultimo }) {
  const onde = branch
    ? `Branch atual: ${branch}.`
    : 'Atenção: branch não identificada (HEAD destacado, fora de repositório ou erro de leitura).';
  const commit = ultimo ? `Último commit: ${ultimo}.` : 'Último commit não identificado.';
  return `\n\n${onde} ${commit} Confira se esta é a branch certa para este assunto antes de aprovar.`;
}

// Usado só quando a profundidade estoura: o texto cru mencionando estes comandos nega.
const AMPLO = /git|gh|apt|shutdown|reboot|poweroff|halt|systemctl/;

// Texto canônico do que o shell executa: um trecho por comando simples, separado por ` ; `.
// `profundo` marca texto além do limite de aninhamento, que não foi lido por inteiro.
function canonico(texto) {
  const trechos = [];
  let profundo = false;
  percorrer(texto, [null], (cmd) => {
    if (cmd.profundidade) {
      if (AMPLO.test(cmd.texto)) profundo = true;
      return;
    }
    if (cmd.dado) {
      // echo/rg com argumento citado é dado (não entra). Argumento não citado continua texto,
      // como no normalizar antigo: `echo git commit` pergunta (medido contra o HEAD, 2026-11-27).
      trechos.push([cmd.nome, ...cmd.palavras.filter((p) => !p.citado).map((p) => p.v)].join(' '));
    } else if (cmd.nome === 'git') {
      const g = desmontarGit(cmd.palavras);
      trechos.push(['git', g.sub, ...g.resto.map((p) => p.v)].filter((x) => x !== undefined).join(' '));
    } else {
      trechos.push([cmd.nome, ...cmd.palavras.map((p) => p.v)].join(' '));
    }
  });
  return { alvo: trechos.join(' ; '), profundo };
}

// Branches protegidas pelo AGENTS.md §Git: nada se empurra direto para elas.
const BRANCHES_PROTEGIDAS = new Set(['dev', 'main']);

// Lê os argumentos de cada `git push` do texto canônico (um trecho por comando simples).
// Nega: --all/--branches/--mirror (alcançam dev/main), --delete/-d, refspec `:ref` (delete), refspec `+ref`
// (force) e destino dev/main, inclusive `HEAD:main` e `refs/heads/dev`. Argumento que não é refspec (remote, -u) passa.
function pushProibido(alvo) {
  return alvo.split(' ; ').some((trecho) => {
    const t = trecho.split(' ');
    const i = t.findIndex((p, k) => p === 'git' && t[k + 1] === 'push');
    if (i < 0) return false;
    return t.slice(i + 2).some((arg) => {
      // `--all`/`--branches` empurram toda ref/head e `--mirror`, todo o repositório: alcançam dev/main.
      if (arg === '--all' || arg === '--branches' || arg === '--mirror') return true;
      if (arg === '--delete' || arg === '-d' || arg.startsWith(':') || arg.startsWith('+')) return true;
      const destino = arg.includes(':') ? arg.slice(arg.lastIndexOf(':') + 1) : arg;
      return BRANCHES_PROTEGIDAS.has(destino.replace(/^refs\/heads\//, ''));
    });
  });
}

// phati-specs = ../phati-specs a partir da raiz do repo do hook, por realpath. Alvo que não se determina
// (indeterminado, sem diretório, --git-dir/--work-tree, profundidade) não é o phati-specs.
function ehSpecs(alvo) {
  if (alvo.profundidade || alvo.indeterminado || !alvo.dir || alvo.gitDir || alvo.workTree) return false;
  try {
    const specs = fs.realpathSync(path.resolve(__dirname, '..', '..', '..', 'phati-specs'));
    return fs.realpathSync(alvo.dir) === specs;
  } catch {
    return false;
  }
}

// Um `git push` (achado do coletar, um por comando simples): nega se houver argumento proibido, ou se for push
// sem destino com a branch atual protegida. Alvo phati-specs: só o destino main é isento.
// Push sem destino empurra a branch atual; alvo indeterminado ou HEAD destacado: falha aberta.
function violaPush(alvo) {
  const isenta = ehSpecs(alvo) ? 'main' : null;
  const protegida = (nome) => BRANCHES_PROTEGIDAS.has(nome) && nome !== isenta;
  const args = alvo.resto.map((p) => p.v);
  const argProibido = args.some((arg) => {
    if (['--all', '--branches', '--mirror', '--delete', '-d'].includes(arg)) return true;
    if (arg.startsWith(':') || arg.startsWith('+')) return true;
    const destino = arg.includes(':') ? arg.slice(arg.lastIndexOf(':') + 1) : arg;
    return protegida(destino.replace(/^refs\/heads\//, ''));
  });
  if (argProibido) return true;
  if (alvo.indeterminado || !alvo.dir) return false;
  const posicionais = args.filter((v) => !v.startsWith('-'));
  const implicito = posicionais.length <= 1 || (posicionais.length === 2 && posicionais[1] === 'HEAD');
  if (!implicito) return false;
  const ramo = gitNoAlvo(alvo, ['symbolic-ref', '--short', '-q', 'HEAD']);
  return ramo.status === 0 && protegida(ramo.out);
}

// Regra `push-proibido` por comando simples: os achados do coletar (alvo de cada git push) e, como antes,
// o texto dado de echo/rg sem aspas (`echo git push origin main` continua negado, sem relaxar).
function pushProibidoNoAlvo(command, cwd) {
  const raiz = cwd || process.cwd();
  const { achados } = coletar(command, raiz, 'push');
  if (achados.some((alvo) => !alvo.profundidade && violaPush(alvo))) return true;
  let dado = false;
  percorrer(command, [raiz], (cmd) => {
    if (cmd.profundidade || !cmd.dado) return;
    const trecho = [cmd.nome, ...cmd.palavras.filter((p) => !p.citado).map((p) => p.v)].join(' ');
    if (pushProibido(trecho)) dado = true;
  });
  return dado;
}

// Wrapper do executor (phati-executor-*) entrega o argumento ao executor, não o executa: texto `git push` ali é dado.
const WRAPPER_EXECUTOR = /^phati-executor-/;
// Regra `push-sem-autorizacao`: um `git push` que o shell executa (comando simples, substituição, shell -c, ou
// argumento de outro comando, como `xargs git push`). Texto citado dentro de argumento de wrapper do executor, e
// dado de echo/rg entre aspas, não conta. Dado sem aspas (`echo git push ...`) continua contando, como antes.
function pushExecutando(command, cwd) {
  const raiz = cwd || process.cwd();
  if (coletar(command, raiz, 'push').achados.length) return true;
  let texto = false;
  percorrer(command, [raiz], (cmd) => {
    if (cmd.profundidade || cmd.nome === 'git' || WRAPPER_EXECUTOR.test(cmd.nome)) return;
    const palavras = cmd.dado ? cmd.palavras.filter((p) => !p.citado) : cmd.palavras;
    if (/\bgit\s+push\b/.test([cmd.nome, ...palavras.map((p) => p.v)].join(' '))) texto = true;
  });
  return texto;
}

// [nome, decisao, motivo]. Ordem importa: a primeira que casa decide.
// Regra com `casa` (função sobre o texto canônico) em vez de `test` (regex) quando o regex não basta.
const REGRAS = [
  // --- `deny`: bloqueio sem prompt. Nenhum pedido autoriza por interpretacao ---
  {
    nome: 'vm-desligamento',
    decisao: 'deny',
    // Ancorado em `ssh` ou em comando de sistema solto: derrubar a VM maruko tira
    // producao inteira do ar (todos os subdominios, o SSO e os bancos) e quem
    // religa e o mantenedor, manualmente, no painel da Oracle.
    test: /(^|[\s;&|(`])(?:sudo\s+)?(?:shutdown|reboot|poweroff|halt|init\s+[06])\b|systemctl\s+(?:poweroff|reboot|halt)\b/,
    porque: 'AGENTS.md (petrea): NUNCA desligar, reiniciar ou suspender a VM maruko. A VM hospeda producao inteira e nao ha caminho de volta pelo agente. Se o alvo e a maquina Windows local, rode no prompt local, nunca por aqui.',
  },
  {
    nome: 'amend-proibido',
    decisao: 'deny',
    // Duplicado de proposito com o git-commit-msg-gate: la o padrao e o texto
    // literal `--amend`; aqui ele passa pelo texto canônico, entao tambem pega
    // `/usr/bin/git commit --amend` e a forma dentro de `bash -lc`.
    test: /\bgit\s+commit\b[^;&|]*--amend/,
    porque: 'AGENTS.md (petrea, sem excecao): `git commit --amend` e PROIBIDO. Reescreve commit ja em review e forca push --force. Faca commit novo.',
  },
  {
    nome: 'push-force',
    decisao: 'deny',
    test: /\bgit\s+push\b[^;&|]*(?:--force(?!-with-lease)|--force-with-lease|\s-f\b)/,
    porque: 'AGENTS.md: push que reescreve historico de branch em review exige aprovacao nominal do mantenedor, nunca por inercia.',
  },
  {
    nome: 'push-proibido',
    decisao: 'deny',
    casa: (ctx) => pushProibidoNoAlvo(ctx.command, ctx.cwd),
    porque: 'AGENTS.md §Git: push direto para dev ou main (inclusive sem destino, com a branch atual dev ou main), push --all/--branches/--mirror, push --delete, refspec `:ref` (apaga branch) e refspec `+ref` (força) são proibidos. Dev entra só por merge de PR; main só por promoção pelo workflow. Exceção: o repo phati-specs recebe docs direto em main (decisão do mantenedor, 2026-12-06).',
  },

  // --- `ask`: exige autorizacao nominal por acao (§Decisao, pausa e duvida) ---
  //
  // Estas PERGUNTAM ao mantenedor; nao bloqueiam. Emitiam `deny` ate 2026-09-10,
  // o que tornava a acao impossivel por este harness mesmo com a autorizacao ja
  // dada: o gate nao distinguia "nao autorizado" de "autorizado", porque nunca
  // chegava a perguntar. Achado ao tentar commitar a propria spec 101 (F5), com
  // autorizacao nominal dada e recusada pelo gate.
  // Politica do mantenedor: so commit e merge pedem autorizacao aqui. Worktree e escrita na VM ficaram de fora.
  {
    nome: 'commit-sem-autorizacao',
    decisao: 'ask',
    test: /\bgit\s+commit\b/,
    porque: 'AGENTS.md §Decisao, pausa e duvida: cada commit exige autorizacao nominal do mantenedor — nao acumula entre commits, mesmo em branch ja pushada, mesmo no mesmo PR, mesmo na mesma conversa. "pode seguir"/"corrija"/"documente" NAO autorizam commit.',
  },
  {
    nome: 'merge-sem-autorizacao',
    decisao: 'ask',
    // `(?![\w-])` deixa passar `git merge-base`; `git log --merges` e `gh pr view` não casam.
    test: /\bgit\s+merge(?![\w-])|\bgh\s+(?:(?:--repo(?:=|\s+)|-R(?:=|\s*))\S+\s+)*pr\s+(?:(?:--repo(?:=|\s+)|-R(?:=|\s*))\S+\s+)*merge(?![\w-])|\borigin\s+pr\s+merge(?![\w-])|\brtk\s+origin\s+pr\s+merge(?![\w-])|\b(?:bash|sh)\s+-[lc]+\s+['\"]?origin\s+pr\s+merge(?![\w-])|\b(?:bash|sh)\s+-[lc]+\s+['\"]?gh\s+(?:(?:--repo(?:=|\s+)|-R(?:=|\s*))\S+\s+)*pr\s+(?:(?:--repo(?:=|\s+)|-R(?:=|\s*))\S+\s+)*merge(?![\w-])/,
    porque: 'AGENTS.md §Decisao, pausa e duvida: merge (git merge, gh pr merge) exige autorizacao nominal do mantenedor, por acao. "pode seguir"/"corrija" NAO autorizam merge.',
  },
  {
    // Push de branch de trabalho publica código no remoto. Proibido (dev, main, force, delete) segue em `push-proibido`
    // e `push-force`, que são `deny` e vêm antes nesta lista.
    nome: 'push-sem-autorizacao',
    decisao: 'ask',
    casa: (ctx) => pushExecutando(ctx.command, ctx.cwd),
    porque: 'AGENTS.md §Decisao, pausa e duvida: push publica a branch no remoto e pede clique do mantenedor a cada chamada. Push para dev ou main, --force e --delete seguem negados.',
  },
  {
    // Comentário em PR vai para o GitHub com o nome do mantenedor. Mesma forma de `gh pr merge` (-R/--repo, com ou sem `=`).
    nome: 'comentario-pr-sem-autorizacao',
    decisao: 'ask',
    test: /\bgh\s+(?:(?:--repo(?:=|\s+)|-R(?:=|\s*))\S+\s+)*pr\s+(?:(?:--repo(?:=|\s+)|-R(?:=|\s*))\S+\s+)*comment(?![\w-])/,
    porque: 'AGENTS.md §Decisao, pausa e duvida: `gh pr comment` publica texto em PR e pede clique do mantenedor a cada chamada.',
  },
  {
    // Apagar branch local à força (`branch -D`, `--delete --force`, `-d -f`) perde commit que não foi integrado.
    // `git branch -d` (só branch já integrada), listar, criar e renomear não casam.
    nome: 'branch-forca-sem-confirmacao',
    decisao: 'ask',
    test: /\bgit\s+(?:-C\s+\S+\s+)?branch\b[^;&|]*(?:(?:^|\s)-[a-zA-Z]*D(?=\s|$)|--delete\b[^;&|]*--force\b|--force\b[^;&|]*--delete\b|(?:^|\s)-d\b[^;&|]*(?:^|\s)-f\b|(?:^|\s)-f\b[^;&|]*(?:^|\s)-d\b)/,
    porque: 'Apagar branch local à força (git branch -D, --delete --force, -d -f) pode perder commits que não foram integrados. Confirme na tela se a branch pode ir. `git branch -d` (só branch já integrada) não pede.',
  },
  {
    nome: 'pacote-novo',
    decisao: 'ask',
    test: /(?:^|[\s;&|(`])(?:sudo\s+)?apt(?:-get)?\s+install\b/,
    porque: 'AGENTS.md §Decisao, pausa e duvida: pacote apt novo exige PERGUNTAR antes — qual pacote, por que e necessario, alternativa ja existente no repo, e impacto. So instala depois da resposta.',
  },
];

// Regras de `ask` que a sessão principal troca por pedido de aprovação (aprovacao-clique.js).
const APROVAVEIS = new Set(['commit-sem-autorizacao', 'merge-sem-autorizacao', 'push-sem-autorizacao', 'comentario-pr-sem-autorizacao']);

// Sessão principal = não é executor (PHATI_EXECUTOR_ATIVO) nem adaptador (PHATI_EXECUTOR_ADAPTADOR) nem hook do adaptador
// (PHATI_SEM_CARTAO, que o adaptador põe em todo hook que roda). Não usa CLAUDECODE:
// nem a doc nem o código deste repo garantem essa variável nos hooks. Sem garantia, falha fechado: o pedido de
// aprovação (deny) vale para quem não provou ser executor ou adaptador. A marca vem do ambiente do processo do hook,
// que o comando do agente não alcança: `PHATI_SEM_CARTAO=1 git push` no texto não muda o ambiente.
function sessaoPrincipal(ambiente) {
  return ambiente.PHATI_EXECUTOR_ATIVO !== '1' && ambiente.PHATI_EXECUTOR_ADAPTADOR !== '1' && ambiente.PHATI_SEM_CARTAO !== '1';
}

// Tira a regra que o ambiente desligou. Regra sem `desligavel` é sempre ativa.
function regrasAtivas(ambiente) {
  return REGRAS.filter((regra) => !regra.desligavel || ambiente[regra.desligavel] !== '0');
}

function emitir(nome, decisao, porque, extra = '') {
  console.log(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: decisao,
      permissionDecisionReason:
        `[autorizacao-gate/${nome}] ${porque}`
        // No `ask`, o proprio prompt E o pedido de autorizacao: mandar o agente
        // "pedir antes de reemitir" faria ele pedir duas vezes a mesma coisa.
        // No `deny` nao ha prompt, entao a saida de escape precisa vir no texto.
        + (decisao === 'ask'
          ? ''
          : `\n\nPeca a autorizacao ao mantenedor no formato "APROVACAO NECESSARIA" `
            + `(Acao / Motivo / Risco / Rollback / Escopo / Comandos) antes de reemitir.`)
        + extra,
    },
  }));
}

lerPayload((raw) => {
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.exit(0); // payload ilegivel nunca bloqueia trabalho
  }
  const command = payload?.tool_input?.command ?? '';
  if (!command) process.exit(0);

  const { alvo, profundo } = canonico(command);
  if (profundo) {
    emitir('profundidade', 'deny', 'Comando aninhado além do limite de análise do hook, com git, gh ou comando de sistema dentro. Rode em comando simples.');
    process.exit(0);
  }

  for (const regra of regrasAtivas(process.env)) {
    const casa = regra.casa ? regra.casa({ alvo, command, cwd: payload?.cwd }) : regra.test.test(alvo);
    if (!casa) continue;

    // Só o commit mostra branch e último commit: é a ação em que o mantenedor precisa
    // conferir a branch antes de aprovar. O `ask` do commit segue mesmo sem leitura.
    const aviso = regra.nome === 'commit-sem-autorizacao' ? avisoCommit(contextoRepo(payload?.cwd)) : '';
    if (APROVAVEIS.has(regra.nome) && sessaoPrincipal(process.env)) {
      const barrado = pedirAprovacao(payload, command, process.env.HOME || os.homedir());
      if (!barrado) process.exit(0);
      console.log(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: `[autorizacao-gate/${regra.nome}] ${regra.porque}${aviso}\n\n${barrado.motivo}`,
        },
      }));
      process.exit(0);
    }
    emitir(regra.nome, regra.decisao, regra.porque, aviso);
    process.exit(0);
  }

  process.exit(0);
});
