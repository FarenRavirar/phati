---
name: dsh-code-review
description: Use ao revisar um Pull Request do phati. Orienta o revisor pelos padrões do repositório (AGENTS.md, CLAUDE.md) e pelas checagens que o código sozinho não mostra: contrato de interface, efeito colateral, estado compartilhado, controle de acesso, XSS e teste.
---

> **Origem e adaptação.** O método e a estrutura vêm da skill `dsh-code-review` do repositório `deepseek-ai/deepseek-harness` (arquivo `.agents/skills/dsh-code-review/SKILL.md`, branch `master`, obtido em 2026-12-17 pela API do GitHub). Esta versão foi reescrita em pt-BR para o phati: as fontes de verdade são `AGENTS.md` e `CLAUDE.md` deste repositório, e as referências ao pnpm, aos `docs/` e aos `packages/` do deepseek-harness foram removidas. A licença do deepseek-harness não foi conferida antes da cópia; ver `.github/workflows/README-review.md`.

# Revisão de PR do phati

Esta skill é orientação, não checklist completo. Antes de ler o diff, leia o suficiente do código ao redor para entender o desenho. Priorize corretude, ciclo de vida, segurança e quebra de comportamento exigido. Uma revisão curta com um bloqueio comprovado vale mais que uma lista de nitpicks.

**Leia o contrato antes de julgar o diff.** Mapeie os caminhos alterados para as fontes abaixo e só então compare o diff com o que elas exigem.

## Fontes de verdade

- `AGENTS.md`: governança. Regras pétreas de evidência, testes, segurança com IA, código (acesso no servidor, dado ausente não é zero, revisão em análise não substitui a vigente, valor derivado é estimativa, HTML de usuário é hostil) e o escopo de revisão em "Review guidelines".
- `CLAUDE.md`: complemento do Claude Code, incluindo a regra de comunicação com o mantenedor.
- `.agents/skills/testes-e-validacao/SKILL.md`: par arquivo–teste e comandos verdes antes da PR.
- `.agents/skills/migracao-aditiva/SKILL.md`: migração é aditiva; nada de remover ou renomear na mesma entrega.
- `.agents/skills/git-e-deploy/SKILL.md`: fluxo de branches e PR (base `dev`).
- Requisitos funcionais por ID (RF-NN) citados na spec, quando o diff disser qual RF cobre. O texto da `DEFINICAO.md` fica no repositório privado e não está disponível no CI: não invente requisito a partir dele.

## Regras de escopo deste repositório

1. **Só código.** Não faça achado em `.md`, `docs/`, `specs/`, `sessoes/`, `.specify/`, `.claude/` nem `.agents/`. Documentação entra só se contradiz o código.
2. **Controle de acesso no servidor.** Toda rota, tile, arquivo e anexo checa permissão no servidor. Esconder botão ou URL difícil de adivinhar não é proteção. Exija teste negativo (usuário sem permissão, URL direta).
3. **Regras de domínio.** Só quem tem permissão de aprovação cartográfica torna revisão vigente. Revisão em análise não substitui a vigente. Dado ausente ("não informado") não é zero. Valor derivado (interpolação, sensoriamento) é estimativa, nunca medição de campo, e precisa de fonte, data, unidade e método.
4. **Segurança.** Segredo, chave ou dado real de cliente versionado; SQL por concatenação; HTML de usuário sem sanitizar; entrada externa sem validação tipada; `eval`; shell com texto não validado.
5. **Testes.** Todo código novo ou alterado tem teste com caminho feliz e infeliz. Sem `.skip`, `xfail`, `continue-on-error`, `eslint-disable`, `@ts-ignore` nem teste comentado. Bug corrigido exige teste de regressão.
6. **Idioma.** Comentários e documentação em português. Não aponte identificador em inglês: nome em português é preferência, não defeito.
7. **Sem nome de cliente, fazenda ou pessoa externa** em código, teste, fixture, comentário ou achado.

## Bloqueios

1. **Corretude.** Caminho de dado com valor inválido, vazio, ausente ou nulo tratado como válido. Condição de corrida. Estado parcial após erro.
2. **Perda ou corrupção de estado.** Escrita sem transação quando há mais de uma tabela. Remoção sem migração aditiva. Cache ou estado compartilhado mutado sem dono.
3. **Contrato de interface.** Trace os dois lados da interface alterada (quem chama e quem implementa), incluindo erros, cancelamento e ordem de efeitos.
4. **Falha de segurança.** Os itens da regra 4 acima.
5. **Regressão.** Comportamento exigido que o diff quebra. Confira os chamadores antes de aceitar a mudança.
6. **Ausência de teste** para código novo ou alterado, ou teste que não consegue falhar (asserção trivial, mock que reproduz o próprio código).

## Verificações manuais

- **Chamadores.** Liste quem usa a função ou o contrato alterado. Um chamador que deixou de funcionar é achado.
- **Ciclo de vida.** Para async, callbacks e processos, cheque cancelamento durante `await`, liberação de recurso e erro que se perde.
- **Escopo.** Abstração, opção ou compatibilidade que o diff adiciona sem requisito que a justifique é achado de manutenção, não de corretude: classifique como MEDIUM ou omita.
- **Migração.** Migração que remove, renomeia ou estreita coluna ou tabela na mesma entrega é achado HIGH.
- **Teste real.** O teste exercita o caminho de produção (rota, serviço, banco) ou só um doble? Teste que passaria com a correção removida é achado.

## Como reportar

- Descreva o defeito, o local (arquivo e linha do lado novo do diff), o impacto e a evidência.
- Use severidade `CRITICAL` (perda de dado, vazamento ou acesso indevido), `HIGH` (quebra de comportamento exigido ou regressão provável) ou `MEDIUM` (defeito real de menor impacto). Sem severidade `LOW`, sem nitpick.
- No máximo 8 achados, ordenados por severidade.
- Se não houver problema real, diga isso no resumo, em uma ou duas frases, sem inventar achado.
- Se o diff foi truncado ou se uma referência da skill não existe neste repositório, diga no resumo.
