---
name: insecure-defaults
description: Lista de revisão de padrões de configuração insegura (segredo de fallback, credencial padrão, fail-open, criptografia fraca, acesso permissivo, recurso de depuração). Usar na revisão pré-commit, sobre o diff staged.
---

# Insecure defaults (lista própria)

Não é cópia do plugin `insecure-defaults` da Trail of Bits: o corpus dele é CC-BY-SA-4.0 e o SKILL.md
não existe no repositório de origem (medido em 2026-12-11: `npx skills add trailofbits/skills@c8b8821… --list`
lista 98 skills e não inclui `insecure-defaults`). Esta lista só nomeia as seis categorias, sem texto copiado.
Origem das categorias: https://github.com/trailofbits/skills/tree/c8b882174a4a67ef0ff56ea9eb1f02fd62e764e5/plugins/insecure-defaults

## Categorias a checar no diff

1. Segredo de fallback: valor literal usado quando a variável de ambiente falta, e que assina, cifra ou gera token.
2. Credencial padrão: usuário ou senha fixos criados na primeira execução.
3. Fail-open: falha de verificação que libera o acesso em vez de negar.
4. Criptografia fraca: algoritmo ou modo obsoleto, ou chave curta, em uso de segurança.
5. Acesso permissivo: `*`, CORS aberto, permissão padrão ampla, checagem ausente por padrão.
6. Recurso de depuração: modo debug, rota de diagnóstico ou stack trace ligados por padrão.

Regra: o achado só é bloqueante se o app roda com o valor inseguro (o padrão lê `get(X, padrão)` e não falha sem X).
