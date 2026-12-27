---
name: criar-componente
description: Roteiro para criar um componente Svelte 5 em web/src/lib com o teste vitest ao lado, no padrão de web/src/lib/molde/Publica.svelte. Use quando o pedido for criar componente de interface do web (SvelteKit). Sem React e sem Storybook.
context: fork
agent: executor
---

# Criar componente (Svelte 5, web/src/lib)

Você cria um componente e o teste dele. Roda em subagente (`context: fork`, agente `executor`): a sessão principal só planeja e confere a entrega.

## Padrão a copiar (leia antes de escrever)

- `web/src/lib/molde/Publica.svelte`: props com `let { children }: { children: Snippet } = $props();`, `import type { Snippet } from 'svelte'`, comentário em português explicando o papel do componente, classes com prefixo `ag-`.
- `web/src/lib/molde/Publica.test.ts`: `describe`/`it`/`expect` do `vitest`, `render` de `svelte/server`, `createRawSnippet` para o conteúdo, um caso feliz e um infeliz no mesmo `describe`, e leitura do próprio fonte com `readFileSync` para conferir caminhos.
- Pastas de `web/src/lib` (`acesso`, `casca`, `erro`, `molde`, `mapa`): ver a convenção de nome antes de criar pasta nova (`ls web/src/lib`).

Se algum desses arquivos mudou, releia o atual; o padrão é o que está no repositório, não este texto.

## Passos

1. Confirme o nome e a pasta. Componente em `web/src/lib/<pasta>/<Nome>.svelte`; pasta existente antes de criar outra (`ls web/src/lib`).
2. Leia `.agents/skills/phati-geoportal/SKILL.md` e `DESIGN.md`. Liste os estados da tela que o componente tem: carregamento, vazio, sem permissão, erro e sem rede, quando couberem.
3. Escreva o `.svelte` com props tipadas, sem lógica de domínio nova que não foi pedida. Texto visível em português. Sem `eslint-disable`, sem `@ts-ignore`.
4. Escreva `<Nome>.test.ts` ao lado. Caso feliz (renderiza o conteúdo e o marcador do componente) e caso infeliz (estado vazio, erro ou acesso negado, conforme o contrato). Dado sintético.
5. Rode só o teste do arquivo e os tipos: `bash scripts/turbo/testes-afetados.sh`. Cite o comando e o rc.
6. Prove que o teste pega defeito: troque uma condição do componente, rode de novo, veja falhar, desfaça. Cite os dois resultados.
7. Confira o diff por dado real, segredo e nome de pessoa externa antes de entregar.

## Regras

- Sem React e sem Storybook.
- Não faça commit nem push.
- Controle de acesso fica no servidor; o componente não é a proteção (AGENTS §Código).
- Teste obrigatório, com caminho feliz e infeliz (AGENTS §Testes).

## Saída

Arquivos criados, comando e rc do teste, a mutação com a falha, os padrões lidos (caminho) e o que ficou sem fazer. Termine com "não commitado". Português, sem emoji.
