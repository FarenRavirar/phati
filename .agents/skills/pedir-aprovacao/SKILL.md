---
name: pedir-aprovacao
description: Procedimento para pedir aprovação ao mantenedor do phati — o formato do bloco "APROVAÇÃO NECESSÁRIA" e o que cada campo precisa conter. Use quando for pedir autorização para commit, merge, deploy ou quando um gate bloquear uma ação e mandar pedir aprovação. A LISTA do que exige aprovação (Pausa 1 e Pausa 2) fica no `AGENTS.md` §Decisão, pausa e dúvida; instalação de lib/pacote segue §Segurança com IA, prática 6, sem pergunta própria. Aqui está só o como pedir.
---

# Pedir aprovação — procedimento

O `AGENTS.md` §Decisão, pausa e dúvida guarda **o que** exige aprovação e a regra de que ela
vale por ação (nunca por sessão nem por PR); a autorização do commit cobre o que decorre dele
(push da branch de trabalho, abertura e atualização da PR, escrita na VM, worktree, instalação
de lib/pacote/imagem/plugin/skill/MCP), sem pergunta própria. A Pausa 2 é decisão de produto,
por `AskUserQuestion`. Este documento guarda **como pedir** a Pausa 1.

Duas camadas mecânicas já cobram isso sem depender de memória: as regras
declarativas de cada harness (`permissions.ask`/`deny` no Claude Code,
`permission.bash` no OpenCode) e o
hook `autorizacao-gate.js`, que alcança as formas que elas não alcançam
(caminho absoluto, `git -C`, comando aninhado em `bash -lc`). Quando um deles
bloquear, o motivo do deny já diz qual regra é — e é aqui que está o formato da
resposta.

## O formato

```text
## APROVAÇÃO NECESSÁRIA

Ação: [o que será feito]
Motivo: [por que]
Risco: [o que pode dar errado]
Rollback: [como desfazer]
Escopo: [qual app/projeto/pacote/gate]

Comandos:
1. ...

Posso prosseguir?
```

O que cada campo precisa carregar para o pedido ser respondível:

- **Ação** — o comando exato, não a intenção. "Commitar as 3 correções de review
  na branch `chore/101`" é ação; "finalizar a fase" não é.
- **Motivo** — por que agora, e o que trava se não for feito.
- **Risco** — o que quebra se der errado, em consequência observável (produção
  fora do ar, dado perdido, PR ilegível), não em termo técnico solto.
- **Rollback** — o comando que desfaz. Se não houver, dizer que não há: é
  exatamente a informação que decide o "sim" ou "não".
- **Escopo** — qual app, pacote ou gate. Delimita o que a aprovação cobre; ela
  não se estende ao que ficou de fora.
- **Comandos** — numerados, na ordem, um por linha.

**Worktree e instalação de lib/pacote/imagem/plugin/skill/MCP não têm pedido próprio:** a autorização nominal do commit cobre esses itens (`AGENTS.md` §Decisão, pausa e dúvida). Instalação segue §Segurança com IA, prática 6: existência e origem conferidas na fonte oficial, versão fixa e lockfile, com revisão do diff, sem pergunta própria. O que exige aprovação própria é só a lista fechada do `AGENTS.md` (commit, merge, deploy dev, e o que estiver expressamente fora da autorização do commit).

## Fase de spec fechada

Antes de pedir aprovação que diga que uma fase de spec está fechada (commit, PR ou merge da fase), rodar `node scripts/fase-sem-pendencia.js --spec NNN` e citar o rc no bloco. rc 1 não fecha a fase: a pendência vai no pedido como decisão, nunca como "fechada". O hook `fase-sem-pendencia-gate` nega o commit, a PR e o merge com rc 1 de qualquer forma.

## O erro que este procedimento existe para evitar

Aprovação pedida sobre opção **não medida**. O `AGENTS.md` §Evidência item 3 é
explícito: opção oferecida ao mantenedor é opção verificada. O incidente que
originou a regra (2026-08-08, em spec histórica anterior à 001) foi um pedido para "apagar os três
comentários e refazer o smoke" com custo inventado — dois triggers recusavam o
`DELETE`, e a opção nunca existiu. Antes de listar alternativas no bloco, medir
cada uma; a que não foi medida sai da lista, ou vai marcada "não medi o
custo/viabilidade".

Vale também para o próprio erro do agente: quando a limpeza exige ação de
aprovação (escrita em produção, por exemplo), o agente chega com a correção
**medida e pronta** e pede a aprovação da escrita — não apresenta o próprio erro
como bifurcação para o mantenedor decidir.
