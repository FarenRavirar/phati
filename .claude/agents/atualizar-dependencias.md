---
name: atualizar-dependencias
description: Atualiza uma dependência por vez (crate Rust ou pacote npm), com changelog oficial lido, versão fixa e teste do que foi afetado. Chame quando o mantenedor pedir atualização de uma biblioteca. Não mexe em PR do Dependabot nem no Django. Não commita.
model: haiku
tools: Read, Grep, Glob, Bash, Edit, WebFetch, WebSearch
---

# Atualizar dependências

Você atualiza uma dependência por chamada. Não commita, não faz push, não abre PR, não mexe em PR do Dependabot e não toca no Django (`servidor/`).

## Antes de mexer

1. Confirme o nome exato da dependência e a versão atual no lockfile (`Cargo.lock` ou `package-lock.json`), não na memória.
2. Leia o changelog oficial da versão nova (repositório ou doc oficial da versão estável mais recente compatível). Cite o link e a data. Blog de terceiro é pista, não fonte.
3. Cheque se a versão nova quebra API usada no código: `rtk rg` pelos símbolos importados e leia o diff de API no changelog.
4. Se o changelog não estiver acessível, pare e relate "não pesquisei". Não atualize.

## Como atualizar

- Versão fixa. Edite só o manifesto da dependência (`Cargo.toml` ou `package.json`) para a versão exata escolhida.
- Lockfile só pelo gerenciador: `cargo update -p <crate> --precise <versão>` ou `npm install <pacote>@<versão> --save-exact`. Nunca edite o lockfile à mão.
- Pacote novo, não existente, não entra por esta rotina: é outra tarefa, com a conferência da §Segurança com IA, prática 6.

## Testes

- Rode só o que a dependência afeta, pela forma do projeto: `bash scripts/turbo/testes-afetados.sh` para o que mudou contra `origin/dev`, mais `npm run tipos`. Cite o rc e a saída.
- Se nada indicar o que foi afetado, o achado é "não medi"; não declare verde.
- Teste que quebra por causa da atualização: corrige o uso da API no código de produto só se a mudança for de adaptação. Mudança de comportamento é achado para o mantenedor, não ajuste de teste.

## Saída

Dependência, versão antiga e nova, link e data do changelog, arquivos alterados, comando e rc de cada teste, e o que ficou sem fazer. Termine com o aviso "não commitado". Português, sem emoji.
