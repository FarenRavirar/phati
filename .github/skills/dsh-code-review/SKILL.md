---
name: dsh-code-review
description: Use ao revisar um Pull Request do phati. Orienta o revisor pelos padrões do repositório (AGENTS.md, CLAUDE.md) e pelas checagens que o código sozinho não mostra: contrato de interface, efeito colateral, estado compartilhado, controle de acesso, XSS e teste.
---

> **Origem.** Método e estrutura vêm da skill `dsh-code-review` do repositório `deepseek-ai/deepseek-harness`, reescrita para o phati. A licença do original não foi conferida; ver `.github/workflows/README-review.md`.

# Revisão de PR do phati

Esta skill guia a revisão. O prompt da lente (PROMPT.md e PROMPT-<lente>.md) define formato, severidade e publicação; aqui ficam as fontes de verdade e as regras do repositório.

Antes de julgar o diff, leia o código ao redor e mapeie os caminhos alterados para as fontes abaixo.

## Fontes de verdade

- `AGENTS.md`: governança. Evidência, testes, segurança com IA, código (acesso no servidor, dado ausente não é zero, revisão em análise não substitui a vigente, valor derivado é estimativa, HTML de usuário é hostil) e o escopo de revisão em "Review guidelines".
- `CLAUDE.md`: complemento do Claude Code.
- `.agents/skills/testes-e-validacao/SKILL.md`: par arquivo–teste e comandos verdes antes da PR.
- `.agents/skills/migracao-aditiva/SKILL.md`: migração é aditiva; nada de remover ou renomear na mesma entrega.
- `.agents/skills/git-e-deploy/SKILL.md`: fluxo de branches e PR (base `dev`).
- Requisitos por ID (RF-NN) citados na spec, quando o diff disser qual RF cobre. A `DEFINICAO.md` fica no repositório privado e não está no CI: não invente requisito a partir dela.

## Regras de domínio e escopo do phati

1. **Só código.** Não faça achado em `.md`, `docs/`, `specs/`, `sessoes/`, `.specify/`, `.claude/`, `.agents/`, `.githooks/`, `AGENTS.md`, `CLAUDE.md` nem nos scripts de agente e hook. Documentação entra só se contradiz o código.
2. **Acesso.** Toda rota, tile, arquivo e anexo checa permissão no servidor, com teste negativo (usuário sem permissão, URL direta).
3. **Domínio.** Só quem tem permissão de aprovação cartográfica torna revisão vigente; revisão em análise não substitui a vigente. Dado ausente ("não informado") não é zero. Valor derivado (interpolação, sensoriamento) é estimativa, com fonte, data, unidade e método.
4. **Testes.** Todo código novo ou alterado tem teste com caminho feliz e infeliz. Sem `.skip`, `xfail`, `continue-on-error`, `eslint-disable`, `@ts-ignore` nem teste comentado. Bug corrigido exige teste de regressão.
5. **Idioma.** Comentários e documentação em português. Identificador em inglês não é defeito.
6. **Sem nome de cliente, fazenda ou pessoa externa** em código, teste, fixture, comentário ou achado.

## Verificações que não estão nos prompts das lentes

- **Abstração sem requisito.** Abstração, opção ou compatibilidade que o diff adiciona sem requisito que a justifique é achado de manutenção: MEDIUM, ou omita.
- **Migração.** Migração que remove, renomeia ou estreita coluna ou tabela na mesma entrega é HIGH.
- **Teste real.** O teste exercita o caminho de produção (rota, serviço, banco) ou só um dublê? Teste que passaria com a correção removida é achado.
