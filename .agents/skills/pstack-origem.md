# Origem e licença: skills do pstack

- Origem: https://github.com/backnotprop/pstack
- Commit fixado: `6bece8d512647b86e9767a82d5ce79814c8fcd32`
- Licença: MIT, do arquivo `LICENSE` do commit acima.
- Instalação: 60 skills copiadas de `skills/<nome>/` para `.agents/skills/<nome>/` (222 arquivos; `SKILL.md`, `agents/openai.yaml`, `playbooks/`, `references/`, `scripts/`). `how` e `sharpen` já existiam com `SKILL.md`; o `agents/openai.yaml` delas foi acrescentado. Nada foi copiado para `.claude/skills/`.
- Alteração única em skill: `setup-pstack/SKILL.md:4` recebeu `disable-model-invocation: true` (era a única das 60 sem a marca).
- `agents/comment-sicko.md` copiado para `.claude/agents/comment-sicko.md`: frontmatter aceito pelo Claude Code (`name` com hífen, `description`, sem `model`).
- `agents/poteto-agent.md` não copiado: `model: claude-opus-5-5-xhigh-fast` é slug de modelo do Cursor, inválido no Claude Code; `is_background: true` também é campo do Cursor.
- Deixado fora: `automations/benny/`, `mirror-assets/`, `docs/`, `assets/`, arquivos da raiz (`LICENSE`, `MIRROR.md`, `README.md`, `SYNC-LOG.md`, `plugin.json`) e `skills/statechart/scripts/test/` (443 arquivos de corpus e testes, desnecessários para rodar a skill). O `pstack-gate` bloqueia a invocação de `benny` mesmo sem o pacote copiado.

## Tabela de risco

Caminhos relativos a `.agents/skills/`. Gate: `.claude/hooks/pstack-gate.js` (PreToolUse fail-closed, estado por prompt do mantenedor).

| Skill | Risco | Evidência (arquivo:linha) | Barreira |
|---|---|---|---|
| setup-pstack | escrita fora do projeto (rules do usuário) | `setup-pstack/SKILL.md:11-13,55,79` | `pstack-gate/escrita-fora` + `skill-restrita` |
| make-bot-ui | rede, sudo, credencial | `make-bot-ui/SKILL.md:37,46-51,89,95,113` | `pstack-gate/skill-restrita`, `sudo`, `curl-pipe-shell` |
| automate-me | leitura de transcript, escrita fora do projeto | `automate-me/SKILL.md:19,31-39,75-77` | `pstack-gate/transcript`, `escrita-fora` |
| recall | leitura de transcript, rede (gh) | `recall/SKILL.md:15-27` | `pstack-gate/transcript` |
| reflect | leitura de transcript, escrita fora do projeto | `reflect/SKILL.md:11,17` | `pstack-gate/transcript`, `escrita-fora` |
| show-me-your-work | leitura de transcript, escrita de log, commit opcional | `show-me-your-work/SKILL.md:3,38,46,57,67` | `pstack-gate/transcript`; `autorizacao-gate` (commit) |
| no-prose | leitura de transcript, deleção de docs | `no-prose/SKILL.md:38,44,45` | `pstack-gate/transcript`; `pstack-gate/skill-restrita` |
| poteto-mode | commit/push/merge, deleção, transcript, rede, gh api POST | `poteto-mode/playbooks/shipping.md:8`; `autopilot-full.md:8,12`; `opening-a-pr.md:9`; `autonomous-run.md:7`; `babysit.md:9`; `worktree-cleanup.md:3,5,7,8`; `eval.md:22`; `session-pickup.md:5`; `SKILL.md:88,109`; `scripts/worktree-audit.sh:66,76-78`; `scripts/watch-pr/github.ts:444,464,536`; `scripts/bootstrap.ts:43` | `pstack-gate` (`skill-restrita`, `merge`, `gh-api-comentario`, `worktree-cleanup`, `transcript`, `escrita-fora`); `autorizacao-gate`; `branch-gate`; `revisao-pre-commit-gate` |
| statechart | rede, escrita fora do repo, deleção temporária, execução de script | `statechart/SKILL.md:13,17,20,23,30,34,38`; `references/render.md:3`; `scripts/run.ts:68,189-195,498`; `scripts/lean/toolchain.ts:70`; `scripts/janitor.ts:13` | `pstack-gate/skill-restrita` e `statechart` |
| poteto-help | rede (instrução `npx skills add`) | `poteto-help/SKILL.md:38,48` | instrução ao usuário; não executa por si |
| benny (não copiado) | rede, credencial Slack, PR draft | origem `automations/benny/FOR_AGENTS.md:40,57-65` (fora do repo) | `pstack-gate/skill-restrita` (nome/path `benny`) |

As demais skills copiadas não contêm comando de escrita fora do projeto, rede, sudo, commit/push/merge, deleção, credencial ou leitura de transcript no texto ou nos scripts.

```text
MIT License

Copyright (c) 2026 Lauren Tan

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
