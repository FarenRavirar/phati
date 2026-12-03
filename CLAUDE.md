# CLAUDE.md — phati (Claude Code)

@AGENTS.md

O `AGENTS.md` é a fonte canônica de governança e vale integralmente aqui. Este arquivo só
acrescenta o que é específico do Claude Code; nada do `AGENTS.md` se repete aqui.

## Regra pétrea de comunicação com o mantenedor (mandatória, vale acima de tudo abaixo)

O mantenedor trabalha longe do computador e não vê texto parado no terminal. Por isso, **todo
aviso, pendência, decisão ou parada que dependa dele vai em `AskUserQuestion`**, nunca só em
texto de resposta. Sem exceção:

1. **Parou esperando o mantenedor** (aprovação nominal, decisão de produto, autorização,
   "terminei, e agora?", fase fechada, bloqueio): chamar `AskUserQuestion` com 2 a 4 opções,
   a recomendada primeiro, e chamar `PushNotification` (`status: "proactive"`) na mesma vez,
   para o aviso chegar ao celular. A pergunta diz o que está parado e por quê.
2. **Nunca terminar o turno com texto do tipo "aguardo", "fico parado" ou "me chame"** sem a
   pergunta correspondente. Texto assim faz o mantenedor achar que o agente trabalha, quando
   está parado (ocorreu na spec 009).
3. **Trabalho em andamento não vira pergunta**: enquanto há agente ou comando rodando, o
   agente diz isso em uma linha, sem fingir que está bloqueado. Ao terminar o que rodava, se
   restar algo que dependa do mantenedor, aplica a regra 1.
4. **Cada aviso é uma pergunta nova e completa** (autossuficiente: o mantenedor pode ver só o
   diálogo da pergunta). Não reaproveitar aprovação anterior (`AGENTS.md` §Decisão, pausa e
   dúvida).
5. Estado "parado, nada pendente" também é avisado por `AskUserQuestion` (opção "Parar, você
   me chama" incluída), nunca só em texto.

## Específico do Claude Code

- **Skills:** `.agents/skills/` é a pasta única. Não criar skill em `.claude/skills/`.
- **Hooks ativos** (`.claude/hooks/`): `rtk-enforce` reescreve/bloqueia comando cru;
  `delegar-executor-gate` (`PreToolUse` Bash|Edit|Write|NotebookEdit) barra a sessão principal:
  escrita em qualquer arquivo do repositório (só o scratchpad `/tmp/claude-*` passa) e Bash fora
  do wrapper do executor ou da leitura estrita (`ls`, `cat`, `head`, `tail`, `wc`, `rg`, `grep`,
  `date`, `git status|diff|log`, `docker ps`, com `rtk`/`cd`, sem redirecionamento, substituição
  de comando nem encadeamento fora da lista), mandando o trabalho ao executor; `git commit` e
  `git push` também vão ao executor (decisão do mantenedor em 2026-12-03);
  `rtk-read-gate` bloqueia leitura integral de arquivo grande; `git-commit-msg-gate`
  bloqueia `-m @'` e `--amend`; `branch-gate` nega `git commit` em `dev`/`main`, em branch fora do molde `<tipo>/<escopo>` e em branch já mergeada em `origin/dev`, seguindo o repositório-alvo de `cd`/`git -C` do próprio comando; o `phati-specs` (symlink `specs`) só commita em `main`, com o prefixo inline `PHATI_GATE_BRANCH=0` e identidade git, e sem o prefixo nega mostrando o comando pronto (`PHATI_GATE_BRANCH=0` no ambiente do processo desliga só essa regra); `autorizacao-gate` pergunta antes de `commit`, de `push` e de `merge` (`git merge`, `gh pr merge`), mesmo com prefixo `rtk` ou dentro de `bash -lc`/`sh -c`, e nega `--amend`, `push --force` e desligar a VM; no executor, só o comando exato de `--aprovado` libera (o adaptador marca o processo e o `delegar-executor-gate` não se aplica a ele); `caveman-resposta-final` cobra resposta em `ultra`; `recursos-locais-gate` (`Stop`) bloqueia o fim do turno com contêiner Docker ou `vmmemWSL` de pé; já registrado em `hooks.Stop` de `.claude/settings.json` (a edição desse arquivo vai ao executor pelo `delegar-executor-gate`). `executor-padrao-gate` (`UserPromptSubmit`, `PreToolUse` Agent|Bash|AskUserQuestion e `PostToolUse` AskUserQuestion) grava o executor padrão do chat dito pelo mantenedor e nega executor diferente, wrapper com timeout numérico e pedido de autorização para o DeepSeek; no pico DeepSeek (seg–sex 01–04h e 06–10h UTC) exige uma aprovação por janela via `--pico-aprovado`, libera a pergunta de pico por `AskUserQuestion` e, com resposta negativa do mantenedor (gravada no `PostToolUse`), recusa a janela: nega o DeepSeek e libera o Agent `executor`/`ajudante-haiku` até ela fechar. `lembrete-suite-teste` (`PreToolUse` Bash) nunca nega: suíte claramente completa vira `ask` com a regra e a pergunta se é o fim total do trabalho, forma duvidosa (pasta, glob parcial, filtro por pacote) injeta `additionalContext`; cobre `rtk`, `rtk bypass`, `bash -c`/`sh -c` e `cd` encadeado. `lembrete-suite-sessao` (`UserPromptSubmit`) injeta a mesma regra uma vez por chat. `wsl --shutdown` o agente roda ao terminar (`allow` em `.claude/settings.local.json`).
- **Migração aditiva** (spec 009 R4 e R5): `lembrete-migracao` (`PostToolUse` Edit|Write|Bash) roda o verificador `servidor/comum/compat_migracao.py` na migração editada, lembra a regra em spec que cita esquema e no `makemigrations`; em migração nova cujo anterior não está no SHA do último deploy com sucesso (`gh run list --workflow implantar`, `git cat-file -e`), bloqueia mandando apagar a nova e editar a anterior, enquanto editar a última não deployada segue livre, editar a já deployada avisa para criar nova e, sem gh/rede/SHA no clone, não bloqueia (falha aberta); o pré-commit `.githooks/verificar-migracao.js` bloqueia commit com migração de rc 1 ou 2 pelo conteúdo do índice; `aprendizado-vira-barreira` (`PostToolUse` Edit|Write) cobra a linha `Barreira:` em entrada nova ou alterada de `errors.md` (`decision: block` com o motivo).
- **Hook `implantacao-gate`** (`PreToolUse` Bash, `.claude/hooks/`): nega a execução direta de `implantar.sh` (com `reverter`/`trocar`), `restaurar.sh` e `backup.sh` na VM, mesmo com `rtk`, `sudo`, `bash -c` ou `ssh`, e manda `gh workflow run implantar --ref main -f sha=<SHA>`; reconhece as tarefas de teste do Turborepo (`turbo run testes:*`/`tipos` e `npm run testes`) como leitura, sem liberar tarefa fora dessa lista; pergunta antes de `trocar-banco.sh`, que não tem workflow; pergunta antes de instalar script protegido em `/opt/phati/bin/` só na forma exata `install -o root -g root -m 755 <origem...> /opt/phati/bin/` (opcional `rtk`/`bypass` e `sudo -n`), e nega qualquer outra forma (opção extra, destino ou modo diferente, glob) e, se outro segmento nega, o resultado é deny.
- **Permissões** (`.claude/settings.json`): `deny` no que não tem exceção (desligar
  máquina, `--amend`, `push --force`); `ask` no que exige autorização por ação
  (commit, merge, `gh pr merge`).
- **Navegação:** LSP antes de busca textual (`AGENTS.md` §Ferramentas).
