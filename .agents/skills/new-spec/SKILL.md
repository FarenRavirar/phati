---
name: new-spec
description: Cria o esqueleto de uma spec SDD do phati em specs/NNN-modulo-slug/ com spec.md, plan.md e tasks.md a partir dos templates. Use ao iniciar qualquer trabalho SDD Completo (crates Rust, infra, migration, auth, importador, feature grande).
---

# Nova spec SDD

## Quando usar

Use em trabalho SDD Completo: `crates/` (Rust), `infra/rust/`, tunnel/DNS, autenticação, CI/CD, migração, banco, dados pessoais, importador, contrato público/API, feature grande, refator grande, auditoria ou revisão que possa gerar tasks, reviews ou débitos. Django/Python estão congelados até a matriz de jornadas fechar; spec nova não usa Django como padrão.

## Regras

* Spec antes de código.
* Não implemente nesta skill.
* Commit, push, merge, PR e deploy seguem `AGENTS.md` §Decisão, pausa e dúvida (Pausa 1: aprovação nominal por ação, via `AskUserQuestion`; a autorização do commit cobre push da branch de trabalho, abertura e atualização da PR, escrita na VM e instalação de lib/pacote).
* Agir por padrão. Só vão ao mantenedor a Pausa 1 (aprovação nominal) e a Pausa 2 (decisão de produto), por `AskUserQuestion`; dúvida técnica não vira pergunta (`AGENTS.md` §Decisão).
* Não chute. Registre evidência.
* Sem solução técnica no `spec.md`; isso é `plan.md`.
* Tasks pequenas, verificáveis e rastreáveis.
* **Toda fase termina com gate de cruzamento (obrigatório).** Ver §Gate de fase abaixo.
* **Requisito recebe ID (`R1`, `R2`…) e é citado nominalmente** pela task que o implementa e pelo gate que o valida. Requisito sem ID não é rastreável; task que não cita requisito nenhum é suspeita de estar fora do escopo aprovado.
* **Correção de review de bot é documentada em comentário NO PRÓPRIO CÓDIGO, referenciando a origem** — não em sessão, não em arquivo de review. Ver §Review de bot abaixo.
* Nunca responder, comentar, resolver thread ou reagir no PR (`AGENTS.md`: o agente não escreve na conversa do PR; isso é do mantenedor).
* **Levantar decisões de produto ANTES de escrever os três arquivos.** Só decisão de produto (o que o produto faz, o que o usuário vê, escopo, prioridade, custo) vai ao mantenedor, pesquisada e por `AskUserQuestion` (até 4 por chamada, opções medidas, recomendação marcada como inferência a confirmar). Decisão técnica (implementação, padrão, nome, ferramenta) é do agente, com registro do Portão em uma linha. Spec só está pronta quando zero decisão de produto ficou em aberto; achado técnico se resolve ou se pesquisa.
* **Migração é aditiva** (spec 009 R4): coluna nula ou com `db_default`; nada de remover, renomear ou estreitar na mesma entrega; a remoção física vai para entrega posterior, depois que nenhuma pilha usar. Na stack atual (Rust/sqlx), a migração mora em `crates/<crate>/migrations/*.sql`; antes de fechar a tarefa, o pré-commit `.githooks/verificar-migracao.js` (SQL aditivo) e o hook `lembrete-migracao` têm de passar, como descreve a skill `migracao-aditiva`; exceção só com o marcador `# bluegreen: incompativel-por-design` no cabeçalho e aprovação do mantenedor. Django/Python congelado: `python3 -m comum.compat_migracao` em `servidor/` só para histórico.
* Débito acionável que sair desta spec vai pra `specs/backlog.md`.
* **Débito ou achado que toca frontend/backend do escopo da spec é resolvido NA PRÓPRIA SPEC**, não empurrado pra backlog "pra depois". O agente não decide adiar; na dúvida, pergunta ao mantenedor (regra do mantenedor, 2026-07-25). Backlog é pra o que o mantenedor mandou sair, ou pro que é genuinamente de outra frente.
* Atualize sessão em `sessoes/`.
* Atualize `project-state.md` só se mudar estado operacional.

## Gate de fase (obrigatório em toda spec)

**Por que existe.** `tasks.md` é resumo. Quem implementa — em especial agente que entra frio numa fase, sem o contexto da investigação — tende a tratar a checklist como a verdade completa e perder o que só está escrito no `spec.md`/`plan.md`: requisito, decisão do mantenedor, armadilha já investigada, achado com arquivo:linha. O resultado é implementação que "fecha todas as tasks" e ainda assim não atende a spec. O gate fecha esse buraco.

**Regra.** Toda fase de `tasks.md` termina com **duas** tasks, nesta ordem:

1. 🔁 **GATE DE FASE** — penúltima task, antes do PR.
2. Verde local: `bash scripts/turbo/testes-afetados.sh` (testes dos arquivos alterados e dependentes, doctest, clippy e tipos; `cargo nextest run -p <crate>`, `cargo test --doc -p <crate>`, `cargo clippy --all-targets -- -D warnings`, `npm run tipos`), com rc 0 citado. A suíte completa e os navegadores rodam no CI da PR, em partes (decisão do mantenedor, 2026-12-09); o verde dos agregadores `testes`, `navegador` e `rust` é o que vale. + PR.

O gate **nomeia** o que reler — nunca "revisar a spec" genérico, que não é verificável:

```markdown
- [ ] TN.x — 🔁 **GATE DE FASE — cruzar com `spec.md` e `plan.md` antes de fechar.**
  Reler os requisitos **R3, R4 e R9** da `spec.md` e as seções §"<nome exato>" e
  §"<nome exato>" do `plan.md`, e confirmar item por item que a implementação bate.
  Verificar em especial: <2 a 5 pontos concretos e verificáveis desta fase —
  travas objetivas, decisões do mantenedor, armadilhas registradas na investigação>.
  Divergência achada aqui = corrigir antes do PR, ou perguntar ao mantenedor se a
  spec é que está errada — nunca seguir o `tasks.md` contra a `spec.md` calado.
```

**O que o gate exige, sem exceção:**

* Achou divergência → **corrigir antes do PR**. Se a dúvida for se a spec está errada, **perguntar ao mantenedor**.
* **Nunca** seguir o `tasks.md` contra `spec.md`/`plan.md` em silêncio.
* **Nunca** fechar fase com requisito não atendido, nem "atendido em parte" (`AGENTS.md` §Conclusão de Tarefas proíbe conclusão parcial).
* Preferir ponto **objetivamente verificável** a julgamento: `git diff` sem caminho proibido, `Cargo.toml` sem dependência proibida, ordem de rota no router, ausência de N+1 por contagem de chamadas, campo sem HTML. Ponto que só se checa "no olho" vira smoke visual explícito.
* **Cobertura funcional:** cada `RF-NN` citado no campo "Cobre RF-NN" foi atendido por requisito e task da spec, ou declarado expressamente fora de escopo com motivo. RF sem atendimento nem exclusão reprova o gate.

**Gate final da última fase** (validação/fechamento) é mais amplo: percorrer **todos** os requisitos e critérios de aceite um por um, mais os gaps do §Problema, e reconferir as travas objetivas — não assumir que os gates de fase já cobriram. Conferir também cada `RF-NN` citado em "Cobre RF-NN": atendido por requisito e task, ou declarado fora de escopo. Requisito não atendido = spec não está pronta, mesmo com todas as tasks marcadas.

**Cobertura de teste.** A última fase também audita, por tabela, que cada arquivo novo/alterado tem `.test` correspondente, separando **novos** de **estendidos** e nomeando o caminho de cada um. Arquivo tocado sem teste = task reaberta.

## Registro anti-compactação (obrigatório em toda fase)

**Por que existe.** Sessão longa é compactada: o histórico vira resumo e o agente seguinte — ou o mesmo agente, depois do corte — perde o que não estiver escrito em arquivo. O que se perde primeiro é justamente o mais caro de redescobrir: a **medição que derrubou uma hipótese** e a **armadilha que já custou uma volta**. A checklist sobrevive; o "por que não é do jeito óbvio" não. Resultado medido nesta base (sessões de 2026-12-14): três defeitos já encontrados e corrigidos foram **reencontrados** depois da compactação, porque só estavam no chat.

**Regra.** O achado vai para arquivo **no mesmo turno** em que é medido — nunca "depois, quando fechar a fase". Dois destinos, e a escolha não é livre:

| O achado | Vai para |
|---|---|
| Explica por que o **código** é assim | Comentário no próprio código, no ponto exato |
| Muda o **estado ou o contrato** da task | Bloco da task em `tasks.md` (reescrito, não anexado) |

Na dúvida, os dois: o comentário sobrevive ao refactor, o `tasks.md` sobrevive ao `git checkout`.

**O que obriga registro, sem exceção:**

* **Forma óbvia que não funciona.** A que o próximo agente vai tentar primeiro. Escrever o que ela produz de errado, não só qual é a certa — senão ele "corrige" de volta. Ex.: `app.use('/api', proxy)` remove o prefixo e o backend recebe `/v1/health`.
* **Medição que contradiz o que a spec dizia.** A correção entra no lugar do texto errado, marcando que o registro anterior estava errado. Não apagar em silêncio: o próximo agente precisa saber que aquilo já foi tentado.
* **Valor que parece constante e não é.** Env, CIDR, nome de container, porta — com produção e homologação lado a lado quando divergem. Hardcodar o valor de um ambiente faz o outro escrever no banco errado.
* **Bug latente achado de passagem**, com a medição que o revelou e o que aconteceria se não fosse corrigido — em especial o que **falha em silêncio**, sem erro de boot.
* **Decisão de não fazer algo**, com o motivo medido. Sem isso o próximo agente "completa" o trabalho e quebra o que estava intencionalmente de pé.

**Trava de qualidade do registro:** vale o que é **verificável** — comando rodado e o que devolveu, `arquivo:linha`, contagem. "Cuidado com a rota" não é registro; "`GET /painel` devolve 200 sem abrir transação RLS (medido em `crates/web/src/lib.rs:150`)" é.

**Como não inchar o arquivo** (`AGENTS.md` §Conclusão de Tarefas: doc descreve estado, não histórico): reescrever o bloco da task, nunca anexar "estado em <data>" embaixo do anterior. Medir com `rtk git diff --stat` ao fechar — doc de estado só com inserções é sinal de empilhamento.

## Correção de estado por medição externa

Ao reabrir ou fechar task com base em PR/CI, faça leitura fresca antes de editar: `gh pr view <n> --json statusCheckRollup` e, para um check falho, `gh api repos/{owner}/{repo}/check-runs/<id>/annotations`. Registre na própria task a condição falha, os arquivos/linhas anotados, os comandos e seus rc; não registre só `FAILURE`. Se o aceite ainda exige trabalho não medido, volte a task para `[ ]`. Se a última task da fase depende de gates anteriores, mantenha-a aberta até esses gates fecharem. Edite somente o bloco da task e confirme depois que nenhum arquivo extra foi alterado ou staged.

## Review de bot: comentário no código, não em documento

Correção vinda de revisor automático (CodeRabbit, Codex, Sonar, Amazon Q, Snyk, GitHub Advanced Security) é documentada **no próprio código, no ponto corrigido**, referenciando a origem. Não vira registro em sessão nem em arquivo de review.

**Motivo:** o comentário fica onde o próximo agente vai ler — junto do código que ele pode desfazer sem saber por quê. Registro em documento separado se perde; comentário inline sobrevive ao refactor e explica a decisão no lugar em que ela importa. É a mesma razão da regra de `AGENTS.md` que proíbe apagar comentário explicativo em edição posterior.

**Formato já usado nesta base** (padrão consolidado, seguir):

```python
# Achado real (review PR #44, Greptile, média): exige_entrada chamava never_cache
# depois da view e sobrescrevia o Cache-Control e o ETag da rota de dados; o
# navegador nunca guardava o corpo. A view que define cache próprio leva
# cache_proprio e fica por dentro.
```

Variações válidas, todas em uso: `Achado real (review PR #NNN, <bot>, <severidade>)`, `Achado de review PR #NNN (<bot>)`, `Achado de review PR #NNN (<bot>, nitpick)`.

**O comentário precisa conter:**

* **origem**: número do PR + qual bot (+ severidade quando o bot dá: `P1`/`P2`/`nitpick`);
* **o que estava errado de fato** — não "corrigido conforme review", que não ensina nada;
* **por que a correção é essa** — o raciocínio que o próximo agente precisaria reconstruir sozinho.

Vale igual em teste, migração (como comentário SQL), `Dockerfile` e config — não só em `.rs`.

**O que NÃO fazer:**

* comentário genérico (`// fix review`, `// ajuste do CodeRabbit`) — não documenta decisão nenhuma;
* apagar o comentário num refactor posterior; se a razão mudou, **reescrever** pra refletir a decisão atual, citando a origem nova (`AGENTS.md`);
* registrar a correção só em `tasks.md`/sessão e deixar o código sem explicação;
* escrever qualquer coisa na conversa do PR.

**O que continua em documento:** achado de review que **não** vira código agora — descartado (com o porquê) ou virou débito — vai pra `tasks.md` + `specs/backlog.md`, porque não há código onde comentar. Achado que vira commit é comentado no código.

## Antes de criar

Leia, se existirem:

* `.specify/memory/constitution.md`
* `.specify/memory/project-state.md`
* `.specify/memory/decisions.md`
* `.specify/memory/errors.md`
* `DEFINICAO.md`
* `specs/README.md`
* `specs/backlog.md`
* `sessoes/index.md`
* specs relacionadas em `specs/`

Se já houver spec relacionada, avise e trate a duplicação como conflito a resolver antes de criar.

## Passos

1. Descobrir o próximo `NNN` sequencial global em `specs/`.
2. **Levantar as decisões de produto** (ver §Regras) — nenhum arquivo é escrito com opção A/B sem resposta do mantenedor; decisão técnica é do agente, com registro do Portão.
3. Criar `specs/NNN-<modulo>-<slug>/` com os três arquivos:
   * `spec.md` — inclui **Requisitos numerados (`R1`…`Rn`), testáveis**, **Cobre RF-NN**, Critérios de aceite, Fora de escopo, Riscos e impacto em outros módulos.
   * `plan.md` — inclui Arquitetura da solução, **Arquivos afetados (por crate/módulo)**, **Contratos/interfaces tocados** (permissão/RLS? rota? contrato do pacote? schema?), **Impacto em consumidores**, **Compatibilidade da migração**, Rollback, Validação.
   * `tasks.md` — fases (ou forma linear para spec de uma entrega só), cada fase com gate 🔁.
4. Abrir ou atualizar a sessão em `sessoes/` vinculando a spec.
5. Atualizar `specs/backlog.md` se houver débito ou pendência acionável.
6. Atualizar `project-state.md` **só se** mudar o estado operacional.
7. Parar e relatar. Não implementar.

## Conteúdo mínimo

### spec.md

```markdown
# NNN — <título>

- **Crate/Onde:** crates/<crate> | crates/web | infra/rust | outro
- **Cobre RF-NN:** RF-01, ... (cada RF atendido por requisito e task, ou declarado fora de escopo abaixo)
- **Gate relacionado:** A | B | C | D | nenhum
- **Status:** aberto
- **Sessão:** sessoes/<arquivo>.md
- **Decisões de escopo:** o que estiver marcado como decidido **foi de fato decidido pelo
  mantenedor** (com data). Nada aqui é inferência do agente. Achado sem resposta ainda fica
  como pergunta aberta, nunca como decisão fechada.
- **Regra de débito desta spec:** débito/achado descoberto durante a implementação que
  toque o frontend/backend do escopo **é resolvido aqui**, não empurrado pra backlog. O
  agente não decide adiar; na dúvida, pergunta ao mantenedor.
- **Gate de fase:** cada fase de `tasks.md` termina com uma task 🔁 que obriga reler os
  requisitos e seções nomeados deste arquivo e do `plan.md` antes do PR. Divergência:
  corrigir, ou perguntar se a spec é que está errada — nunca seguir o `tasks.md` calado.

## Problema

<Um gap por subseção numerada, cada um com evidência de arquivo:linha ou comando/saída.
Se a versão anterior desta spec (ou outra doc) afirmava algo que o código desmente,
registrar a correção explicitamente — código é a verdade material (`AGENTS.md`).>

## Decisões de escopo tomadas pelo mantenedor (<data>)

### Entra

| Item | Decisão |
|---|---|

### Fica fora (decidido, não esquecido)

| Item | Motivo |
|---|---|

## Requisitos

- **R1:** <requisito testável, com ID citável pela task e pelo gate>

## Critérios de aceite

<Preferir critério objetivamente verificável a julgamento: valor exato em vez de
"não é null"; `git diff` sem caminho proibido; `Cargo.toml` sem dependência proibida;
contagem de chamadas em vez de "sem N+1". O que só se checa no olho vira smoke visual
explícito, com quem valida.>

## Fora de escopo

## Riscos e impacto em outros módulos
```

### plan.md

```markdown
# Plano — NNN

Base de fato: toda afirmação sobre estado atual abaixo foi verificada no código (arquivo
e linha citados), não em memória de chat. Rotas e contratos de API vêm da fonte do contrato do crate (ou equivalente, quando existir)
(`AGENTS.md` proíbe usar memória de chat como fonte primária de rota).

## Estado atual verificado (ponto de partida)

| Fato | Onde | Consequência pro plano |
|---|---|---|

<Uma linha por fato que muda a implementação — inclusive os que REDUZEM escopo
("isso já existe, o gap é outro") e as armadilhas ("esse schema descarta campo em
silêncio"). É o que o gate de fase relê.>

## Arquitetura da solução

<Seções com nome estável, para o gate poder citá-las: §"Backend — extração",
§"Frontend", etc. Nome de seção que muda quebra a referência do gate.>

## Arquivos afetados

## Contratos/interfaces tocados

## Impacto em consumidores

## Compatibilidade da migração com a versão no ar

<Operações de esquema da entrega em `crates/<crate>/migrations/*.sql`, uma por linha; como a versão anterior segue lendo e
gravando; o que sai em entrega posterior (remoção física, quando nenhuma pilha usar); resultado do verificador
(`node .githooks/verificar-migracao.js` e o hook `lembrete-migracao`, rc citado). Ou escrever "sem migração". Django congelado
usa `python3 -m comum.compat_migracao` só como histórico.>

## Rollback

<Marcar explicitamente o que NÃO é reversível automaticamente e a mitigação.>

## Validação (como provo que funciona)

<Separar verificação objetiva (comando + resultado esperado) de smoke visual
(quem valida). Smoke visual real é obrigatório antes de fechar task de UI —
`AGENTS.md` proíbe declarar UI pronta sem ver rodando.>
```

### tasks.md

Spec pequena (uma entrega só) usa as fases abaixo com uma fase só de entrega, sem frente paralela; o template é linear por fase, com as tasks fixas TN.0a a TN.0d e o gate 🔁 no fim. Spec com mais de uma frente usa fases, **uma por PR**, cada fase com seu 🔁 gate. **Toda spec com tela traz a fase de front completo, que é a antepenúltima da spec, antes do gate final:** telas no padrão da 012 (`specs/012-front-agrion/`) e no modelo já presente, uma task de cruzamento feita por agente conferindo tela a tela contra a spec e a 012, e teste no navegador em 1280×720 e 320×568 antes do gate. Backend sem esse front não fecha a spec. A fase de front usa numeração normal, no mesmo molde das demais fases — não tem nome fixo "Fase F".

```markdown
# Tasks — NNN

**Modelo de entrega:** <linear | uma fase por PR>. Cada fase fecha sozinha:
código + teste + verde local, PR contra `dev`, bots revisam, achados analisados
na documentação, então a fase seguinte começa. Antes da PR, o verde local são os
testes dos arquivos alterados e os tipos, com rc citado. Durante o trabalho, só o
teste do arquivo alterado. A suíte completa e os navegadores rodam no CI da PR,
em partes, e o agregador `testes`/`navegador` é o verde que vale (decisão do
mantenedor, 2026-12-09).

## 🔁 Gate de fase (obrigatório, penúltima task de TODA fase)

Cada fase termina com uma task **🔁 GATE DE FASE** antes do PR: reler os
requisitos e as seções **nomeados** da `spec.md`/`plan.md` e conferir a
implementação contra eles, item por item. Existe porque `tasks.md` é resumo e
quem implementa tende a ficar preso na checklist.

- Divergência → corrigir antes do PR; se a dúvida é se a spec está errada,
  **perguntar ao mantenedor**.
- **Nunca** seguir o `tasks.md` contra a `spec.md`/`plan.md` em silêncio.
- **Nunca** fechar fase com requisito não atendido nem "atendido em parte".
- Débito descoberto que toca o frontend/backend do escopo **é resolvido nesta
  spec**; o agente não decide adiar — na dúvida, pergunta.
- Fase com migração: o gate confere o verificador SQL aditivo (`node .githooks/verificar-migracao.js`
  e o hook `lembrete-migracao`, rc 0, ou marcador com aprovação) e a seção "Compatibilidade da
  migração com a versão no ar" do `plan.md`. Django congelado usa `python3 -m comum.compat_migracao` em `servidor/` só como histórico.

## Pendências técnicas nomeadas (não bloqueiam começar, bloqueiam fechar)

| Onde | O que falta perguntar/decidir |
|---|---|
| T… | <dependência nova a aprovar, forma a escolher, verificação a fazer> |

**Ordem das fases importa:** <dependência real entre fases, se houver>.

---

**Toda fase abre com estas 3 tasks fixas, nesta ordem, antes de qualquer task de conteúdo** — não é boilerplate decorativo, é ordem de execução real:

- [ ] TN.0a — Ler `AGENTS.md` inteiro (T0 pétreo — obrigatório toda sessão/toda fase nova, mesmo se já lido antes nesta mesma sessão) antes de agir nesta fase. · feito quando: leitura confirmada, gate/regra pétrea relevante à fase identificada.
- [ ] TN.0b — Usar `rtk` no lugar de comando cru equivalente durante toda a fase (`rtk git status/diff/log`, `rtk rg`, `rtk read`, `rtk bash scripts/turbo/testes-afetados.sh`, `rtk cargo nextest run -p <crate>`, `rtk cargo clippy --all-targets -- -D warnings`, `rtk npm run tipos`). · feito quando: nenhum comando cru rodado onde `rtk` cobria o caso.
- [ ] TN.0c — Comunicação com o mantenedor nesta fase em português. · feito quando: mensagens da fase seguem o registro.
- [ ] TN.0d — **Registro anti-compactação contínuo:** todo achado medido nesta fase vai para arquivo **no mesmo turno** — comentário no código se explica o código, bloco da task em `tasks.md` se muda estado/contrato. Obrigatório para: forma óbvia que não funciona (com o sintoma), medição que contradiz o que a spec dizia, valor que varia entre prod e beta, bug latente que falha em silêncio, e decisão de **não** fazer algo. · feito quando: nenhum achado da fase existe só no chat, e `rtk git diff --stat` do `tasks.md` mostra bloco reescrito, não anexado.

## Fase 0 — Decisões de escopo (bloqueante, sem código)

- [ ] T0.1 — <decisão que o mantenedor precisa tomar antes de qualquer código>

## Fase 1 — <nome> · PR próprio

- [ ] T1.1 — <ação concreta> · atende **R<n>** · feito quando <evidência verificável>.
- [ ] T1.2 — Testes: **arquivo novo** `crates/<crate>/tests/<nome>.rs` ou `mod tests` em
      `crates/<crate>/src/<modulo>.rs` | **estendido** `<caminho/Existente.rs>` — cobrindo <casos, incluindo o de regressão e o caso negativo>.
- [ ] T1.3 — 🔁 **GATE DE FASE — cruzar com `spec.md` e `plan.md`.** Reler **R<n>, R<m>**
      e §"<seção>" do `plan.md`; confirmar <2-5 pontos objetivamente verificáveis>.
      Divergência = corrigir ou perguntar, nunca seguir calado.
- [ ] T1.4 — Verde local (`bash scripts/turbo/testes-afetados.sh`, com `cargo nextest run -p <crate>`, `cargo test --doc -p <crate>`, `cargo clippy --all-targets -- -D warnings` e `npm run tipos`, com rc no relatório) + PR; o CI da PR roda a suíte completa e os navegadores em partes.

## Fase N-2 — Front completo (antepenúltima; antes da validação no navegador; obrigatória em toda spec com tela; PR próprio)

- [ ] T(N-2).1 — Telas <nomes> no padrão da 012 (`specs/012-front-agrion/`) e no modelo já
      presente: tokens, componentes, estados e movimento; atende **R<n>**. · feito quando:
      cada tela é página real para o usuário, não rascunho.
- [ ] T(N-2).2 — 🔁 **CRUZAMENTO DO FRONT (feito por agente)** — conferir tela a tela contra os
      requisitos da `spec.md` e o padrão de `specs/012-front-agrion/`; divergência =
      corrigir ou perguntar ao mantenedor, nunca seguir calado. · feito quando: achado por
      tela e rota registrado, com o que foi corrigido.
- [ ] T(N-2).3 — 🔁 **GATE DE FASE — cruzar com `spec.md` e `plan.md`.** Reler **R<n>, R<m>**
      e §"<seção>" do `plan.md`; confirmar <2-5 pontos objetivamente verificáveis>.
      Divergência = corrigir ou perguntar, nunca seguir calado.
- [ ] T(N-2).4 — Verde local (`bash scripts/turbo/testes-afetados.sh`, com `cargo nextest run -p <crate>`, `cargo test --doc -p <crate>`, `cargo clippy --all-targets -- -D warnings` e `npm run tipos`, com rc no relatório) + PR; o CI da PR roda a suíte completa e os navegadores.

## Fase N-1 — Validação no navegador (penúltima; PR próprio)

- [ ] T(N-1).1 — Teste no navegador: cada tela nova em **1280×720 e 320×568**, ação principal
      e acesso negado percorridos, captura e resultado citados. · feito quando: aceite
      medido nos dois tamanhos, sem rolagem horizontal, erro de CSP nem violação de axe.
- [ ] T(N-1).2 — 🔁 **GATE DA VALIDAÇÃO NO NAVEGADOR** — reler **R<n>, R<m>** e §"<seção>" do
      `plan.md`; conferir o aceite de tela nos dois tamanhos e o acesso negado por URL direta.
      Divergência = corrigir ou perguntar, nunca seguir calado.
- [ ] T(N-1).3 — Verde local (`bash scripts/turbo/testes-afetados.sh`, com `cargo nextest run -p <crate>`, `cargo test --doc -p <crate>`, `cargo clippy --all-targets -- -D warnings` e `npm run tipos`, com rc no relatório) + PR; o CI da PR roda a suíte completa e os navegadores.

## Fase N — Validação final e fechamento

- [ ] TN.0 — 🔁 **GATE FINAL — varredura completa.** Percorrer **todos** os requisitos
      e critérios de aceite um por um, mais os gaps do §Problema, e reconferir as
      travas objetivas — não assumir que os gates de fase já cobriram. Conferir cada
      `RF-NN` citado em "Cobre RF-NN": atendido por requisito e task, ou declarado fora
      de escopo. Requisito não atendido = spec não está pronta, mesmo com todas as tasks marcadas.
- [ ] TN.1 — CI da PR verde nos agregadores `testes`, `navegador`, `rust` e `docker`, e `npm run tipos` com rc.
- [ ] TN.2 — Contrato da API conferido quando a entrega tocar rota: atualizar o contrato do crate (ou documento de contrato indicado pela spec) e rodar o teste de contrato do crate pelo comando do CI rust.
- [ ] TN.3 — **Auditoria de cobertura de teste**, por tabela: cada arquivo novo/alterado
      com seu `.test` correspondente, separando novos de estendidos, com o caminho de
      cada um. Arquivo tocado sem teste = task reaberta, não fechada.
- [ ] TN.4 — Achados de review de bot resolvidos: o fix que procede vira commit normal
      **com comentário no próprio código** citando origem (PR + bot + severidade), o que
      estava errado e por que a correção é essa — padrão `Achado real (review PR #NNN,
      <bot>, <P1|P2|nitpick>): …` já usado nesta base. O que **não** virou código
      (descartado, ou virou débito) vai pra `tasks.md` + `specs/backlog.md`, com o porquê.
      **Nunca** responder, comentar, resolver thread ou reagir no PR (`AGENTS.md`).
- [ ] TN.5 — Atualizar `specs/backlog.md`, sessão e `project-state.md`. Conferir que
      **nenhuma** pendência da tabela do topo ficou só no chat.
- [ ] TN.6 — Smoke real pós-deploy quando o aceite exigir execução (dry-run/plano/doc
      não fecham task executável — `AGENTS.md` §Erros que não podem se repetir).
```

## Se houver dúvida

Siga `AGENTS.md` §Decisão, pausa e dúvida. Agir por padrão; só Pausa 1 (aprovação nominal de commit, merge e deploy) e Pausa 2 (decisão de produto) vão ao mantenedor, por `AskUserQuestion`, com 2 a 4 opções medidas com fonte, recomendação marcada como inferência a confirmar e o que a pesquisa não confirmou. Dúvida técnica não vira pergunta: mede ou pesquisa. Nunca perguntar no texto do relatório.

## Relatório final

```markdown
# Spec criada

- Caminho: `specs/NNN-<modulo>-<slug>/`
- Arquivos: `spec.md`, `plan.md`, `tasks.md`
- Sessão atualizada: sim/não
- Backlog atualizado: sim/não
- Project-state atualizado: sim/não
- Specs relacionadas encontradas:
- Requisitos com ID (`R1`…`Rn`): <quantos>
- Gate 🔁 em toda fase: sim/não — se não, qual fase ficou sem e por quê
- Gate final (varredura de todos os requisitos) presente: sim/não
- Tabela de cobertura de teste na última fase: sim/não
- Débitos iniciais (linha em `specs/backlog.md`, se houver):
- Pendências técnicas nomeadas (o que ainda falta perguntar ao mantenedor):
``
