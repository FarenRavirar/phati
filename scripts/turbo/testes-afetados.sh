#!/usr/bin/env bash
# Testes do que mudou contra a base (PHATI_BASE, padrão origin/dev). O escopo sai do git, sem lista de arquivos no código:
# par arquivo–teste por convenção (servidor/<app>/<modulo>.py ↔ servidor/<app>/testes/test_<modulo>.py; <nome>.js ↔ <nome>.test.js),
# wrapper scripts/phati-executor-* ↔ .claude/hooks/<nome>.test.js + phati-executor-caminhos.test.js, spec de navegador alterado
# vai ao Playwright como alvo, e `npm run tipos` e `npm run complexidade` rodam quando há Python alterado.
# Sem par ou sem mapa para um arquivo de código (migração, apps.py, __init__, manage, wsgi, asgi, template), recusa (exit 2) e manda ao CI: nunca passa com zero testes.
# Só roda local; no CI (CI=true) a suíte completa é o que vale, e este comando não é o aceite.
set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

BASE="${PHATI_BASE:-origin/dev}"

# Lista o que mudou: diff contra a base (inclui o não commitado) mais arquivo novo ainda sem git add.
alterados() {
  { git -C "$RAIZ" diff --name-only "$BASE" && git -C "$RAIZ" ls-files --others --exclude-standard; } | sort -u
}

# Par de um arquivo de código, ou vazio se não há par (e então o arquivo é não mapeável). A regra é a do pré-commit
# (`parEsperado` em .githooks/verificar-par-teste.js), sem cópia: aninhado usa a pasta de testes do app, módulo na raiz
# de servidor/ usa servidor/projeto/testes/. O par só conta se existe no disco.
par_de() {
  local arquivo="$1" esperado
  esperado="$(node -e 'const { parEsperado } = require(process.argv[1]); const p = parEsperado(process.argv[2]); if (p) process.stdout.write(p)' "$RAIZ/.githooks/verificar-par-teste.js" "$arquivo")"
  if [[ -n "$esperado" && -f "$RAIZ/$esperado" ]]; then
    printf '%s\n' "$esperado"
  fi
  return 0
}

if ! mudancas="$(alterados)"; then
  echo "git não leu as alterações contra $BASE: não há escopo para testar; rode no CI" >&2
  exit 2
fi
if [[ -z "$mudancas" ]]; then
  echo "nenhum arquivo alterado contra $BASE: nada a testar localmente"
  exit 0
fi

py=(); js=(); spec=(); sem_par=(); codigo=0
while IFS= read -r arq; do
  [[ -z "$arq" ]] && continue
  case "$arq" in
    *.md | docs/* | .agents/* | .specify/* | sessoes/* | specs/*) continue ;;
    navegador/*.spec.js) spec+=("$arq"); codigo=1; continue ;;
    */testes/test_*.py) py+=("${arq#servidor/}"); codigo=1; continue ;;
    # Scripts shell do próprio harness: o par é scripts/turbo.test.js, que roda o plano e a
    # execução de cada um em repositório fixture.
    scripts/turbo/*.sh)
      codigo=1
      [[ -f "$RAIZ/scripts/turbo.test.js" ]] && js+=("scripts/turbo.test.js")
      continue ;;
    *.test.js) js+=("$arq"); codigo=1; continue ;;
    # Wrappers de executor não têm extensão: o teste é o irmão pelo nome, mais o de caminhos,
    # que cobre os três wrappers (barreira do E050). Fonte versionada em scripts/.
    scripts/phati-executor-*)
      codigo=1
      nome="${arq#scripts/}"
      for par in ".claude/hooks/$nome.test.js" .claude/hooks/phati-executor-caminhos.test.js; do
        [[ -f "$RAIZ/$par" ]] || continue
        [[ " ${js[*]} " == *" $par "* ]] || js+=("$par")
      done
      continue ;;
    # Sem par e sem mapa seguro: migração e apps.py não têm teste 1:1 (46 migrações em servidor/*/migrations/, e os
    # testes de migração cobrem regras, não um arquivo cada). Recusa e manda ao CI, em vez de passar em silêncio.
    servidor/*/__init__.py | */migrations/* | */manage.py | */apps.py | */wsgi.py | */asgi.py) codigo=1; sem_par+=("$arq"); continue ;;
    servidor/*.py | servidor/*/*.py | servidor/*/*/*.py | servidor/*/*/*/*.py)
      codigo=1
      if par="$(par_de "$arq")" && [[ -n "$par" ]]; then py+=("${par#servidor/}"); else sem_par+=("$arq"); fi
      continue ;;
    *.js)
      codigo=1
      if par="$(par_de "$arq")" && [[ -n "$par" ]]; then js+=("$par"); else sem_par+=("$arq"); fi
      continue ;;
    *)
      # Template, CSS e outros arquivos de tela não têm grafo que o Playwright enxergue: recusa.
      codigo=1
      sem_par+=("$arq")
      ;;
  esac
done <<<"$mudancas"

# Sem duplicata: o mesmo teste entra pelo próprio diff e pelo par do arquivo alterado. mapfile
# preserva a linha inteira; atribuição sem aspas (`x=($(...))`) quebrava caminho com espaço em
# vários alvos e mandava o pedaço solto ao pytest/node.
mapfile -t py < <(printf '%s\n' "${py[@]}" | awk 'NF && !visto[$0]++')
mapfile -t js < <(printf '%s\n' "${js[@]}" | awk 'NF && !visto[$0]++')

if (( ${#sem_par[@]} > 0 )); then
  echo "sem par ou mapa para: ${sem_par[*]}" >&2
  echo "não há escopo seguro local: rode a suíte no CI da PR (aceite final)" >&2
  exit 2
fi
if (( codigo == 0 )); then
  echo "só documentação alterada contra $BASE: nada de código a testar localmente"
  exit 0
fi

# Pausa do gate de complexidade (complexidade.js, `pausaDe`): com a chave, o teste dele sai da lista node, como no testes:node.
# Antes do plano e do retorno antecipado, para o plano mostrar o escopo real que rodaria.
if node -e 'const { pausaDe } = require(process.argv[1]); process.exit(pausaDe(process.argv[2]) ? 0 : 1)' "$RAIZ/scripts/turbo/complexidade.js" "$RAIZ" && (( ${#js[@]} > 0 )); then
  mantidos=()
  for arq in "${js[@]}"; do
    [[ "$arq" == scripts/turbo/complexidade.test.js ]] || mantidos+=("$arq")
  done
  js=()
  if (( ${#mantidos[@]} > 0 )); then js=("${mantidos[@]}"); fi
fi

# Plano sem execução (PHATI_AFETADOS_PLANO=1): mostra o escopo que rodaria, para conferir o mapa.
if [[ "${PHATI_AFETADOS_PLANO:-0}" == 1 ]]; then
  printf 'pytest: %s\n' "${py[*]:-}"
  printf 'node: %s\n' "${js[*]:-}"
  printf 'navegador: %s\n' "${spec[*]:-}"
  printf 'tipos: %s\n' "$(printf '%s\n' "$mudancas" | grep -q '\.py$' && echo sim || echo nao)"
  exit 0
fi

# Ordem: pytest pareado, node pareado, navegador só dos specs alterados, tipos quando há Python.
status=0
if (( ${#py[@]} > 0 )); then
  PHATI_TESTES_LOCAL=1 bash "$RAIZ/scripts/turbo/testes-python.sh" "${py[@]}" || status=$?
fi
if (( ${#js[@]} > 0 )); then
  (cd "$RAIZ" && node --test "${js[@]}") || status=$?
fi
if (( ${#spec[@]} > 0 )); then
  # Os specs alterados vão como alvo: a trava (trava-suite.js) libera arquivo e nega a suíte inteira.
  bash "$RAIZ/scripts/turbo/testes-navegador.sh" "${spec[@]}" || status=$?
fi
if printf '%s\n' "$mudancas" | grep -q '\.py$'; then
  (cd "$RAIZ" && npm run tipos) || status=$?
  # Teto de complexidade cognitiva (15) do Python alterado contra a base (AGENTS.md §Testes); fora do Turborepo porque o resultado depende da base.
  (cd "$RAIZ" && npm run complexidade) || status=$?
fi
exit "$status"
