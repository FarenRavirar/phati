# Revisão automática de PR com DeepSeek

Arquivos: workflow `.github/workflows/pr-code-review.yml` (dois jobs: `revisar` e `publicar`); prompt `.github/skills/dsh-code-review/PROMPT.md`; skill `.github/skills/dsh-code-review/SKILL.md`; scripts `.github/scripts/montar_diff.py` (divide o diff), `.github/scripts/linhas_validas_diff.py` (linhas que aceitam comentário inline) e `.github/scripts/publicar_revisao.py` (publica e guarda o estado). Testes: `.github/scripts/test_montar_diff.py` e `.github/scripts/test_publicar_revisao.py` (unittest); `scripts/revisao-pr-workflow.test.js` (node: texto do workflow, shell dos passos `pr` e `revisar` com `claude` substituto, e o unittest Python, para entrar no `testes:node` do CI).

Usa o Claude Code CLI (`@anthropic-ai/claude-code`, versão fixa 2.1.352) apontado para a API DeepSeek, via `ANTHROPIC_BASE_URL` e `ANTHROPIC_AUTH_TOKEN` (formato da doc DeepSeek). Modelo, CLI e secrets são os mesmos da versão anterior.

## Quando roda

- Disparo manual (decisão do mantenedor, 2026-12-23): `workflow_dispatch` com o número da PR, `gh workflow run pr-code-review.yml -f pr=<número>` ou pela aba Actions. Push, PR nova e reabertura não disparam nada, então não gastam token do DeepSeek sem pedido. Antes do merge em `dev`, o disparo usa o arquivo da branch indicada em `--ref`; o contrato (prompt, skill e scripts) sempre sai da base.
- O número é validado como só dígitos antes de qualquer chamada à API. A PR é resolvida pela API na execução, então a revisão cobre o commit atual da PR. Fork é recusado.
- Não há gatilho por comentário. O `issue_comment` saiu: o checkout do commit era resolvido depois do comentário, e o código podia mudar no meio (TOCTOU, CodeQL `actions/untrusted-checkout-toctou`, 3 alertas críticos).
- PR de fork não roda: o passo `pr` consulta a API e compara o repositório do head com o do workflow antes de qualquer checkout.
- Concorrência por PR com `cancel-in-progress: false`: uma revisão em andamento termina e a próxima espera. Não há cancelamento no meio.
- Bootstrap: enquanto `dev` não tiver os cinco arquivos do contrato, o passo `base` dá notice e pula revisão e publicação. O job fica verde.

## Dois jobs, com permissão mínima em cada um

- `revisar` (`contents: read`, `pull-requests: read`): faz o checkout do commit do PR, calcula o diff e roda o modelo. Não tem permissão de escrita e não recebe `GH_TOKEN` no passo do modelo. Entrega os JSON como artefato.
- `publicar` (`contents: read`, `pull-requests: write`): não faz checkout do PR. Faz checkout só do SHA base, pega o artefato e roda `publicar_revisao.py` do base. É o único job com escrita. Roda mesmo quando a revisão falhou, para o resumo dizer que não concluiu; não roda se foi cancelado.
- Artefato: `review-parte-N.json`, `manifesto.json`, `mudancas.json`, `linhas-validas.tsv` e `status.txt`. Não leva diff nem log do CLI. Retenção de 1 dia.
- Actions de artefato fixadas por SHA completo, conferidos com `gh api` na fonte oficial (tag na API do GitHub, 2026-12-19): `actions/upload-artifact` v7.0.2 em `cf430e030ddbb5b0abf93d22962f4752f3646cd9`; `actions/download-artifact` v8.0.2 em `9000827ccba6bdab643e8b6fd33ac0654aef8333`. Não medi se as duas majors se combinam sem ajuste em execução real.

## Fonte de confiança

Prompt, skill e scripts são copiados do commit base (`git show $BASE_SHA:...`) para `$RUNNER_TEMP/base`. Nenhum script roda do checkout do PR. O job `publicar` roda os scripts do checkout do SHA base.

O artefato é entrada não confiável para `publicar`: o publicador valida cada JSON, sanitiza o texto e nunca trata o estado como verdade sem validação.

## Isolamento do modelo (B1 e B2)

- Sem Bash. `--allowedTools` não lista Bash, e `--disallowedTools` proíbe Bash de novo. Motivo: `git show --output=<arquivo>` (medido) permitia sobrescrever scripts que depois rodariam com token.
- Leitura restrita: `Read`, `Glob` e `Grep` só em `Read(//<checkout>/**)` e `Read(//<RUNNER_TEMP>/**)`. Fora disso, o escopo nega. `Read(//proc/**)` fica também em `--disallowedTools` como defesa extra.
- Escrita: `Edit(//<caminho do JSON da parte>)`, só esse arquivo. A doc de permissões diz que `Write(path)` não casa; medido: com `Write(//...)` o CLI pediu permissão e não gravou. A regra de `Edit` vale também para a ferramenta `Write`. `Edit` não entra em `--disallowedTools`, senão bloquearia a própria regra.
- `--safe-mode`: o CLI não carrega CLAUDE.md, hooks, skills nem comandos do checkout. Não desliga as permissões de `.claude/settings.json` do projeto (doc oficial de permissões).
- `--setting-sources user` (confirmado no `claude --help` local: `user, project, local`): o CLI não lê `.claude/settings.json` do checkout da PR.
- `--strict-mcp-config` sem `--mcp-config`: nenhum servidor MCP, inclusive o `.mcp.json` da PR.
- `--bare` não é usado: a ajuda do CLI diz que aceita só `ANTHROPIC_API_KEY` ou `apiKeyHelper`; o DeepSeek usa `ANTHROPIC_AUTH_TOKEN`.
- Credencial no ambiente: o CLI precisa de `ANTHROPIC_AUTH_TOKEN` no processo, então a leitura de `/proc` teria exposição. Por isso a leitura está restrita (acima). Além disso, se o JSON da parte contiver o valor da credencial, o passo `revisar` descarta o arquivo, marca erro e sai com rc de falha. O valor nunca vai ao artefato nem ao log.

### Medições locais (2026-12-19, CLI 2.1.352, modelo haiku, sem chave DeepSeek, login local, diretórios temporários no scratchpad, fora do repositório)

1. `Edit(//<dir>/permitido.json)` com `--safe-mode --setting-sources user --permission-mode default --add-dir <dir>`: `permitido.json` gravado com `{"ok":1}`; `negado.json` não criado. rc do claude: 0.
2. Controle com `Write(//<dir>/permitido.json)`: o CLI pediu permissão; nada gravado. rc 0.
3. Leitura com `Read(//<checkout>/**)`, `Read(//<temp>/**)` e `Read(//proc/**)` negado: `ok.txt` do checkout lido (conteúdo aparece); arquivo fora dos diretórios negado; `/proc/self/environ` negado; a variável falsa de teste (`SEGREDO_FAKE_...`) não aparece na saída. rc 0.
4. Controle sem a negação de `/proc`: o escopo de leitura já negou `/proc/self/environ` e o arquivo de fora. Logo o escopo é o que bloqueia; a negação extra é defesa em profundidade.
5. Conjunto final de flags (o do workflow, com caminhos de teste; `--disallowedTools "Bash,Read(//proc/**),NotebookEdit,WebFetch,WebSearch"`): o JSON permitido foi gravado (`review-parte-1.json` criado); o checkout foi lido; o arquivo de fora foi negado; `/proc` negado; o comando de shell não tinha ferramenta Bash. Saída sem o valor falso. rc 0.

Não medido: a leitura do `Glob` e do `Grep` com a regra de escopo (medi só `Read`; os outros usam a mesma sintaxe de caminho, mas não confirmei); o cenário em que o runner executa com cwd diferente dos diretórios de `--add-dir` (medi cwd = diretório de teste); o comportamento real em GitHub Actions.

## Diff em até três partes

`montar_diff.py` gera o diff de `base...HEAD` sem lockfiles, assets e builds, e o divide em até 3 partes de 4000 linhas. Um arquivo que cabe inteiro não é cortado. Um arquivo maior que uma parte inteira vai só com o começo, e o texto traz `[arquivo cortado pelo workflow: N de M linhas deste arquivo não foram revisadas]`. O que sobra além de 3 partes fica declarado no manifesto e no aviso `::warning::`.

Cada parte tem duas chamadas do CLI, uma por lente (`seguranca_dados`, `bugs_regressao`; `qualidade_performance` saiu em 2026-12-23 para cortar gasto, decisão do mantenedor). Cada chamada tem prompt próprio (`PROMPT.md` comum + `PROMPT-<lente>.md`), `timeout` de 900 s e `--max-turns 120` (teto de turnos, o valor anterior; o teto de 40 que esteve no ar saiu porque não há medição de que ele causou as falhas, e o log público não traz o motivo do fim), e vê só a lente dela, para não perder foco. Uma chamada que falha não impede as outras, salvo falha de saldo ou cota (decidida pelo JSON do CLI: `api_error_status` 402, ou texto de saldo no `result` de um erro; número 402 em tokens ou custo não conta): aí as chamadas restantes não são feitas, o log mostra um motivo fixo (o texto do erro não sai), a linha de parada vai ao `status.txt` do artefato e o publicador a põe no resumo como "Revisão interrompida". O diff exclui docs, config de agente, scripts só de agente e lockfiles aninhados (escopo pedido aos revisores: só código). O passo `revisar` tem `timeout-minutes: 180`; o job tem 200. O rc do passo é o pior das chamadas. Chamadas por PR: 3 partes × 2 lentes = até 6 (custo e tempo não medidos; `--max-budget-usd` não usado: o CLI confere o teto por estimativa do cliente e não está medido para o modelo DeepSeek).

Diff vazio, depois dos filtros: zero partes, o modelo não roda, e o resumo diz que não há nada a revisar.

## Formato do JSON por parte

Cada chamada (parte N, lente L) escreve `review-parte-N-L.json` com:

- `resumo` (texto, obrigatório), `achados` (lista, obrigatória, sem limite de quantidade).
- Campos estruturados, todos opcionais: `risk_level` (`low|medium|high`), `merge_recommendation` (`approve|approve_with_changes|do_not_merge`), `score` (0 a 100), `relevant_tests` (`Yes|No`), `security_concerns` (`No` ou texto), `failure_modes` (até 3, com `what`, `where`, `trigger`, `detected_by`, `covered_in_this_pr` booleano), `review_priority_files`, `key_issues_to_review`.
- Cada achado: `severidade` (`CRITICAL|HIGH|MEDIUM`), `arquivo`, `linha`, `titulo`, `evidencia`, e opcionais `lente` (`seguranca_dados|bugs_regressao`; achado de lente retirada fica aberto até ser reavaliado), `impacto`, `causa`, `cenario`, `correcao`, `verificacao`, `patch`.

Validação:

- Achado inválido, ou JSON fora do formato, derruba a parte inteira: nenhum achado dela é publicado e a parte conta como sem revisão. O aviso cita o campo.
- Campo estrutural inválido é ignorado e o resumo diz qual. Ausente aparece como `não informado`, nunca como zero.
- Agregação entre partes: `risk_level` é o maior; `merge_recommendation` é o pior, e `approve` só vale com todas as partes revisadas; `score` é o menor; `security_concerns` junta os textos que não são `No`.

Critério de `merge_recommendation` (decisão técnica, sem pesquisa externa): `approve` só sem achado HIGH ou CRITICAL e com risco `low`; `do_not_merge` com CRITICAL ou perda de dado. Marcado para revisão do mantenedor.

## Achados, estado e resolvidos

Cada achado recebe chave (SHA-256 de arquivo e título normalizado, 16 caracteres). Entre execuções, o estado fica num marcador oculto no comentário-resumo: `<!-- pr-code-review-deepseek:estado=<base64 de JSON> -->`, com `head_revisado` (SHA de 40 caracteres do head da última revisão com todas as partes válidas).

- `novo`: achado que não estava ativo na execução anterior.
- `ainda aberto`: achado que estava ativo e continua.
- `resolvido`: achado ativo que sumiu, **e** cujo arquivo mudou desde o head do próprio achado (campo `head`; sem ele, desde `head_revisado`, pela lista `arquivos_mudados` do `git diff -z`), **e** o arquivo não ficou de fora da revisão (nem na sobra do manifesto), com todas as partes válidas. Arquivo revertido à base (saiu do diff) também resolve. Os resolvidos aparecem sempre no resumo, com o título.
- `ainda aberto` (fora do trecho): arquivo não revisado nesta execução (sobra ou parte falha).
- Sem a lista de mudanças do head do próprio achado (campo `head` ausente ou inalcançável no checkout), o achado não vira resolvido por essa via. Se o achado tem `head` alcançável, ele pode ser resolvido sem o head global (`head_revisado`). Sem o head global e sem o `head` do achado, nenhum achado vira resolvido, e o resumo avisa isso.
- O `head_revisado` só anda quando todas as partes são válidas. Falha parcial ou falha total mantém o head anterior.

O estado é entrada não confiável. Só o comentário do `github-actions[bot]` é lido (filtro jq antes do corpo). O marcador precisa ter o formato exato (versão 1, campos, tipos, `head_revisado` de 40 hex quando presente, até 500 entradas, `head` de 40 hex por achado quando presente). Ao gravar, o estado cabe em 40000 caracteres: o que não cabe sai (mais severo primeiro) e o resumo avisa quantos achados deixam de ser rastreados. Estado ilegível ou fora do formato é ignorado com aviso visível no resumo.

Sem teto de achados: todos os achados com evidência são publicados. Os que têm linha no diff saem inline; os demais saem no corpo do resumo.

Inline: comentário inline só em linha que existe no lado novo do diff. Comentários inline da execução anterior são apagados antes do novo; só os que trazem o marcador `pr-code-review-deepseek:inline` do bot.

## Saída do modelo é sanitizada

Antes de publicar, `publicar_revisao.py` escapa, em todo texto que vai ao GitHub:

- barra invertida (primeiro, para o escape seguinte não virar escape duplo);
- `<` e `>` viram entidades HTML (`&lt;`, `&gt;`): HTML e autolink `<http...>` deixam de ser marcação;
- `[` e `]` ganham barra: link `[x](url)` e imagem `![x](url)` deixam de ser marcação;
- `://` ganha caractere de largura zero: URL solta não vira autolink;
- `@` ganha caractere de largura zero: menção não notifica ninguém;
- cerca de código (```) vira aspas simples.

Depois do escape, a redação troca padrões de credencial por `[redigido]`: `sk-...`, `ghp_`/`gho_`/`ghs_`/`ghu_`/`ghr_`, `github_pat_...`, `Bearer ...` e cabeçalho de chave privada PEM.

## Secrets e variables

| Nome | Tipo | Obrigatório | Padrão | Uso |
|---|---|---|---|---|
| `DEEPSEEK_API_KEY` | secret | sim | — | chave da API DeepSeek; vai em `ANTHROPIC_AUTH_TOKEN` só no passo `revisar` do job de revisão |
| `DEEPSEEK_MODEL` | variable | não | `deepseek-flash` | modelo usado em `ANTHROPIC_MODEL`, nos padrões de opus/sonnet e no subagente |
| `DEEPSEEK_BASE_URL` | variable | não | `https://api.deepseek.com/anthropic` | troque para um proxy ou gateway compatível com a API Anthropic |

Sem `DEEPSEEK_API_KEY`, o job não falha: pula a revisão e registra uma notice. O job `publicar` não recebe a chave.

Nomes de modelo aceitos pela API (doc DeepSeek, https://api-docs.deepseek.com/guides/anthropic_api, consultada em 2026-12-17): `deepseek-flash` e `deepseek-v4-pro`.

## Como configurar

Pela interface: repositório > Settings > Secrets and variables > Actions.

Pela linha de comando (com `gh` autenticado no repositório):

```
gh secret set DEEPSEEK_API_KEY
gh variable set DEEPSEEK_MODEL --body "deepseek-flash"
gh variable set DEEPSEEK_BASE_URL --body "https://api.deepseek.com/anthropic"
```

## Limitações e o que não foi medido

- Log por chamada (medido em 2026-12-23): `--output-format json` grava o resultado no arquivo do log, e o passo `revisar` imprime só `subtype`, `is_error`, `terminal_reason`, `api_error_status`, `num_turns`, `total_cost_usd` e os tokens de entrada e saída, por `.github/scripts/resumo_chamada_claude.py`. O campo `result` (texto do modelo) não sai. Medição: com o endpoint inacessível e sem retentativa, o CLI 2.1.355 devolveu esse JSON (`terminal_reason: api_error`, `api_error_status: null`, `num_turns: 1`, `total_cost_usd: 0`, `subtype: success` com `is_error: true`). Por isso o resumo mostra `is_error` ao lado de `subtype`. O valor `error_max_turns` não foi medido: a primeira execução real com teto cheio vai confirmar. A versão fixada é 2.1.352, e a medição foi no 2.1.355 local.
- Não rodei o workflow no GitHub Actions nem contra a API DeepSeek: custo e chave ficaram fora desta entrega. Medido: testes locais (unittest, node), pyright, o CLI 2.1.352 com as flags reais em diretórios temporários (acima).
- A skill e o prompt vieram do repositório `deepseek-ai/deepseek-harness` e foram reescritos para o phati. A licença do original não foi conferida; confira antes do merge.
- Glob e Grep sob a regra de escopo: não medidos (ver Medições).
- O disparo manual exige permissão de escrita no repositório. O secret só entra em PR do próprio repositório (fork é recusado pela API antes do checkout).
- Comentários inline antigos são apagados a cada execução; o código não apaga outra coisa além dos que trazem o marcador do inline.
- Não medi o custo de seis chamadas por PR grande nem o tempo real de uma parte de 4000 linhas.
- A verificação de `git diff --name-only` no runner (`mudancas`) depende do head anterior estar no checkout com `fetch-depth: 0`; não rodei com histórico reescrito.
