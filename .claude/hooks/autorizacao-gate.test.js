#!/usr/bin/env node
// Suite do autorizacao-gate.
//
// Metade negativa e obrigatoria: um gate que bloqueia trabalho legitimo e
// desligado na primeira vez que atrapalha, e ai nao protege mais nada. Os casos
// read-only abaixo existem porque o AGENTS.md declara read-only SEMPRE permitido
// como regra petrea — se um deles falhar, o hook esta errado, nao o teste.

'use strict';

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');
const assert = require('node:assert/strict');

const HOOK = path.join(__dirname, 'autorizacao-gate.js');
// phati-specs ao lado do phati-dev (../phati-specs). O hook só compara o realpath desse diretório, então basta
// a pasta existir. No CI (runner clona só o phati-dev) ela não existe: o teste cria a pasta vazia e a remove
// ao fim (ver `after`). Nunca mexe em um phati-specs que já exista.
const PHATI_DEV = path.join(__dirname, '..', '..');
const SPECS = path.join(PHATI_DEV, '..', 'phati-specs');
const SPECS_CRIADO_AQUI = !fs.existsSync(SPECS);
if (SPECS_CRIADO_AQUI) fs.mkdirSync(SPECS);
// HOME vazio: a sessão principal consulta ~/.claude/state/aprovacao-clique; o teste nunca lê a autorização real.
const HOME_VAZIA = fs.mkdtempSync(path.join(os.tmpdir(), 'autorizacao-home-'));

// `ambiente` sobrepõe o do processo; sem `PHATI_GATE_WORKTREE` explícita, a variável sai do ambiente do filho
// (o teste não herda a configuração da máquina de quem roda). `cwd` vai no payload, como o Claude Code faz.
function rodar(command, ambiente = {}, cwd) {
  // CLAUDECODE=1 simula a sessão principal do Claude Code (o que o Claude Code põe no ambiente dos hooks).
  const env = { ...process.env, HOME: HOME_VAZIA, CLAUDECODE: '1', ...ambiente };
  if (!('PHATI_GATE_WORKTREE' in ambiente)) delete env.PHATI_GATE_WORKTREE;
  const saida = execFileSync('node', [HOOK], {
    input: JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      cwd,
      tool_input: { command },
    }),
    encoding: 'utf8',
    env,
  });
  if (!saida.trim()) return null;
  return JSON.parse(saida).hookSpecificOutput;
}

// [comando, regra esperada ou null se deve passar]
const CASOS = [
  // --- BLOQUEIA: forma direta ---
  ['git commit -m "x"', 'commit-sem-autorizacao'],
  ['git commit -F - <<EOF', 'commit-sem-autorizacao'],
  ['rtk git commit -F msg.txt', 'commit-sem-autorizacao'],
  ['git commit --amend', 'amend-proibido'],
  ['git push --force origin dev', 'push-force'],
  ['git push -f origin dev', 'push-force'],
  ['sudo apt-get install jq', 'pacote-novo'],
  ['apt install tree', 'pacote-novo'],
  ['shutdown -h now', 'vm-desligamento'],
  ['sudo reboot', 'vm-desligamento'],
  ['ssh maruko sudo poweroff', 'vm-desligamento'],
  ['systemctl reboot', 'vm-desligamento'],
  // --- PERGUNTA: apagar branch local à força (`branch -D` e formas equivalentes) ---
  ['git branch -D feat/x', 'branch-forca-sem-confirmacao'],
  ['rtk git branch -D feat/x', 'branch-forca-sem-confirmacao'],
  ['git -C /tmp/x branch --delete --force feat/x', 'branch-forca-sem-confirmacao'],
  ['git branch -d -f feat/x', 'branch-forca-sem-confirmacao'],
  ['git branch -D feat/x && git push origin main', 'push-proibido'],
  // --- PASSA: `branch -d`, listar e busca/mensagem com o texto "branch -D" ---
  ['git branch -d feat/x', null],
  ['git branch --list', null],
  ['git log --grep="branch -D"', null],
  ['rtk rg "branch -D" scripts', null],
  ['git commit -m "remove o uso de branch -D"', 'commit-sem-autorizacao'],

  // --- BLOQUEIA: evasoes que as regras declarativas NAO pegam ---
  // Sao a razao de este hook existir; cada uma foi medida escapando em 2026-09-10.
  ['/usr/bin/git commit -m "x"', 'commit-sem-autorizacao'],
  ['git -C . commit -m "x"', 'commit-sem-autorizacao'],
  ['git -c user.name=x commit -m "y"', 'commit-sem-autorizacao'],
  // Valor de -c ou -C com espaço entre aspas: a normalização antiga cortava no espaço
  // e o `commit` escapava. Medido como defeito antes da correção (2026-11-27).
  ["git -c user.name='A B' -c user.email=x commit -m y", 'commit-sem-autorizacao'],
  ['git -c user.name="A B" -c user.email=x commit -m y', 'commit-sem-autorizacao'],
  ["git -c 'user.name=A B' commit -m y", 'commit-sem-autorizacao'],
  ["git -C '../phati specs' commit -F -", 'commit-sem-autorizacao'],
  ['git -C "../phati specs" commit -F -', 'commit-sem-autorizacao'],
  // Prefixo de variável inline não tira o commit da pergunta.
  ['PHATI_GATE_BRANCH=0 git commit -m x', 'commit-sem-autorizacao'],
  ["PHATI_GATE_BRANCH=0 git -C ../phati-specs -c user.name='A B' commit -F -", 'commit-sem-autorizacao'],
  ["git -c user.name='A B' -c user.email=x commit --amend", 'amend-proibido'],
  ["git -c user.name='A B' -c user.email=x push --force origin feat/x", 'push-force'],
  ['git -C "../phati specs" push -f origin feat/x', 'push-force'],
  ['git --git-dir=/repo/.git commit -m "x"', 'commit-sem-autorizacao'],
  ["git 'commit' -m x", 'commit-sem-autorizacao'],
  ['bash -lc "cd /tmp && git commit -m x"', 'commit-sem-autorizacao'],
  ['echo "$(git commit -m x)"', 'commit-sem-autorizacao'],
  ['rtk git status && git commit -m x', 'commit-sem-autorizacao'],
  ['/usr/bin/git commit --amend', 'amend-proibido'],
  ['bash -lc "sudo apt-get install jq"', 'pacote-novo'],

  // --- PASSA: read-only, petreo no AGENTS.md ---
  ['rtk git status', null],
  ['git status', null],
  ['echo "git push origin feat/x"', null],
  ['rtk git diff AGENTS.md', null],
  ['rtk git log --oneline -5', null],
  ['git show HEAD', null],
  ['git worktree list', null],
  ['ssh maruko docker ps', null],
  ['ssh maruko docker logs site-prod-app', null],
  ['ssh maruko docker inspect site-prod-app', null],

  // --- PASSA: abrir PR sozinho nao empurra ---
  ['gh pr create --base dev --title x', null],

  // --- PASSA: push de branch de trabalho não pede clique; o commit autorizado cobre o push (cartão, 2027-01-01) ---
  ['git push origin feat/x', null],
  ['git -C /x push origin feat/a', null],
  ['rtk git push -u origin feat/x', null],
  ['git -C . push origin feat/x', null],
  ['/usr/bin/git push origin feat/x', null],
  ['sudo -n git push origin feat/x', null],
  ['env -i git push origin feat/x', null],
  ["bash -lc 'cd /tmp && git push origin feat/x'", null],
  ['echo "$(git push origin feat/x)"', null],
  ['git push origin feat/x:feat/x', null],
  ['echo ok && git push origin feat/x', null],
  ['echo a | xargs git push origin feat/x', null],
  ['bash -lc "git push origin feat/x"', null],
  ['echo git push origin feat/x', null],
  ['phati-executor-deepseek --luna "$(git push origin feat/x)" /tmp/x tarefa', null],
  ['git push -f origin feat/x:feat/y', 'push-force'],
  // Texto de push citado como argumento de wrapper do executor é dado, não push.
  ['phati-executor-deepseek --aprovado "git push origin feat/x" /tmp/x tarefa', null],
  ["phati-executor-deepseek --aprovado 'git push origin dev' /tmp/tarefa tarefa", null],

  // --- PERGUNTA: `gh pr comment` publica texto em PR; pede clique (com rtk, -R e dentro de bash -lc) ---
  ['gh pr comment 1 --body oi', 'comentario-pr-sem-autorizacao'],
  ['rtk gh pr comment 1 --body oi', 'comentario-pr-sem-autorizacao'],
  ['gh -R o/r pr comment 1 --body oi', 'comentario-pr-sem-autorizacao'],
  ["bash -lc 'gh pr comment 1 --body oi'", 'comentario-pr-sem-autorizacao'],
  // --- PASSA: texto citado com a frase não é comando; comentário sem execução segue livre ---
  ['echo "gh pr comment 1 --body oi"', null],
  ['gh pr view 1 --comments', null],

  // --- BLOQUEIA: push proibido (dev, main, delete, refspec +ref ou :ref), com rtk, -u e bash -lc ---
  ['git push --delete origin feat/x', 'push-proibido'],
  ['git push -d origin feat/x', 'push-proibido'],
  ['git push origin :feat/x', 'push-proibido'],
  ['git push origin +feat/x', 'push-proibido'],
  ['git push origin HEAD:main', 'push-proibido'],
  ['git push origin feat/x:refs/heads/dev', 'push-proibido'],
  ['git push origin main', 'push-proibido'],
  ['git push -u origin dev', 'push-proibido'],
  ['rtk git push -u origin main', 'push-proibido'],
  ["bash -lc 'git push origin dev'", 'push-proibido'],
  // Empurram toda ref/head e alcançam dev/main: negados mesmo sem destino explícito.
  ['git push --all origin', 'push-proibido'],
  ['git push --branches', 'push-proibido'],
  ['git push --mirror origin', 'push-proibido'],
  ['rtk git push --all', 'push-proibido'],
  ['git push --force-with-lease origin feat/x', 'push-force'],
  // Opções curtas agrupadas: `-f` (force) e `-d` (delete) escondidos em `-fu` e `-ud` não escapam.
  ['git push -fu origin feat/x', 'push-force'],
  ['git push -ud origin feat/x', 'push-proibido'],
  // xargs executa o texto que recebe: o push protegido dentro dele é negado.
  ['echo a | xargs git push origin dev', 'push-proibido'],
  ['echo a | xargs -n1 git push --delete origin feat/x', 'push-proibido'],

  // --- phati-specs (decisão do mantenedor, 2026-12-06): só o destino main é isento, por comando simples ---
  // Feliz: main no phati-specs passa. Infelizes: o resto do phati-specs e o phati-dev seguem negados.
  [`git -C ${SPECS} push origin main`, null],
  [`git -C ${SPECS} push origin HEAD:main`, null],
  [`git -C ${SPECS} push origin dev`, 'push-proibido'],
  [`git -C ${SPECS} push --force origin main`, 'push-force'],
  [`git -C ${SPECS} push origin :main`, 'push-proibido'],
  [`git -C ${SPECS} push origin +main`, 'push-proibido'],
  [`git -C ${SPECS} push --all origin`, 'push-proibido'],
  [`git -C ${SPECS} push --delete origin main`, 'push-proibido'],
  [`git -C ${PHATI_DEV} push origin main`, 'push-proibido'],
  [`cd ${PHATI_DEV} && git push origin main`, 'push-proibido'],
  [`git -C ${SPECS} push origin main && git -C ${PHATI_DEV} push origin main`, 'push-proibido'],
  [`git -C ${SPECS} push origin main && git -C ${PHATI_DEV} push origin feat/x`, null],
  ['git -C "$DIR" push origin main', 'push-proibido'],
  // Prefixo de caminho parecido com o phati-specs não isenta: a comparação é por realpath, não por texto.
  [`git -C ${SPECS}-falso push origin main`, 'push-proibido'],

  // --- PASSA: trabalho comum ---
  ['rtk rg "termo" servidor', null],
  ['rtk git fetch origin', null],
  ['node .claude/hooks/autorizacao-gate.test.js', null],
  ['python -m pytest -q', null],
  ['apt list --installed', null],

  // --- PASSA: dado, nao execucao ---
  // Achado da propria suite (2026-09-10): a primeira versao bloqueava estes,
  // porque testava o texto sem distinguir argumento literal de comando. Falso
  // positivo assim e o que faz um gate ser desligado — e ai ele nao protege
  // mais nada. A distincao dado-vs-execucao e a mesma que o destructive_command_guard
  // faz ("nao bloqueia grep 'rm -rf', bloqueia rm -rf /").
  ['echo "git commit e o assunto do texto"', null],
  ["echo 'rode git worktree add depois'", null],
  ['rtk rg "git commit" docs', null],

  // --- BLOQUEIA: merge (git merge, gh pr merge), com prefixo rtk e dentro de shell ---
  ['git merge origin/dev', 'merge-sem-autorizacao'],
  ['rtk git merge origin/dev', 'merge-sem-autorizacao'],
  ['gh pr merge 78 --squash', 'merge-sem-autorizacao'],
  ['rtk gh pr merge 78', 'merge-sem-autorizacao'],
  ['gh -R o/r pr merge 78', 'merge-sem-autorizacao'],
  ['gh --repo o/r pr merge 78', 'merge-sem-autorizacao'],
  ['gh pr -R o/r merge 78', 'merge-sem-autorizacao'],
  ['gh --repo=o/r pr merge 78', 'merge-sem-autorizacao'],
  ['gh -Ro/r pr merge 78', 'merge-sem-autorizacao'],
  ['gh -R=o/r pr merge 78', 'merge-sem-autorizacao'],
  ['gh pr --repo=o/r -Ro/r -R=o/r merge 78', 'merge-sem-autorizacao'],
  ['gh -Ro/r --repo=o/r pr -Ro/r --repo=o/r merge 78', 'merge-sem-autorizacao'],
  ["bash -lc 'gh --repo=o/r -Ro/r pr -R=o/r --repo o/r merge 78'", 'merge-sem-autorizacao'],
  ["bash -lc 'gh pr --repo=o/r -Ro/r merge 78'", 'merge-sem-autorizacao'],
  ["phati-executor-deepseek --aprovado 'gh -R o/r pr merge 78' /tmp/tarefa tarefa", 'merge-sem-autorizacao'],
  ['origin pr merge 78', 'merge-sem-autorizacao'],
  ['rtk origin pr merge 78', 'merge-sem-autorizacao'],
  ["bash -lc 'git merge x'", 'merge-sem-autorizacao'],
  ['sh -c "git merge x"', 'merge-sem-autorizacao'],
  ['/usr/bin/git merge origin/dev', 'merge-sem-autorizacao'],

  // --- PASSA: parecido com merge, mas não é merge ---
  ['git merge-base HEAD origin/dev', null],
  ['git log --merges --oneline', null],
  ['gh pr view 78', null],
  ['gh --repo=o/r pr view 78', null],
  ['gh pr --repo=o/r view 78', null],
  ["bash -lc 'gh --repo=o/r pr view 78'", null],

  // --- BLOQUEIA: substituicao dentro de echo executa de verdade ---
  ['echo "$(git commit -m x)"', 'commit-sem-autorizacao'],

  // A variavel de desligamento antiga (PHATI_GATE_WORKTREE) nao muda mais nada:
  // com ela setada, commit, pacote e push seguem pedindo ou negando.
  ['git commit -m x', 'commit-sem-autorizacao', { PHATI_GATE_WORKTREE: '0' }],
  ['sudo apt install foo', 'pacote-novo', { PHATI_GATE_WORKTREE: '0' }],
  ['git push --force origin dev', 'push-force', { PHATI_GATE_WORKTREE: '0' }],

  // --- Achados da revisão de 2026-11-27: o analisador compartilhado entende o shell ---
  // Achado 18: espaço escapado em -c e em -C fazia o commit escapar da pergunta (medido antes da correção).
  ['git -c user.name=A\\ B commit -m x', 'commit-sem-autorizacao'],
  ['git -C ../phati\\ specs push --force origin feat/x', 'push-force'],
  // Achados 4, 5, 6, 11 e 12: palavras de controle, sudo, env, redirecionamento e dash.
  ['if git commit -m x; then :; fi', 'commit-sem-autorizacao'],
  ['sudo -n git commit -m x', 'commit-sem-autorizacao'],
  ['env -i git commit -m x', 'commit-sem-autorizacao'],
  ['> log git commit -m x', 'commit-sem-autorizacao'],
  ['2>&1 git commit -m x', 'commit-sem-autorizacao'],
  ['dash -c "git commit -m x"', 'commit-sem-autorizacao'],
  ['(git commit -m x)', 'commit-sem-autorizacao'],
  // Achado 9: ")" entre aspas dentro de $( ) não fecha a substituição.
  ['echo $(echo ")"; git commit -m x)', 'commit-sem-autorizacao'],
  // Achado 19: corpo de heredoc não é comando (o push --force do corpo não pode virar a regra).
  ["git commit -F - <<'FIM'\ngit push --force origin dev\nFIM", 'commit-sem-autorizacao'],
  ["bash <<'FIM'\ngit commit -m x\nFIM", 'commit-sem-autorizacao'],
  ["cat <<'FIM'\ngit push --force origin dev\nFIM", null],
  // Não relaxar: echo/rg com texto não citado continuam perguntando, como no HEAD (medido).
  ['echo git commit -m x', 'commit-sem-autorizacao'],
  ['rg git commit docs', 'commit-sem-autorizacao'],
];

let ok = 0;
const falhas = [];

for (const [cmd, esperado, ambiente] of CASOS) {
  let obtido = null;
  try {
    const r = rodar(cmd, ambiente);
    obtido = r ? r.permissionDecisionReason.match(/\[autorizacao-gate\/([^\]]+)\]/)?.[1] : null;
  } catch (e) {
    falhas.push(`ERRO  ${cmd} -> ${e.message}`);
    continue;
  }
  if (obtido === esperado) {
    ok += 1;
  } else {
    falhas.push(`FALHA ${cmd}\n        esperado: ${esperado ?? '(passar)'}\n        obtido:   ${obtido ?? '(passou)'}`);
  }
}

// Qual DECISAO cada regra emite. Os casos acima verificam so QUAL regra casou,
// e foi por isso que o bug de 2026-09-10 passou: as 8 regras emitiam `deny`,
// inclusive as 5 que o AGENTS.md classifica como `ask`, e a suite ficou 48/48
// enquanto commitar era impossivel por este harness mesmo com autorizacao dada.
// Casar a regra certa nao prova nada se a decisao estiver errada.
const DECISOES = [
  ['sudo shutdown -h now', 'deny'],
  ['git commit --' + 'amend', 'deny'],
  ['git push --' + 'force origin dev', 'deny'],
  // Sessão principal: commit e comentário de PR viram deny com pedido de aprovação
  // (aprovacao-clique.js). Sem clique gravado, barrado; o `ask` fica só no executor (bloco abaixo).
  ['git commit -m x', 'deny'],
  ['rtk git commit -F m.txt', 'deny'],
  // Sem CLAUDECODE, sem marca de executor nem de adaptador: ainda é sessão principal (falha fechada, deny).
  ['git commit -m x', 'deny', { CLAUDECODE: '' }],
  // Push de branch de trabalho não pede clique (o commit autorizado cobre o push).
  ['git push origin feat/x', null],
  ['rtk git push -u origin feat/x', null],
  ['git -C /x push origin feat/a', null],
  ['gh pr comment 1 --body oi', 'deny'],
  ['rtk gh pr comment 1 --body oi', 'deny'],
  ['sudo apt install foo', 'ask'],
  // Executor e adaptador: o mesmo comando segue em `ask` (o adaptador nega sem PHATI_APROVADOS).
  ['git commit -m x', 'ask', { PHATI_EXECUTOR_ATIVO: '1' }],
  ['gh pr comment 1 --body oi', 'ask', { PHATI_EXECUTOR_ATIVO: '1' }],
  ['git push origin feat/x', null, { PHATI_EXECUTOR_ADAPTADOR: '1' }],
  ['gh pr merge 78', 'ask', { PHATI_EXECUTOR_ADAPTADOR: '1' }],
  // Push proibido segue negado.
  ['git push origin main', 'deny'],
  ['rtk git push -u origin dev', 'deny'],
  ['git push --delete origin feat/x', 'deny'],
  ['git push origin +feat/x', 'deny'],
  ['git push origin HEAD:main', 'deny'],
  ['git push --all origin', 'deny'],
  ['git push --branches', 'deny'],
  ['git push --mirror origin', 'deny'],
  ['git push --force-with-lease origin feat/x', 'deny'],
  ['git merge origin/dev', 'deny'],
  ['rtk gh pr merge 78', 'deny'],
  ['gh -R o/r pr merge 78', 'deny'],
  ['gh --repo o/r pr merge 78', 'deny'],
  ['gh pr -R o/r merge 78', 'deny'],
  ['origin pr merge 78', 'deny'],
  // Negativos de deny: desligar a VM e reescrever historico seguem negados por este hook.
  ['ssh maruko sudo poweroff', 'deny'],
  ['systemctl reboot', 'deny'],
  ['git push -f origin feat/x', 'deny'],
  // Regras removidas em 2026-11-22 (worktree e escrita na VM): passam sem decisao.
  ['git work' + 'tree add ../x', null],
  ['ssh maruko docker restart app', null],
];

// Config: o que o hook nao cobre (merge nao tem regra aqui) vem do `permissions` de
// .claude/settings.json. Checagem de presenca na lista, nao simulacao do casamento de
// wildcard do Claude Code: prova que a entrada existe, nao que casa o comando.
const PERMISSOES = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'settings.json'), 'utf8')).permissions;
// Deploy dev (decisão do mantenedor, 2026-12-25): promoção e implantação pedem autorização nominal por ask,
// com e sem `rtk`; o POST de pending_deployments (aprovação do Environment) também. Sem o ask, o auto mode
// classifica e nega mesmo com a autorização dada no chat.
const DEVE_PERGUNTAR = [
  'Bash(git commit:*)',
  'Bash(git merge:*)',
  'Bash(gh pr merge:*)',
  'Bash(gh workflow run promover-dev-para-main.yml:*)',
  'Bash(rtk gh workflow run promover-dev-para-main.yml:*)',
  'Bash(gh workflow run implantar-rust.yml:*)',
  'Bash(rtk gh workflow run implantar-rust.yml:*)',
  'Bash(gh api -X POST *pending_deployments*)',
  'Bash(rtk gh api -X POST *pending_deployments*)',
];
// Deploy não pode estar no allow: allow sem prompt contorna a autorização nominal.
const NAO_LIBERAR = DEVE_PERGUNTAR.slice(3);
// push saiu do ask (decisão do mantenedor, 2026-12-05): o `allow` de `git *` o libera; o hook segue negando o proibido.
const NAO_PERGUNTAR = ['Bash(git push:*)'];
const DEVE_NEGAR = ['Bash(*commit --amend*)', 'Bash(*push --force*)', 'Bash(*ssh maruko*shutdown*)', 'Bash(*poweroff*)', 'Bash(*reboot*)'];
const total = CASOS.length + DECISOES.length + DEVE_PERGUNTAR.length + NAO_PERGUNTAR.length + DEVE_NEGAR.length + NAO_LIBERAR.length;

for (const [cmd, esperada, ambiente] of DECISOES) {
  let obtida = null;
  try {
    const r = rodar(cmd, ambiente);
    obtida = r ? r.permissionDecision : null;
  } catch (e) {
    falhas.push(`ERRO  decisao ${cmd} -> ${e.message}`);
    continue;
  }
  if (obtida === esperada) {
    ok += 1;
  } else {
    falhas.push(`FALHA decisao ${cmd}\n        esperada: ${esperada}\n        obtida:   ${obtida ?? '(passou sem decisao)'}`);
  }
}

for (const p of DEVE_PERGUNTAR) {
  if (PERMISSOES.ask.includes(p)) ok += 1;
  else falhas.push(`FALHA config: ask ausente  ${p}`);
}
for (const p of NAO_PERGUNTAR) {
  if (!PERMISSOES.ask.includes(p)) ok += 1;
  else falhas.push(`FALHA config: ask indevido ${p}`);
}
for (const p of NAO_LIBERAR) {
  if (!PERMISSOES.allow.includes(p)) ok += 1;
  else falhas.push(`FALHA config: allow libera sem prompt ${p}`);
}
for (const p of DEVE_NEGAR) {
  if (PERMISSOES.deny.includes(p)) ok += 1;
  else falhas.push(`FALHA config: deny ausente ${p}`);
}

console.log(`autorizacao-gate: ${ok}/${total} casos`);
if (falhas.length) {
  console.log(falhas.join('\n'));
  process.exit(1);
}

// --- Contexto do prompt de commit: branch atual e último commit ---
// Repositórios git temporários de verdade, como no branch-gate.test.js: mock reproduziria a leitura testada.
const TMP = [];

after(() => {
  for (const d of TMP) fs.rmSync(d, { recursive: true, force: true });
  if (SPECS_CRIADO_AQUI) fs.rmSync(SPECS, { recursive: true, force: true });
  fs.rmSync(HOME_VAZIA, { recursive: true, force: true });
});

const ENV_GIT = {
  ...process.env,
  GIT_AUTHOR_NAME: 'teste',
  GIT_AUTHOR_EMAIL: 'teste@exemplo.invalid',
  GIT_COMMITTER_NAME: 'teste',
  GIT_COMMITTER_EMAIL: 'teste@exemplo.invalid',
};

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], {
    cwd,
    env: ENV_GIT,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  }).trim();
}

// Repositório com um commit de assunto conhecido, já na branch pedida.
function repoComCommit(branch) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autorizacao-gate-'));
  TMP.push(dir);
  git(dir, 'init', '-q');
  git(dir, 'symbolic-ref', 'HEAD', `refs/heads/${branch}`);
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'assunto de teste');
  return dir;
}

const FRASE_CONFERENCIA = 'Confira se esta é a branch certa para este assunto antes de aprovar.';

test('commit em feat/x: ask mostra a branch, o último commit e a frase de conferência', () => {
  const dir = repoComCommit('feat/x');
  const hash = git(dir, 'log', '-1', '--format=%h');
  const r = rodar('git commit -m x', {}, dir);
  assert.equal(r.permissionDecision, 'deny');
  assert.match(r.permissionDecisionReason, /Branch atual: feat\/x\./);
  assert.ok(r.permissionDecisionReason.includes(`Último commit: ${hash} assunto de teste.`), r.permissionDecisionReason);
  assert.ok(r.permissionDecisionReason.includes(FRASE_CONFERENCIA), r.permissionDecisionReason);
});

test('HEAD destacado: ask continua com o aviso "branch não identificada"', () => {
  const dir = repoComCommit('dev');
  git(dir, 'checkout', '-q', '--detach');
  const r = rodar('git commit -m x', {}, dir);
  assert.equal(r.permissionDecision, 'deny');
  assert.ok(r.permissionDecisionReason.includes('branch não identificada'), r.permissionDecisionReason);
  assert.ok(r.permissionDecisionReason.includes(FRASE_CONFERENCIA));
});

test('cwd fora de repositório: ask sem exceção, com "branch não identificada"', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autorizacao-gate-semrepo-'));
  TMP.push(dir);
  const r = rodar('git commit -m x', {}, dir);
  assert.equal(r.permissionDecision, 'deny');
  assert.ok(r.permissionDecisionReason.includes('branch não identificada'), r.permissionDecisionReason);
});

test('cwd inexistente: ask sem exceção (leitura de branch falha aberta)', () => {
  const inexistente = path.join(os.tmpdir(), 'autorizacao-gate-nao-existe-' + process.pid);
  const r = rodar('git commit -m x', {}, inexistente);
  assert.equal(r.permissionDecision, 'deny');
  assert.ok(r.permissionDecisionReason.includes('branch não identificada'), r.permissionDecisionReason);
});

test('comando que não é commit não recebe o aviso de branch', () => {
  const dir = repoComCommit('feat/x');
  assert.equal(rodar('rtk git status', {}, dir), null);
  const merge = rodar('git merge origin/dev', {}, dir);
  assert.equal(merge.permissionDecision, 'deny');
  assert.ok(!merge.permissionDecisionReason.includes(FRASE_CONFERENCIA), merge.permissionDecisionReason);
});

test('commit --amend continua deny, sem o aviso de branch', () => {
  const dir = repoComCommit('feat/x');
  const r = rodar('git commit --amend', {}, dir);
  assert.equal(r.permissionDecision, 'deny');
  assert.match(r.permissionDecisionReason, /\[autorizacao-gate\/amend-proibido\]/);
  assert.ok(!r.permissionDecisionReason.includes(FRASE_CONFERENCIA));
});

// --- push sem destino explícito: o destino é a branch atual, então dev/main nega ---
// Mesmo padrão dos testes de contexto acima: repositório temporário com a branch pedida.
test('push sem destino em dev ou main: deny push-proibido, com git push, remoto só e HEAD', () => {
  for (const branch of ['dev', 'main']) {
    const dir = repoComCommit(branch);
    for (const cmd of ['git push', 'git push origin', 'git push origin HEAD', 'git push -u origin', 'rtk git push']) {
      const r = rodar(cmd, {}, dir);
      assert.equal(r?.permissionDecision, 'deny', `${branch}: ${cmd}`);
      assert.match(r.permissionDecisionReason, /\[autorizacao-gate\/push-proibido\]/, `${branch}: ${cmd}`);
    }
  }
});

// Push de branch de trabalho, sem destino ou com destino de trabalho, passa sem clique (cartão, 2027-01-01).
test('push sem destino em feat/x passa (sem clique); destino de trabalho em dev também passa', () => {
  const feat = repoComCommit('feat/x');
  for (const cmd of ['git push', 'git push origin', 'git push origin HEAD', 'git push -u origin']) {
    assert.equal(rodar(cmd, {}, feat), null, `feat/x: ${cmd}`);
  }
  const dev = repoComCommit('dev');
  assert.equal(rodar('git push origin feat/x', {}, dev), null);
});

test('git -C aponta o alvo: push sem destino no repositório de dev nega, mesmo com cwd em feat/x', () => {
  const feat = repoComCommit('feat/x');
  const dev = repoComCommit('dev');
  const r = rodar(`git -C ${dev} push`, {}, feat);
  assert.equal(r?.permissionDecision, 'deny');
  assert.match(r.permissionDecisionReason, /\[autorizacao-gate\/push-proibido\]/);
  // Alvo feat/x visto a partir do dev: push de trabalho sem destino passa.
  assert.equal(rodar(`git -C ${feat} push`, {}, dev), null);
});

test('cd no comando muda o alvo: push sem destino depois de cd para repositório de dev nega', () => {
  const feat = repoComCommit('feat/x');
  const dev = repoComCommit('dev');
  const r = rodar(`cd ${dev} && git push`, {}, feat);
  assert.equal(r?.permissionDecision, 'deny');
});

// Push sem destino cujo alvo não se determina pode cair em dev ou main: nega (fail-closed, como o branch-gate).
test('push sem destino com alvo indeterminado (variável) nega: não se sabe o repositório de destino', () => {
  const feat = repoComCommit('feat/x');
  const r = rodar('git -C "$DIR" push', {}, feat);
  assert.equal(r?.permissionDecision, 'deny');
  assert.match(r.permissionDecisionReason, /\[autorizacao-gate\/push-proibido\]/);
});

// Destino efetivo do push sem destino: refspec configurado (remote.<r>.push), push.default=matching e
// upstream apontando para dev/main. O nome da branch local não basta para decidir.
test('push sem destino com destino configurado para dev ou main nega, mesmo a partir de feat/x', () => {
  const casos = [
    ['remote.origin.push', 'refs/heads/feat/x:refs/heads/main'],
    ['push.default', 'matching'],
  ];
  for (const [chave, valor] of casos) {
    const dir = repoComCommit('feat/x');
    git(dir, 'config', chave, valor);
    const r = rodar('git push', {}, dir);
    assert.equal(r?.permissionDecision, 'deny', `${chave}=${valor}`);
    assert.match(r.permissionDecisionReason, /\[autorizacao-gate\/push-proibido\]/, `${chave}=${valor}`);
  }
  const upstream = repoComCommit('feat/x');
  git(upstream, 'remote', 'add', 'origin', '/nao-existe-remoto');
  git(upstream, 'config', 'push.default', 'upstream');
  git(upstream, 'config', 'branch.feat/x.remote', 'origin');
  git(upstream, 'config', 'branch.feat/x.merge', 'refs/heads/dev');
  const r = rodar('git push', {}, upstream);
  assert.equal(r?.permissionDecision, 'deny', 'upstream=dev');
  assert.match(r.permissionDecisionReason, /\[autorizacao-gate\/push-proibido\]/, 'upstream=dev');
  // Sem nada configurado, o push de feat/x segue passando (a regra não nega trabalho comum).
  assert.equal(rodar('git push', {}, repoComCommit('feat/x')), null);
});

// PHATI_SEM_CARTAO=1 vai só no ambiente do processo do hook (o adaptador o põe). Sem ele, a sessão principal segue com o cartão.
test('PHATI_SEM_CARTAO=1 no ambiente do hook tira o cartão (ask); sem ele, ou no texto do comando, a sessão principal pede pelo cartão (deny)', () => {
  const feliz = rodar('git commit -m x', { PHATI_SEM_CARTAO: '1' }, PHATI_DEV);
  assert.equal(feliz?.permissionDecision, 'ask');
  assert.doesNotMatch(feliz.permissionDecisionReason, /\[aprovacao-clique\]/);
  const infeliz = rodar('git commit -m x', { PHATI_SEM_CARTAO: '' }, PHATI_DEV);
  assert.equal(infeliz?.permissionDecision, 'deny');
  assert.match(infeliz.permissionDecisionReason, /\[aprovacao-clique\]/);
  // Forja: a marca escrita no comando não chega ao ambiente do processo do hook.
  const forjado = rodar('PHATI_SEM_CARTAO=1 git commit -m x', { PHATI_SEM_CARTAO: '' }, PHATI_DEV);
  assert.equal(forjado?.permissionDecision, 'deny');
  assert.match(forjado.permissionDecisionReason, /\[aprovacao-clique\]/);
});

// phati-specs: o hook resolve ../phati-specs a partir da raiz do repo, por realpath. O teste exige a pasta: sem ela
// o caso feliz não roda, e isso é falha, não pulo.
test('phati-specs: caminho relativo a partir do phati-dev isenta o main; alvo que não é o phati-specs nega', () => {
  assert.ok(fs.existsSync(SPECS), `phati-specs ausente em ${SPECS}: o caso feliz não roda`);
  assert.equal(rodar('git -C ../phati-specs push origin main', {}, PHATI_DEV), null, 'feliz: main do phati-specs passa, sem clique');
  const r = rodar('git -C ../phati-dev push origin main', {}, SPECS);
  assert.equal(r?.permissionDecision, 'deny', 'phati-dev visto a partir do phati-specs continua negado');
  assert.match(r.permissionDecisionReason, /\[autorizacao-gate\/push-proibido\]/);
});

test('phati-specs: repositório temporário com main não é isento (só o realpath do phati-specs isenta)', () => {
  const dir = repoComCommit('main');
  const r = rodar('git push origin main', {}, dir);
  assert.equal(r?.permissionDecision, 'deny');
  assert.match(r.permissionDecisionReason, /\[autorizacao-gate\/push-proibido\]/);
});
