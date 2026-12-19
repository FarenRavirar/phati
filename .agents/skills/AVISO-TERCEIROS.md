# Aviso de terceiros: skills de `.agents/skills/`

Este arquivo lista as skills que não são texto do projeto. Versões e SHAs ficam em `skills-lock.json` (raiz).

## differential-review

- Origem: https://github.com/trailofbits/skills (`plugins/differential-review/skills/differential-review`)
- Commit travado (skills-lock.json): `c8b882174a4a67ef0ff56ea9eb1f02fd62e764e5`
- Licença do repositório de origem: CC-BY-SA-4.0 (`LICENSE` do repositório; API `gh api repos/trailofbits/skills/license`: `CC-BY-SA-4.0`, https://creativecommons.org/licenses/by-sa/4.0/)
- Copiado sem modificação: sim, conferido com `diff -r` contra o clone no SHA travado (sem diferença).

## sharp-edges

- Origem: https://github.com/trailofbits/skills (`plugins/sharp-edges/skills/sharp-edges`)
- Commit travado (skills-lock.json): `c8b882174a4a67ef0ff56ea9eb1f02fd62e764e5`
- Licença: CC-BY-SA-4.0 (mesmo repositório de origem; `gh api repos/trailofbits/skills/license` = CC-BY-SA-4.0, https://creativecommons.org/licenses/by-sa/4.0/).
- Copiado sem modificação, com uma omissão: `references/config-patterns.md` não está nesta cópia. Motivo: o arquivo tem bloco de exemplo com atribuição literal de credencial (`senha ou segredo atribuído`, linhas 125 e 170 do arquivo no SHA travado), e o verificador de vazamento do pré-commit (`.githooks/verificar-vazamento.js`) recusa o commit. Decisão do coordenador (opção 1): não enfraquecer a barreira. O arquivo continua no repositório de origem, no SHA acima.
- Consequência: a SKILL.md copiada aponta para `references/config-patterns.md` em três lugares (linhas 154, 260 e 293, medido com grep). Esses links ficam sem destino local. A SKILL.md não foi editada.
- Verificação: `scripts/skills-lock.js` e `scripts/revisao-pre-commit.js` não recalculam o hash dos arquivos da skill. Comparam só o `commit` e o `computedHash` gravados no lock. A omissão não quebra a verificação dos scripts. Um `skills update` pode trazer o arquivo de volta; o atualizador não o detecta.

## karpathy-guidelines

- Origem: https://github.com/forrestchang/andrej-karpathy-skills (`skills/karpathy-guidelines`); o lock grava `multica-ai/andrej-karpathy-skills`, que redireciona para o mesmo repositório.
- Commit travado (skills-lock.json): `2c606141936f1eeef17fa3043a72095b4765b9c2`
- Licença: MIT, declarada em `skills/karpathy-guidelines/SKILL.md` (campo `license: MIT`) e em `.claude-plugin/plugin.json`. O repositório não tem arquivo LICENSE: `gh api repos/forrestchang/andrej-karpathy-skills/license` devolve 404 (medido em 2026-12-11).
- Copiado sem modificação: sim, conferido com `diff -r` contra o clone no SHA travado (sem diferença). Só o SKILL.md foi copiado; o CLAUDE.md do repositório não entrou.

## security-audit

- Origem: https://github.com/cloudflare/security-audit-skill
- Commit travado (skills-lock.json): `b76cf16b6b6b9d386f37ca15dbc8b4d292c9a7f6`
- Licença: MIT (`LICENSE` no commit travado).
- Copiado sem modificação: sim, conferido com diff contra o clone no SHA travado (sem diferença). `parsers.test.cjs` é teste do phati e não faz parte da cópia.

## insecure-defaults (texto próprio, sem corpus)

- Não é cópia de terceiros. É um SKILL.md escrito para o projeto, que nomeia as seis categorias do plugin `insecure-defaults` da Trail of Bits (https://github.com/trailofbits/skills/tree/c8b882174a4a67ef0ff56ea9eb1f02fd62e764e5/plugins/insecure-defaults), sem copiar o corpus CC-BY-SA.
- Entrada `source: local` no skills-lock.json, com data (2026-12-11) e link. Atualização manual.
