#!/usr/bin/env node
// implantacao-gate — PreToolUse(Bash): NEGA a execução direta dos scripts de implantação
// na VM, e PERGUNTA antes do trocar-banco.sh.
//
// Regras:
//   1. deny `implantar-direto`: implantar.sh (inclui as funções reverter e trocar dele),
//      restaurar.sh e backup.sh. A implantação passa só pelo workflow GitHub Actions
//      `implantar`: `gh workflow run implantar --ref main -f sha=<SHA>` (o `--ref main` é
//      obrigatório: sem ele o Environment recusa).
//   2. ask `trocar-banco`: trocar-banco.sh não tem workflow; cada execução é decisão do
//      mantenedor, então pergunta em vez de negar.
//   3. ask `instalar-script`: instalar script protegido em /opt/phati/bin/ com a forma exata
//      `install -o root -g root -m 755 <origem...> /opt/phati/bin/` (opcional `rtk`/`bypass` antes e
//      `sudo -n` antes do install). Qualquer outra opção, destino, glob ou redireção sai
//      dessa forma e segue como antes (deny). Se outro segmento do comando nega, o resultado é deny.
//      Origem com basename `implantar.sh` sai dessa forma (o destino-diretório grava o mesmo nome): cai no deny.
//   4. ask `reinstalar-implantar` (decisão do mantenedor, 2026-12-07): só o comando inteiro exato
//      `git cat-file blob <blob> | sudo install -o root -g root -m 755 /dev/stdin /opt/phati/bin/implantar.sh`.
//      O blob (SHA de 40 hex) tem que ser o de `scripts/implantar.sh` em origin/main, e origin/main tem que ser
//      o remoto (`git ls-remote`). Bytes vêm do objeto do git pelo SHA, nunca de arquivo: o que o hook confere é o
//      que o comando instala, sem janela entre a checagem e a aprovação. Pergunta, nunca allow. Qualquer falha
//      (git, SHA diferente, remoto diferente, rede) cai no deny da regra 1.
//
// Desenho (inverte o parse antigo, que só seguia embrulhos e deixava escapar `source`,
// `eval`, `timeout`, `xargs`, `ln`, `<(...)` e `echo x | bash`):
//   a) Um segmento (corte em `;`, `&&`, `||`, `|`, `&`, parênteses, `$(` e crase, mesmo dentro de
//      aspas; escape `\` e aspa fechada não cortam; aspa aberta falha fechada) que
//      MENCIONA um script protegido, por basename, é negado, salvo quando a palavra de
//      comando efetiva dele é verbo de leitura/teste (LEITURA, git log|diff|..., sed -n,
//      bash -n, node --test). Os embrulhos (rtk, sudo, env, exec, ssh, bash -c) saem antes.
//   b) Quem executa o que recebe pelo stdin (shell sem arquivo, `source`, `eval`, `xargs`)
//      é negado quando o comando inteiro cita script protegido, porque o texto citado é o
//      que roda. Cobre `echo scripts/x | bash`, `bash <(cat scripts/x)`, `source <(...)`.
//   c) Texto de mensagem não executa: valor de -m/-F/--body/--title/--body-file sai da análise
//      (separarTexto), salvo quando tem `$` ou crase: aí fica, e a substituição é vista por quem a
//      consome (alvosDaSubstituicao). Corpo de heredoc sai
//      só quando o comando que o recebe é consumidor de texto (cat, tee, git, gh); se quem recebe é
//      shell, source, eval, xargs, ssh ou desconhecido, o corpo entra na análise (falha fechada).
//      Assim `git commit -m "fix: implantar.sh"` passa, `git commit -m "$(scripts/implantar.sh x)"` nega,
//      e `bash <<'EOF'` com script no corpo nega.
//   Com isso `ln -s scripts/implantar.sh /tmp/x` nega (ln não é leitura e o nome está no
//   segmento), e `gh workflow run implantar` passa (não cita script). `gh` com script citado
//   nega pela regra (a), porque gh não é verbo de leitura.
//
// shortcut: o desembrulho cobre rtk/bypass/proxy, sudo, env, nohup, exec, command, time, ssh
//   e bash/sh (-c e arquivo). `timeout` e `nice` não são seguidos: `timeout 5 cat scripts/x` nega
//   (falha fechada). Upgrade: incluir o embrulho quando um caso real pedir.
// shortcut: nomes de script que entram por stdin de comando que não cita o nome
//   (`ls scripts | xargs bash`, `find ... -exec bash {} \;`) não são vistos. Upgrade: parser de shell.
// shortcut: `sed -n` com o comando `e` do GNU e comando montado em arquivo antes
//   (`printf 'scripts/implantar.sh' > /tmp/x; sh /tmp/x`) não são vistos. Upgrade: parser de shell.
// shortcut: o split ignora heredoc e substituição aninhada além de um nível. Upgrade: parser de shell.
//
// Falha aberta: payload ilegível, comando vazio ou erro interno saem com 0 sem saída. Decisão de
// projeto: nunca bloquear trabalho por payload ilegível. Um gate que derruba o turno é desligado na
// primeira vez que atrapalha.

'use strict';

const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { lerPayload } = require(path.join(__dirname, 'ler-payload.js'));

const REGRAS = [
  {
    nome: 'implantar-direto',
    decisao: 'deny',
    scripts: ['implantar.sh', 'restaurar.sh', 'backup.sh'],
    porque: 'A implantação na VM passa só pelo workflow GitHub Actions `implantar`, com o SHA de dev que já está com CI verde. Execução direta de script de implantação na VM fica barrada. Use: gh workflow run implantar --ref main -f sha=<SHA>',
  },
  {
    nome: 'trocar-banco',
    decisao: 'ask',
    scripts: ['trocar-banco.sh'],
    porque: 'trocar-banco.sh não tem workflow no GitHub Actions. Cada execução na VM exige a decisão do mantenedor, por ação: confirme antes de rodar.',
  },
];
const PROTEGIDOS = new Set(REGRAS.flatMap((r) => r.scripts));
// Regra da forma exata de instalação. Não tem scripts próprios: é reconhecida por segmento (separarInstalacao).
const INSTALAR = {
  nome: 'instalar-script',
  decisao: 'ask',
  porque: 'Instalar script protegido em /opt/phati/bin/ na VM exige a decisão do mantenedor, por ação: confirme antes de rodar. Executar o script continua negado.',
};
const INSTALACAO_FORMA = /^(?:(?:rtk|bypass)\s+)?(?:sudo(?:\s+-n)?\s+)?install\s+-o\s+root\s+-g\s+root\s+-m\s+755\s+(.+)$/;
const DESTINO_INSTALACAO = '/opt/phati/bin/';
const CAMINHO_SIMPLES = /^[A-Za-z0-9_./][A-Za-z0-9_./-]*$/;
// Regra da reinstalação exata de implantar.sh. Casa o comando inteiro (sem trim, sem encadeamento). Os bytes vêm
// do objeto do git pelo SHA (blob): nenhum arquivo é lido pelo caminho, então não há janela entre conferir e instalar.
const REINSTALAR_FORMA = /^git cat-file blob ([0-9a-f]{40}) \| sudo install -o root -g root -m 755 \/dev\/stdin \/opt\/phati\/bin\/implantar\.sh$/;
const REINSTALAR = {
  nome: 'reinstalar-implantar',
  decisao: 'ask',
  porque: 'Reinstalar implantar.sh em /opt/phati/bin/ na VM exige a decisão do mantenedor, por ação: o blob instalado é o de scripts/implantar.sh em origin/main (commit conferido com o remoto). Executar o script continua negado.',
};
const ENTRADA_PADRAO = /\/dev\/stdin|\/dev\/fd\/0|\/proc\/self\/fd\/0/;
const GRAVACAO_PADRAO = {
  nome: 'gravar-entrada-padrao',
  decisao: 'deny',
  porque: 'Gravar em /opt/phati/bin/ a partir da entrada padrão só pela forma exata de reinstalação de implantar.sh (git cat-file blob <SHA> | sudo install ... /dev/stdin /opt/phati/bin/implantar.sh). Outro uso nega.',
};
// Token de caminho em /opt/phati/ com caractere que o shell expande ou troca (`*?[{`, `$`, crase, `\`).
const DESTINO_OPACO = /\/opt\/phati\/[^\s;&|()<>]*[*?[{$`\\]/;
const DESTINO_OPACO_REGRA = {
  nome: 'destino-opaco',
  decisao: 'deny',
  porque: 'Caminho em /opt/phati/ com glob, chave, variável ou escape não tem o nome final conferível pelo gate. Use o caminho literal; reinstalar implantar.sh só pela forma exata.',
};
const RAIZ_REPO = path.join(__dirname, '..', '..');
const SHA_HEX = /^[0-9a-f]{40}$/;
// Commit e blob de scripts/implantar.sh em origin/main, com o commit conferido contra o remoto (git ls-remote, só leitura).
// Sem fetch: origin/main local velho com remoto novo nega. Qualquer falha devolve null: a regra nega.
function lerReferenciaImplantar(executar = execFileSync) {
  const opcoes = { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', timeout: 15000 };
  try {
    const commit = executar('git', ['-C', RAIZ_REPO, 'rev-parse', '--verify', 'origin/main^{commit}'], opcoes).trim();
    const remoto = executar('git', ['-C', RAIZ_REPO, 'ls-remote', 'origin', 'refs/heads/main'], opcoes).split(/\s/)[0];
    const blob = executar('git', ['-C', RAIZ_REPO, 'rev-parse', '--verify', 'origin/main:scripts/implantar.sh'], opcoes).trim();
    if (!SHA_HEX.test(commit) || remoto !== commit || !SHA_HEX.test(blob)) return null;
    return { commit, blob };
  } catch {
    return null;
  }
}

const EMBRULHOS = new Set(['rtk', 'bypass', 'proxy', 'sudo', 'env', 'nohup', 'exec', 'command', 'time']);
// Opções que levam argumento logo depois, por embrulho: `sudo -u root cmd`, `env -u VAR cmd`, `exec -a nome cmd`.
const ARG_DO_EMBRULHO = {
  sudo: new Set(['-u', '-g', '-p', '-C', '-D', '-r', '-t', '-T', '-U']),
  env: new Set(['-u', '-C']),
  exec: new Set(['-a']),
};
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash']);
// ssh: opções que levam argumento; depois delas vem o host e o resto é o comando remoto.
const SSH_COM_ARG = new Set(['-p', '-i', '-l', '-o', '-F', '-J', '-b', '-c', '-D', '-E', '-e', '-I', '-L', '-m', '-O', '-Q', '-R', '-S', '-W', '-w']);
const ATRIBUICAO = /^[A-Za-z_][A-Za-z0-9_]*=/;
// Verbos que só leem, listam ou checam. Só valem para segmento que cita script protegido.
const LEITURA = new Set(['rg', 'grep', 'cat', 'head', 'tail', 'less', 'ls', 'wc', 'stat', 'file', 'echo', 'printf', 'shellcheck', 'read']);
// Tarefas do Turborepo que só executam teste/tipo: rodam o próprio código, como `node --test`.
const TESTE_TAREFAS = new Set(['testes', 'testes:python', 'testes:node', 'testes:flock', 'testes:navegador', 'tipos']);
// git add/commit/push/status/restore só mexem em índice, histórico ou rede: o nome do script é caminho
// ou mensagem, não execução. `checkout` só vale com `--` (restaura arquivo, não troca de branch).
const GIT_LEITURA = new Set(['log', 'diff', 'show', 'grep', 'blame', 'status', 'add', 'commit', 'push', 'restore']);
const GH_PR_LEITURA = new Set(['create', 'edit', 'view', 'checks']);
// Quem executa o que recebe como comando ou pelo stdin.
const CONSUMIDORES = new Set(['source', '.', 'eval', 'xargs']);
// Quem só grava, repassa ou envia texto: o corpo de heredoc que cai nele é dado (ver corpoEhDado).
const CONSUMIDOR_DE_TEXTO = new Set(['cat', 'tee', 'git', 'gh', 'wc', 'tr']);
// Valor de -m/-F/--body/--title/--body-file é texto de mensagem: não executa. Corpo de heredoc só é texto quando o
// consumidor é de texto (corpoEhDado). Valor com `$` ou crase fica na análise: a substituição nele depende de quem a consome.
const HEREDOC = /<<-?\s*(['"]?)(\w+)\1([^\n]*)\n([\s\S]*?)\n\s*\2[ \t]*(?=\n|$)/g;
const VALOR_TEXTO = /(^|\s)(?:-m|-F|--body-file|--body|--title)(?:\s+|=)("(?:[^"\\]|\\.)*"|'[^']*'|[^\s;&|()]+)/g;
const SUBSTITUICAO = /\$\(((?:[^()]|\([^()]*\))*)\)|`([^`]*)`/g;

// Tira embrulhos, prefixos de atribuição e o `-c` dos shells. Devolve a palavra de comando efetiva:
// { cmd (basename), resto (tokens dela em diante), semExecucao, alimentaShell }, ou null.
// `bash -n` só checa sintaxe. Shell sem arquivo nem -c lê o comando do stdin (`alimentaShell`).
function efetivo(tokens) {
  let i = 0;
  // Texto citado que o comando executa (`bash -c`, `ssh`): quem chama analisa a string dele.
  let executaTexto = false;
  while (i < tokens.length) {
    const w = tokens[i];
    const base = path.basename(w);
    if (ATRIBUICAO.test(w)) {
      i += 1;
    } else if (EMBRULHOS.has(base)) {
      const comArg = ARG_DO_EMBRULHO[base];
      i += 1;
      while (i < tokens.length && tokens[i].startsWith('-')) {
        if (comArg?.has(tokens[i])) i += 1;
        i += 1;
      }
    } else if (base === 'ssh') {
      executaTexto = true;
      i += 1;
      while (i < tokens.length && tokens[i].startsWith('-')) {
        if (SSH_COM_ARG.has(tokens[i])) i += 1;
        i += 1;
      }
      i += 1; // host
    } else if (SHELLS.has(base)) {
      let j = i + 1;
      let inline = false;
      let semExecucao = false;
      while (j < tokens.length && tokens[j].startsWith('-')) {
        const opt = tokens[j];
        if (!opt.startsWith('--')) {
          if (opt.includes('c')) inline = true;
          if (opt.includes('n')) semExecucao = true;
        }
        j += 1;
      }
      if (inline) {
        executaTexto = true;
        i = j; // `bash -c "..."`: o restante já está em tokens, o laço segue desembrulhando
        continue;
      }
      const alimentaShell = !semExecucao && (j >= tokens.length || tokens[j].startsWith('<'));
      return { cmd: base, resto: tokens.slice(i), semExecucao, alimentaShell, executaTexto };
    } else {
      return { cmd: base, resto: tokens.slice(i), semExecucao: false, alimentaShell: false, executaTexto };
    }
  }
  return null;
}

// Verbo que só lê, lista ou checa: citar script protegido nele não executa nada.
function ehLeitura(e) {
  if (e.semExecucao) return true; // bash -n / sh -n
  const args = e.resto.slice(1);
  if (LEITURA.has(e.cmd)) return !args.some((t) => t === '--pre' || t.startsWith('--pre=')); // rg --pre roda um programa por arquivo
  if (e.cmd === 'sed') return args[0] === '-n' && !args.some((t) => /^-\w*i/.test(t) || t.startsWith('--in-place'));
  // git grep -O / --open-files-in-pager roda um programa sobre os arquivos (como rg --pre): não é leitura.
  if (e.cmd === 'git' && args[0] === 'grep') return !args.some((t) => /^-[a-zA-Z]*O/.test(t) || /^--o/.test(t));
  if (e.cmd === 'git') return GIT_LEITURA.has(args[0]) || (args[0] === 'checkout' && args.includes('--'));
  if (e.cmd === 'gh') return args[0] === 'pr' && GH_PR_LEITURA.has(args[1]);
  if (e.cmd === 'node') return args[0] === '--test';
  return ehComandoDeTeste(e.cmd, args);
}

// `turbo run <tarefas>` só é teste quando TODAS as tarefas pedidas são de teste/tipo. Argumento depois de `--`
// vai para a tarefa (ex.: filtro do pytest), não é tarefa: não decide. Qualquer tarefa fora da lista nega.
function ehTurboDeTeste(args) {
  if (args[0] !== 'run') return false;
  const corte = args.indexOf('--');
  const pedidas = args.slice(1, corte === -1 ? undefined : corte).filter((t) => !t.startsWith('-'));
  return pedidas.length > 0 && pedidas.every((t) => TESTE_TAREFAS.has(t));
}

// Reconhece os invólucros reais do repo: `npm run testes[:x]`, `npx turbo run ...` e o binário local `turbo run ...`.
function ehComandoDeTeste(cmd, args) {
  if (cmd === 'npm') return args[0] === 'run' && TESTE_TAREFAS.has(args[1]);
  if (cmd === 'npx') return args[0] === 'turbo' && ehTurboDeTeste(args.slice(1));
  if (cmd === 'turbo') return ehTurboDeTeste(args);
  return false;
}

// Argumento literal de echo/printf é dado, não execução.
const ECO_LITERAL = /\b(?:echo|printf)\s+(['"])(?:(?!\1)[^$\\]|\\.)*\1/g;

// Corta o texto em segmentos simples. Respeita aspas simples e duplas e o escape `\`: `;`, `|`, `&`,
// parênteses e nova linha dentro de aspas não cortam. `$(` e crase abrem texto de comando (cortam e
// voltam a ser comando até o `)` ou a crase de fechamento), mesmo dentro de aspas simples ou duplas. Devolve os
// segmentos crus (com aspas), ou null se alguma aspa ou substituição ficou aberta.
function cortarSegmentos(texto) {
  const segs = [];
  const pilha = []; // substituições abertas: { aspa de fora, tipo: '(' | '`', prof: parênteses internos }
  let atual = '';
  let aspa = null; // null | '"' | "'"
  const corta = () => {
    segs.push(atual);
    atual = '';
  };
  for (let i = 0; i < texto.length; i++) {
    const c = texto[i];
    // `$(` e crase são examinados também dentro de aspa simples: o texto substituído roda, então
    // a aspa não esconde o comando (falha fechada, como no HEAD).
    if (c === '$' && texto[i + 1] === '(') {
      pilha.push({ aspa, tipo: '(', prof: 0 });
      aspa = null;
      corta();
      i += 1;
    } else if (c === '`') {
      const topo = pilha.at(-1);
      if (topo?.tipo === '`') {
        pilha.pop();
        aspa = topo.aspa;
      } else {
        pilha.push({ aspa, tipo: '`', prof: 0 });
        aspa = null;
      }
      corta();
    } else if (aspa === "'") {
      if (c === "'") aspa = null;
      atual += c;
    } else if (c === '\\') {
      atual += c + (texto[i + 1] ?? '');
      i += 1;
    } else if (aspa === '"') {
      if (c === '"') aspa = null;
      atual += c;
    } else if (c === '"' || c === "'") {
      aspa = c;
      atual += c;
    } else if (c === '(') {
      const topo = pilha.at(-1);
      if (topo?.tipo === '(') topo.prof += 1;
      corta();
    } else if (c === ')') {
      const topo = pilha.at(-1);
      if (topo?.tipo === '(') {
        if (topo.prof === 0) {
          pilha.pop();
          aspa = topo.aspa;
        } else {
          topo.prof -= 1;
        }
      }
      corta();
    } else if (c === ';' || c === '&' || c === '|' || c === '\n') {
      corta();
    } else {
      atual += c;
    }
  }
  if (aspa !== null || pilha.length > 0) return null;
  corta();
  return segs;
}

// Tokens de um segmento cru: aspas viram espaço, então `rg "a b"` dá dois tokens (mais tokens = mais
// alvos vistos, nunca menos).
function tokenizar(bruto) {
  return bruto.replace(/['"]/g, ' ').trim().split(/\s+/).filter(Boolean);
}

// Conteúdo das strings citadas de um segmento: é o comando que `bash -c` e `ssh` executam.
const CITACAO = /"((?:[^"\\]|\\.)*)"|'([^']*)'/g;
function citacoes(bruto) {
  return [...bruto.matchAll(CITACAO)].map((m) => m[1] ?? m[2]);
}

// Grupos de comando da linha do heredoc: separados por `;`, `&&`, `||`, `&`, parênteses e substituições; cada grupo
// é uma lista de segmentos ligados por `|` (ou `|&`). Aspas e `\` não cortam.
function gruposDeLinha(linha) {
  const grupos = [];
  let grupo = [];
  let atual = '';
  let aspa = null;
  const fechaSeg = () => {
    grupo.push(atual);
    atual = '';
  };
  const fechaGrupo = () => {
    fechaSeg();
    grupos.push(grupo);
    grupo = [];
  };
  for (let i = 0; i < linha.length; i++) {
    const c = linha[i];
    if (aspa) {
      if (c === aspa) aspa = null;
      atual += c;
    } else if (c === '\\') {
      atual += c + (linha[i + 1] ?? '');
      i += 1;
    } else if (c === '"' || c === "'") {
      aspa = c;
      atual += c;
    } else if (c === '|' && linha[i + 1] === '|') {
      fechaGrupo();
      i += 1;
    } else if (c === '|') {
      fechaSeg();
      if (linha[i + 1] === '&') i += 1; // `|&` também é pipe
    } else if (c === '&' && linha[i + 1] === '&') {
      fechaGrupo();
      i += 1;
    } else if (c === ';' || c === '&' || c === '(' || c === ')' || c === '`' || (c === '$' && linha[i + 1] === '(')) {
      fechaGrupo();
      if (c === '$') i += 1;
    } else {
      atual += c;
    }
  }
  fechaGrupo();
  return grupos;
}

// O corpo de heredoc é dado (não executa) só quando o grupo do `<<` é de consumidor de texto (cat, tee, git, gh...)
// e nenhum segmento dele é shell, source, eval, xargs, ssh ou comando desconhecido. Qualquer outro caso analisa o
// corpo: falha fechada. Ex.: `bash <<'EOF'`, `ssh host <<EOF`, `cat <<EOF | bash`, `sudo bash <<EOF` executam o corpo.
function corpoEhDado(linha) {
  const grupo = gruposDeLinha(linha).find((g) => g.some((s) => s.includes('<<')));
  if (!grupo) return false;
  return grupo.every((seg) => {
    const tokens = tokenizar(seg);
    if (tokens.length === 0) return true;
    const e = efetivo(tokens);
    if (!e) return false;
    if (e.semExecucao) return true;
    return CONSUMIDOR_DE_TEXTO.has(e.cmd) && !e.alimentaShell && !e.executaTexto;
  });
}

// Tira o texto de mensagem (heredoc e -m/-F/--body/--title/--body-file) e devolve o comando que executa.
// Corpo de heredoc que executa entra na análise inteira. Os `$(...)` e as crases de dentro de corpo de heredoc que é dado viram comandos no fim, para continuarem sendo vistos.
function separarTexto(comando) {
  const ignorado = [];
  const executado = [];
  let exec = comando.replace(HEREDOC, (_, _aspas, _marca, resto, corpo, offset) => {
    const inicio = comando.lastIndexOf('\n', offset) + 1;
    const fim = comando.indexOf('\n', offset);
    const linha = comando.slice(inicio, fim === -1 ? undefined : fim);
    if (corpoEhDado(linha)) ignorado.push(corpo);
    else executado.push(corpo);
    return resto;
  });
  exec = exec.replace(VALOR_TEXTO, (casa, pre, valor) => {
    if (/[$`]/.test(valor)) return casa; // substituição dentro do valor: fica na análise
    return pre;
  });
  const substituidos = [];
  for (const texto of ignorado) {
    for (const m of texto.matchAll(SUBSTITUICAO)) substituidos.push(m[1] ?? m[2]);
  }
  return [exec, ...executado, ...substituidos].join('\n');
}

// Tokens do texto inteiro, sem o echo literal removido: `echo 'x' | bash` ainda cita o script.
function tokensDoTexto(comando) {
  return comando.split(/[\s;&|()<>`'"]+/).filter(Boolean);
}

function alvosProtegidos(tokens) {
  return tokens.map((t) => path.basename(t)).filter((n) => PROTEGIDOS.has(n));
}

// Substituição `$(...)` ou crase que cita script protegido. O texto dela vira argumento ou comando do segmento de
// fora: se esse segmento não é de leitura, ou a substituição ocupa a posição de comando, o resultado executa.
// Cada substituição protegida vira uma marca no texto e o segmento que a contém decide. Substituição sem script
// protegido sai daqui (a análise de segmentos já a vê). Aspa aberta: falha fechada, nega todas as citadas.
const MARCA_SUBST = /^SUBSTPROTEGIDA(\d+)$/;
function alvosDaSubstituicao(texto) {
  const marcas = [];
  const sem = texto.replace(SUBSTITUICAO, (_, interno, crase) => {
    const cita = alvosProtegidos(tokensDoTexto(interno ?? crase));
    if (cita.length === 0) return ' ';
    marcas.push(cita);
    return ` SUBSTPROTEGIDA${marcas.length - 1} `;
  });
  const segs = cortarSegmentos(sem);
  if (!segs) return marcas.flat();

  const alvos = [];
  for (const seg of segs) {
    const tokens = tokenizar(seg);
    const marcados = tokens.map((t) => MARCA_SUBST.exec(t)).filter(Boolean);
    if (marcados.length === 0) continue;
    const e = efetivo(tokens);
    if (e && ehLeitura(e)) continue;
    for (const m of marcados) alvos.push(...marcas[Number(m[1])]);
  }
  return alvos;
}

// Alvos protegidos que o texto executa. Recursivo: a string citada de `bash -c` e de `ssh` é outro
// comando e é analisada do mesmo jeito. Aspa aberta: falha fechada, vale qualquer alvo citado no texto.
function alvosDoTexto(texto) {
  const noTexto = alvosProtegidos(tokensDoTexto(texto));
  const porSubstituicao = alvosDaSubstituicao(texto);
  const segs = cortarSegmentos(texto.replace(ECO_LITERAL, ' '));
  if (!segs) return [...noTexto, ...porSubstituicao];

  const alvos = [...porSubstituicao];
  for (const bruto of segs) {
    const tokens = tokenizar(bruto);
    if (tokens.length === 0) continue;
    const e = efetivo(tokens);
    if (!e || !ehLeitura(e)) alvos.push(...alvosProtegidos(tokens));
    if (e && (CONSUMIDORES.has(e.cmd) || e.alimentaShell)) alvos.push(...noTexto);
    if (e?.executaTexto) for (const citado of citacoes(bruto)) alvos.push(...alvosDoTexto(citado));
  }
  return alvos;
}

// Devolve { origens, destino } se o segmento for exatamente a instalação permitida, ou null.
// Cada origem é caminho simples (sem aspa, `$`, glob, redireção) cujo basename é script protegido.
function instalacaoPermitida(seg) {
  const m = seg.trim().match(INSTALACAO_FORMA);
  if (!m) return null;
  const args = m[1].split(/\s+/);
  const destino = args.at(-1);
  const origens = args.slice(0, -1);
  if (destino !== DESTINO_INSTALACAO && destino !== DESTINO_INSTALACAO.slice(0, -1)) return null;
  if (origens.length === 0) return null;
  if (!origens.every((o) => CAMINHO_SIMPLES.test(o) && PROTEGIDOS.has(path.basename(o)))) return null;
  // Destino-diretório grava o basename da origem: implantar.sh por aqui não tem conferência de bytes, então nega.
  if (origens.some((o) => path.basename(o) === 'implantar.sh')) return null;
  return { origens, destino: DESTINO_INSTALACAO };
}

// Tira os segmentos que são a instalação permitida. Devolve { instalacoes, resto } ou null se não há instalação
// permitida. Com `<<` no comando devolve null: heredoc segue pela análise comum (falha fechada).
function separarInstalacao(comando) {
  if (comando.includes('<<')) return null;
  const segs = cortarSegmentos(comando);
  if (!segs) return null;
  const formas = segs.map(instalacaoPermitida);
  const instalacoes = formas.filter(Boolean);
  if (instalacoes.length === 0) return null;
  return { instalacoes, resto: segs.filter((_, i) => !formas[i]).join(';') };
}

// Análise comum: { regra, alvo } da primeira regra (na ordem de REGRAS) que casa algum alvo, ou null.
function decidirComum(comando) {
  const alvos = alvosDoTexto(separarTexto(comando));
  const regra = REGRAS.find((r) => r.scripts.some((n) => alvos.includes(n)));
  if (!regra) return null;
  return { regra, alvo: regra.scripts.find((n) => alvos.includes(n)) };
}

// Devolve { commit, blob } se o comando inteiro for a reinstalação exata e o blob dele for o de origin/main.
// Qualquer erro ou divergência devolve null (nega). Não lê arquivo: o blob é o objeto do git, imutável pelo SHA.
function reinstalacaoImplantar(comando, lerRef) {
  const m = comando.match(REINSTALAR_FORMA);
  if (!m) return null;
  try {
    const referencia = lerRef();
    if (!referencia || referencia.blob !== m[1]) return null;
    return { commit: referencia.commit, blob: m[1] };
  } catch {
    return null;
  }
}

// Verbos que gravam em caminho de destino. Só segmento com um deles (ou com redireção) conta para destino-opaco.
const GRAVA = new Set(['install', 'cp', 'mv', 'ln', 'tee', 'dd', 'rsync', 'scp']);
const REDIRECAO = />>?\s*("[^"]*"|'[^']*'|[^\s;&|()<>]+)/g;
// Devolve o token de destino opaco que um segmento que grava (ou redireciona) escreve, ou null. Recursivo: a string
// citada de `bash -c` e de `ssh` é outro comando. Texto de mensagem já saiu por separarTexto. Aspa aberta: falha fechada.
function destinoOpacoDeGravacao(texto) {
  const segs = cortarSegmentos(texto);
  if (!segs) return texto.match(DESTINO_OPACO)?.[0] ?? null;
  for (const seg of segs) {
    const tokens = tokenizar(seg);
    if (tokens.length === 0) continue;
    const e = efetivo(tokens);
    if (!e) continue;
    if (e.executaTexto) {
      for (const citado of citacoes(seg)) {
        const achado = destinoOpacoDeGravacao(citado);
        if (achado) return achado;
      }
    }
    if (GRAVA.has(e.cmd)) {
      const achado = seg.match(DESTINO_OPACO)?.[0];
      if (achado) return achado;
    }
    for (const m of seg.matchAll(REDIRECAO)) {
      const achado = m[1].match(DESTINO_OPACO)?.[0];
      if (achado) return achado;
    }
  }
  return null;
}

// Devolve { regra, alvo } ou null. Reinstalação exata pergunta; instalação permitida pergunta, mas o resto do
// comando é analisado antes: se ele nega (deny), o deny vence o ask.
function decidir(comando, lerRef = lerReferenciaImplantar) {
  const reinstalada = reinstalacaoImplantar(comando, lerRef);
  if (reinstalada) {
    const { commit, blob } = reinstalada;
    return { regra: REINSTALAR, alvo: `reinstalar blob ${blob} (origin/main ${commit}) em /opt/phati/bin/implantar.sh` };
  }
  // A forma pelo blob grava bytes sem nome protegido na origem: sem esta checagem, `git cat-file blob <SHA> | sudo install
  // ... /dev/stdin /opt/phati/bin/implantar.sh.bak` passaria. Entrada padrão para dentro de /opt/phati/bin/ só na forma exata
  // (a forma exata que falha a conferência cai no deny de implantar-direto, pelo destino implantar.sh).
  if (ENTRADA_PADRAO.test(comando) && comando.includes(DESTINO_INSTALACAO) && !REINSTALAR_FORMA.test(comando)) {
    return { regra: GRAVACAO_PADRAO, alvo: 'entrada padrão' };
  }
  // Destino de gravação em /opt/phati/ com glob, chave, variável ou escape: o nome real só existe na hora do shell
  // (`impl*`, `implantar\.sh`, `{implantar.sh,x}`), então o gate não o vê. Só segmento que grava conta.
  const opaco = destinoOpacoDeGravacao(separarTexto(comando));
  if (opaco) return { regra: DESTINO_OPACO_REGRA, alvo: opaco };
  const sep = separarInstalacao(comando);
  if (!sep) return decidirComum(comando);
  const veredito = decidirComum(sep.resto);
  if (veredito) return veredito;
  const origens = sep.instalacoes.flatMap((i) => i.origens);
  return { regra: INSTALAR, alvo: `instalar ${origens.join(', ')} em ${DESTINO_INSTALACAO}` };
}

if (require.main === module) {
  lerPayload((raw) => {
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      process.exit(0); // payload ilegível nunca bloqueia trabalho
    }
    const comando = payload?.tool_input?.command ?? '';
    if (typeof comando !== 'string' || !comando.trim()) process.exit(0);

    const veredito = decidir(comando);
    if (veredito) {
      const { regra, alvo } = veredito;
      const motivo = `[implantacao-gate/${regra.nome}] ${alvo}: ${regra.porque}`;
      console.log(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: regra.decisao,
          permissionDecisionReason: motivo,
        },
      }));
    }
    process.exit(0);
  });
}

module.exports = { decidir, efetivo, cortarSegmentos, lerReferenciaImplantar };
