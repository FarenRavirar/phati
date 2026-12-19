# Revisão automática de PR com DeepSeek

Arquivos: workflow `.github/workflows/pr-code-review.yml`; skill `.github/skills/dsh-code-review/SKILL.md`; publicador `.github/scripts/publicar_revisao.py` (testes em `.github/scripts/test_publicar_revisao.py`).

Dispara em `pull_request` (`opened`, `synchronize`, `reopened`). Usa o Claude Code CLI (`@anthropic-ai/claude-code`, versão fixa 2.1.352) apontado para a API DeepSeek, via `ANTHROPIC_BASE_URL` e `ANTHROPIC_AUTH_TOKEN` (formato da doc DeepSeek).

## Secrets e variables a configurar

| Nome | Tipo | Obrigatório | Padrão | Uso |
|---|---|---|---|---|
| `DEEPSEEK_API_KEY` | secret | sim | — | chave da API DeepSeek; vai em `ANTHROPIC_AUTH_TOKEN` só no passo de revisão |
| `DEEPSEEK_MODEL` | variable | não | `deepseek-flash` | modelo usado em `ANTHROPIC_MODEL`, nos padrões de opus/sonnet e no subagente |
| `DEEPSEEK_BASE_URL` | variable | não | `https://api.deepseek.com/anthropic` | troque para um proxy ou gateway compatível com a API Anthropic |

Sem `DEEPSEEK_API_KEY`, o job não falha: pula a revisão e registra uma notice.

Nomes de modelo aceitos pela API (doc DeepSeek, https://api-docs.deepseek.com/guides/anthropic_api, consultada em 2026-12-17): `deepseek-flash` e `deepseek-v4-pro`. Outro nome que não comece com `claude` retorna erro 400. A doc também mostra `deepseek-flash[1m]` para janela de 1M; não usamos o sufixo por padrão.

## Como configurar

Pela interface: repositório > Settings > Secrets and variables > Actions. Aba Secrets: `DEEPSEEK_API_KEY`. Aba Variables: `DEEPSEEK_MODEL` e `DEEPSEEK_BASE_URL`, se quiser trocar o padrão.

Pela linha de comando (com `gh` autenticado no repositório):

```
gh secret set DEEPSEEK_API_KEY
gh variable set DEEPSEEK_MODEL --body "deepseek-flash"
gh variable set DEEPSEEK_BASE_URL --body "https://api.deepseek.com/anthropic"
```

O `gh secret set` pede o valor no terminal, sem gravá-lo no histórico do shell.

## Como funciona

1. Checkout com `fetch-depth: 0` e sem credencial persistida.
2. Diff do PR sem lockfiles, assets e builds, limitado a 4000 linhas (aviso no diff quando corta).
3. Lista das linhas do lado novo que aceitam comentário inline, decodificando caminhos citados pelo Git.
4. O agente lê a skill e escreve um JSON de revisão em disco, com teto de 120 turnos e 30 min no passo de revisão (a saída do CLI fica no log via `tee`; 60 turnos foi insuficiente para um diff de ~1,8 mil linhas, run 50391449245). Ele não publica nada e não recebe o `GITHUB_TOKEN`.
5. Um script valida todos os achados antes de tocar no GitHub e então publica: no máximo 8 achados por severidade; comentário inline só em linha do diff; o restante vai no resumo. Um único comentário-resumo é atualizado a cada push. Inline de execução anterior é apagado antes do novo; falha de consulta, remoção ou publicação interrompe o passo com erro.
6. Se o agente falhar ou o JSON for inválido, o resumo recebe um aviso "não concluída" e o job fica vermelho. Execução cancelada por push novo não publica nada.

## Limitações

- O passo de publicação usa só o `.github/scripts/publicar_revisao.py` da base do PR; enquanto a base não tiver o arquivo, a publicação é pulada com um aviso e o checkout da PR nunca roda com token de escrita. O parser do diff (`linhas_validas_diff.py`) e a truncagem em 4000 linhas (`montar_diff.py`) rodam só no checkout e não recebem token.
- Os comentários-resumo e inline só são atualizados ou apagados quando o autor é `github-actions[bot]`; um comentário humano que copie o marcador fica intacto.
- PR de fork não roda: o job pula quando o head não é do próprio repositório, porque forks não recebem secrets.
- O agente roda com o código do PR no checkout. `CLAUDE.md`, `.claude/` e configurações do próprio PR podem ser lidos pelo CLI. Não medi se há como desligar essa leitura sem `--bare`, que não usamos porque a doc do modo `--bare` não confirmou a autenticação por `ANTHROPIC_AUTH_TOKEN`.
- Comentários inline antigos são apagados a cada execução. O script só apaga comentários que trazem o marcador `pr-code-review-deepseek:inline`; o token tem `pull-requests: write`, então poderia apagar outros, mas o código não faz isso.
- A skill veio do repositório `deepseek-ai/deepseek-harness`. A licença dele não foi conferida; confira antes do merge.
- Não rodamos o workflow contra a API real: o custo e o acesso à chave ficaram fora desta entrega.
