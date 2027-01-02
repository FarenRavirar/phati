#!/usr/bin/env bash
# Testes do que mudou contra a base (PHATI_BASE, padrão origin/dev). O escopo sai do git, sem lista de arquivos no código:
# par arquivo–teste por convenção (servidor/<app>/<modulo>.py ↔ servidor/<app>/testes/test_<modulo>.py; <nome>.js ↔ <nome>.test.js),
# spec de navegador alterado vai ao Playwright como alvo, e `npm run tipos` roda quando há arquivo Python ou Rust alterado.
# Rust (crates/<c>/, spec 019 T1.9): o crate alterado e os que dependem dele (cargo metadata) rodam nextest e doctest; clippy roda uma vez.
# `npm run tipos` roda também com .rs (cargo check).
# Front (web/, spec 020 T5.9.12): svelte-check com código ou config de web/; vitest do par `<nome>.test.ts` (ou da suíte do web/ com json);
# spec de Playwright em web/tests/ recusa (runner vem com T5.9.14).
# wrapper scripts/phati-executor-* ↔ .claude/hooks/<nome>.test.js + phati-executor-caminhos.test.js.
# Sem par ou sem mapa para um arquivo de código (migração, apps.py, __init__, manage, wsgi, asgi, template), recusa (exit 2) e manda ao CI: nunca passa com zero testes.
# Só roda local; no CI (CI=true) a suíte completa é o que vale, e este comando não é o aceite.
set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

BASE="${PHATI_BASE:-origin/dev}"
CARGO="${PHATI_CARGO:-}"
if [[ -z "$CARGO" ]]; then
  CARGO="$(command -v cargo || true)"
  [[ -n "$CARGO" ]] || CARGO="$HOME/.cargo/bin/cargo"
fi
# Arquivos que pedem a checagem de tipos (pyright do Python e cargo check do Rust).
TIPOS_RE='\.(py|rs)$|(^|/)(Cargo\.(toml|lock)|rust-toolchain\.toml|clippy\.toml|rustfmt\.toml)$'

# Pacotes do workspace alterados (pelo diretório do crate, crates/<c>) e os que dependem deles, direta ou indiretamente.
# Grafo de cargo metadata --no-deps (dependências dentro do workspace), fechado no node. Sai com o rc do cargo.
dependentes() {
  local meta
  meta="$(cd "$RAIZ" && "$CARGO" metadata --format-version 1 --no-deps)" || return 1
  printf '%s' "$meta" | node -e 'const fs = require("fs"); const path = require("path");
const dirs = process.argv.slice(1);
const pacotes = JSON.parse(fs.readFileSync(0, "utf8")).packages;
const dirDe = (p) => path.basename(path.dirname(p.manifest_path));
const todos = dirs.includes("*");
const alvo = new Set(pacotes.filter((p) => todos || dirs.includes(dirDe(p))).map((p) => p.name));
let mudou = true;
while (mudou) {
  mudou = false;
  for (const p of pacotes) {
    if (!alvo.has(p.name) && p.dependencies.some((d) => alvo.has(d.name))) { alvo.add(p.name); mudou = true; }
  }
}
// Doctest só roda em crate com alvo de biblioteca (lib, rlib, dylib, proc-macro). cdylib puro não tem: cargo sai com rc 101.
const TEM_LIB = ["lib", "rlib", "dylib", "proc-macro"];
const comLib = (p) => p.targets.some((t) => t.kind.some((k) => TEM_LIB.includes(k)));
const nomes = pacotes.filter((p) => alvo.has(p.name));
process.stdout.write([...alvo].sort().join("\n") + "\n" + nomes.filter(comLib).map((p) => "lib:" + p.name).join("\n") + (nomes.some(comLib) ? "\n" : ""));' "$@"
}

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

py=(); js=(); spec=(); navegador_rust=(); crates=(); rust=(); libs=(); sem_par=(); codigo=0
web_vitest=(); front_tipos=0; web_todos=0
while IFS= read -r arq; do
  [[ -z "$arq" ]] && continue
  case "$arq" in
    *.md | docs/* | .agents/* | .specify/* | sessoes/* | specs/*) continue ;;
    # Front SvelteKit (web/, T5.9.12): svelte-check roda com qualquer código ou config de web/; vitest roda o par do arquivo
    # (`<nome>.test.ts`, regra de parEsperado) ou, para config/json, a suíte do web/. Spec do Playwright em web/tests/ ainda
    # não tem runner local (vem com T5.9.14): recusa em vez de passar em silêncio.
    # .gitignore do web/ só lista o que o git ignora: não é código nem muda o build, então não exige teste.
    web/.gitignore) continue ;;
    # app.html é a casca do build: o kit grava nela a CSP (meta) que o teste de CSP do build confere (web/tests/csp.test.ts).
    web/src/app.html) codigo=1; front_tipos=1; web_vitest+=("web/tests/csp.test.ts"); continue ;;
    web/tests/*.spec.ts) codigo=1; sem_par+=("$arq"); continue ;;
    web/*.test.ts) codigo=1; front_tipos=1; web_vitest+=("$arq"); continue ;;
    web/*.json) codigo=1; front_tipos=1; web_todos=1; continue ;;
    web/*.svelte | web/*.ts | web/*.js)
      codigo=1; front_tipos=1
      if par="$(par_de "$arq")" && [[ -n "$par" ]]; then web_vitest+=("$par"); else sem_par+=("$arq"); fi
      continue ;;
    # Spec Rust (navegador/rust-*.spec.js) vai ao harness da pilha Rust; o runner Django recusa esse nome (rc 2).
    navegador/rust-*.spec.js) navegador_rust+=("$arq"); codigo=1; continue ;;
    # Seed do spec rust-convites (dado sintético, semeado antes do spec pelo testes-navegador-rust.sh): mapa para o spec que o usa.
    navegador/rust-convites-seed.sql) codigo=1; navegador_rust+=("navegador/rust-convites.spec.js"); continue ;;
    # Seed do spec rust-empresa-nova (dado sintético da conta de plataforma), mesmo molde do rust-convites.
    navegador/rust-empresa-nova-seed.sql) codigo=1; navegador_rust+=("navegador/rust-empresa-nova.spec.js"); continue ;;
    navegador/*.spec.js) spec+=("$arq"); codigo=1; continue ;;
    # Rust: `.rs` dentro de crates/<c>/ tem par pelo critério do pré-commit (CLI --rs-tem-par de verificar-par-teste.js):
    # #[cfg(test)] fora de comentário no próprio arquivo, ou um .rs em tests/ do crate. Um teste em tests/ já é o teste.
    # Arquivo removido não tem conteúdo a ler: o crate entra no escopo mesmo assim.
    crates/*.rs)
      codigo=1
      c="${arq#crates/}"; c="${c%%/*}"
      if [[ ! -f "$RAIZ/$arq" ]]; then crates+=("$c"); continue; fi
      if [[ "$arq" == crates/*/tests/*.rs ]] || (cd "$RAIZ" && node .githooks/verificar-par-teste.js --rs-tem-par "$arq"); then
        crates+=("$c")
      else
        sem_par+=("$arq")
      fi
      continue ;;
    */testes/test_*.py) py+=("${arq#servidor/}"); codigo=1; continue ;;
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
    .claude/settings.json)
      codigo=1
      faltou=0
      for par in .claude/hooks/adaptador-hermes.test.js .claude/hooks/analise-antes-gate.test.js .claude/hooks/autorizacao-gate.test.js .claude/hooks/pstack-gate.test.js .claude/hooks/regra-negada-explicada.test.js; do
        if [[ -f "$RAIZ/$par" ]]; then
          js+=("$par")
        else
          faltou=1
        fi
      done
      if [[ "$faltou" == 1 ]]; then sem_par+=("$arq"); fi
      continue ;;
    .github/workflows/ci.yml)
      codigo=1
      faltou=0
      for par in scripts/ci-cache.test.js scripts/ci-listas-particao.test.js scripts/escopo-ci.test.js \
        scripts/turbo/ci-limites.test.js scripts/turbo/ci-navegador.test.js scripts/turbo/ci-rust.test.js \
        servidor/projeto/testes/test_ci_portas.py; do
        if [[ "$par" == servidor/* ]]; then
          if [[ -f "$RAIZ/$par" ]]; then py+=("${par#servidor/}"); else faltou=1; fi
        elif [[ -f "$RAIZ/$par" ]]; then
          js+=("$par")
        else
          faltou=1
        fi
      done
      if [[ "$faltou" == 1 ]]; then sem_par+=("$arq"); fi
      continue ;;
    .github/dependabot.yml)
      codigo=1
      faltou=0
      for par in scripts/varredura-seguranca.test.js scripts/escopo-ci.test.js; do
        if [[ -f "$RAIZ/$par" ]]; then
          js+=("$par")
        else
          faltou=1
        fi
      done
      if [[ "$faltou" == 1 ]]; then sem_par+=("$arq"); fi
      continue ;;
    .github/workflows/codeql.yml)
      codigo=1
      faltou=0
      for par in scripts/codeql-ligacao.test.js scripts/varredura-seguranca.test.js scripts/escopo-ci.test.js; do
        if [[ -f "$RAIZ/$par" ]]; then
          js+=("$par")
        else
          faltou=1
        fi
      done
      if [[ "$faltou" == 1 ]]; then sem_par+=("$arq"); fi
      continue ;;
    scripts/codex-hooks.json)
      codigo=1
      if [[ -f "$RAIZ/.claude/hooks/codex-userpromptsubmit.test.js" ]]; then
        js+=(".claude/hooks/codex-userpromptsubmit.test.js")
      else
        sem_par+=("$arq")
      fi
      continue ;;
    .gitignore | package.json | turbo.json | .sonarcloud.properties)
      codigo=1
      [[ -f "$RAIZ/scripts/turbo.test.js" ]] && js+=("scripts/turbo.test.js")
      continue ;;
    *.test.js)
      codigo=1
      if [[ -f "$RAIZ/$arq" ]]; then
        js+=("$arq")
      else
        sem_par+=("$arq")
      fi
      continue ;;
    servidor/banco/papeis.sql)
      codigo=1
      if [[ -f "$RAIZ/servidor/projeto/testes/test_papeis_banco.py" ]]; then
        py+=("projeto/testes/test_papeis_banco.py")
      else
        sem_par+=("$arq")
      fi
      continue ;;
    # Sem par e sem mapa seguro: migração e apps.py não têm teste 1:1 (46 migrações em servidor/*/migrations/, e os
    # testes de migração cobrem regras, não um arquivo cada). Recusa e manda ao CI, em vez de passar em silêncio.
    crates/*/migrations/*.sql | crates/*/seed/*.sql)
      codigo=1
      c="${arq#crates/}"; crates+=("${c%%/*}")
      continue ;;
    infra/rust/pgbouncer.ini)
      codigo=1
      crates+=("banco")
      continue ;;
    */migrations/* | */manage.py | */apps.py | */wsgi.py | */asgi.py | servidor/*/__init__.py) codigo=1; sem_par+=("$arq"); continue ;;
    servidor/*.py | servidor/*/*.py | servidor/*/*/*.py | servidor/*/*/*/*.py)
      codigo=1
      if par="$(par_de "$arq")" && [[ -n "$par" ]]; then py+=("${par#servidor/}"); else sem_par+=("$arq"); fi
      continue ;;
    *.js)
      codigo=1
      if par="$(par_de "$arq")" && [[ -n "$par" ]]; then js+=("$par"); else sem_par+=("$arq"); fi
      continue ;;
    # Raiz do workspace Rust (Cargo.toml, lock, toolchain, lints e configs de cadeia): afetam todo o workspace, então todos os pacotes.
    Cargo.toml | Cargo.lock | rust-toolchain.toml | clippy.toml | rustfmt.toml | deny.toml | ferramentas-rust.toml | .cargo/audit.toml)
      codigo=1; crates+=("*")
      [[ "$arq" == ferramentas-rust.toml ]] && js+=("scripts/turbo/ci-rust.test.js")
      continue ;;
    crates/*/Cargo.toml)
      codigo=1; c="${arq#crates/}"; crates+=("${c%%/*}")
      continue ;;
    # Dado embutido no crate pelo include_str! (lista de senhas comuns do web): o teste do próprio crate o cobre.
    crates/*/src/*.txt)
      codigo=1; c="${arq#crates/}"; crates+=("${c%%/*}")
      continue ;;
    # tipos.sh chama tipos-rust.sh (spec 019 T1.7): o teste dele e o do Turborepo rodam quando o tipos.sh muda.
    scripts/turbo/tipos.sh)
      codigo=1; js+=("scripts/turbo/tipos-rust.test.js" "scripts/turbo.test.js"); continue ;;
    # Script de scripts/turbo/ usa teste irmão; sem irmão, usa o teste da raiz só se ele citar o script.
    scripts/turbo/*.sh)
      codigo=1
      if [[ -f "$RAIZ/${arq%.sh}.test.js" ]]; then
        js+=("${arq%.sh}.test.js")
      elif [[ -f "$RAIZ/scripts/turbo.test.js" ]] && grep -Fq -- "$arq" "$RAIZ/scripts/turbo.test.js"; then
        js+=("scripts/turbo.test.js")
      else
        sem_par+=("$arq")
      fi
      continue ;;
    # Scripts de implantação: além de implantacao.test.js, banco-ativo-destino.test.js executa implantar/backup/restaurar
    # e implantar-comando-forcado.test.js executa implantar.
    scripts/implantar.sh | scripts/backup.sh | scripts/restaurar.sh)
      codigo=1
      faltou=0
      for par in scripts/implantacao.test.js scripts/banco-ativo-destino.test.js scripts/implantar-comando-forcado.test.js scripts/ensaio-restauracao.test.js; do
        if [[ -f "$RAIZ/$par" ]]; then js+=("$par"); else faltou=1; fi
      done
      if [[ "$faltou" == 1 ]]; then sem_par+=("$arq"); fi
      continue ;;
    scripts/smoke-implantacao.sh | scripts/guardar-implantacao.sh)
      codigo=1
      if [[ -f "$RAIZ/scripts/implantacao.test.js" ]]; then js+=("scripts/implantacao.test.js"); else sem_par+=("$arq"); fi
      continue ;;
    # Ensaio da restauração da pilha Rust (spec 020 T8.2a): teste próprio, que roda o script com um dublê do Docker.
    scripts/ensaio-restauracao.sh)
      codigo=1
      if [[ -f "$RAIZ/scripts/ensaio-restauracao.test.js" ]]; then js+=("scripts/ensaio-restauracao.test.js"); else sem_par+=("$arq"); fi
      continue ;;
    # estado-implantacao.sh tem teste próprio (estado-implantacao.test.js), que o executa.
    scripts/estado-implantacao.sh)
      codigo=1
      if [[ -f "$RAIZ/scripts/estado-implantacao.test.js" ]]; then js+=("scripts/estado-implantacao.test.js"); else sem_par+=("$arq"); fi
      continue ;;
    # Infra da pilha Rust (spec 020 T5.1): o compose/pilha/exemplo são cobertos pelo teste estático e pelo teste de
    # implantação (a pilha.conf é lida pelos scripts); o nginx.conf tem o teste próprio.
    infra/rust/*)
      codigo=1
      faltou=0
      if [[ -f "$RAIZ/scripts/infra-rust.test.js" ]]; then js+=("scripts/infra-rust.test.js"); else faltou=1; fi
      if [[ -f "$RAIZ/scripts/implantacao.test.js" ]]; then js+=("scripts/implantacao.test.js"); else faltou=1; fi
      if [[ "$arq" == infra/rust/nginx/* ]]; then
        if [[ -f "$RAIZ/scripts/nginx-rust.test.js" ]]; then js+=("scripts/nginx-rust.test.js"); else faltou=1; fi
      fi
      if [[ "$faltou" == 1 ]]; then sem_par+=("$arq"); fi
      continue ;;
    # Workflow de deploy da pilha Rust: o texto é conferido pelo teste de implantação (como o implantar.yml).
    .github/workflows/implantar-rust.yml)
      codigo=1
      if [[ -f "$RAIZ/scripts/implantacao.test.js" ]]; then js+=("scripts/implantacao.test.js"); else sem_par+=("$arq"); fi
      continue ;;
    # Workflow da revisão automática de PR: teto de turnos/timeout e log conferidos pelo teste próprio.
    .github/workflows/pr-code-review.yml)
      codigo=1
      if [[ -f "$RAIZ/scripts/revisao-pr-workflow.test.js" ]]; then js+=("scripts/revisao-pr-workflow.test.js"); else sem_par+=("$arq"); fi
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

# Rust: pacotes alterados e dependentes. Crate sem pacote no workspace recusa (não há o que testar com cargo).
if (( ${#crates[@]} > 0 )); then
  if ! pacotes_txt="$(dependentes "${crates[@]}")"; then
    echo "cargo metadata falhou: não há escopo Rust seguro local; rode no CI da PR" >&2
    exit 2
  fi
  escopo_todos=0
  for crate in "${crates[@]}"; do
    [[ "$crate" == "*" ]] && escopo_todos=1
  done
  for crate in "${crates[@]}"; do
    if [[ "$crate" != "*" ]] && ! grep -Fxq "$crate" <<<"$pacotes_txt"; then
      # Crate apagado (diretório sumiu) com a raiz do Cargo alterada: os pacotes que sobram já entram por "*", e o apagado não tem o que testar.
      if [[ "$escopo_todos" == 1 && ! -d "$RAIZ/crates/$crate" ]]; then continue; fi
      echo "crate alterado sem pacote no workspace: $crate" >&2
      exit 2
    fi
  done
  while IFS= read -r linha; do
    case "$linha" in
      "") ;;
      lib:*) libs+=("${linha#lib:}") ;;
      *) rust+=("$linha") ;;
    esac
  done <<<"$pacotes_txt"
  if (( ${#rust[@]} == 0 )); then
    echo "crate alterado sem pacote no workspace: ${crates[*]}" >&2
    exit 2
  fi
fi

# Um teste de script aparece uma vez só, mesmo com vários scripts alterados.
if (( ${#js[@]} > 0 )); then
  mapfile -t js < <(printf '%s\n' "${js[@]}" | sort -u)
fi

# Plano sem execução (PHATI_AFETADOS_PLANO=1): mostra o escopo que rodaria, para conferir o mapa.
if [[ "${PHATI_AFETADOS_PLANO:-0}" == 1 ]]; then
  printf 'pytest: %s\n' "${py[*]:-}"
  printf 'node: %s\n' "${js[*]:-}"
  printf 'navegador: %s\n' "${spec[*]:-}"
  printf 'navegador rust: %s\n' "${navegador_rust[*]:-}"
  printf 'rust: %s\n' "${rust[*]:-}"
  printf 'web: %s\n' "${web_vitest[*]:-}"
  printf 'web suíte: %s\n' "$([[ $web_todos == 1 ]] && echo sim || echo nao)"
  printf 'svelte-check: %s\n' "$([[ $front_tipos == 1 ]] && echo sim || echo nao)"
  printf 'tipos: %s\n' "$(printf '%s\n' "$mudancas" | grep -qE "$TIPOS_RE" && echo sim || echo nao)"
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
# Specs Rust sobem a pilha Rust separada (testes-navegador-rust.sh), que é o único runner que os admite.
if (( ${#navegador_rust[@]} > 0 )); then
  bash "$RAIZ/scripts/turbo/testes-navegador-rust.sh" "${navegador_rust[@]}" || status=$?
fi
# Front (web/): svelte-check do projeto, e vitest só dos pares alterados (ou da suíte do web/ quando muda config ou json).
if (( front_tipos == 1 )); then
  (cd "$RAIZ/web" && ./node_modules/.bin/svelte-check --tsconfig ./tsconfig.json) || status=$?
fi
if (( web_todos == 1 )); then
  (cd "$RAIZ/web" && ./node_modules/.bin/vitest run) || status=$?
elif (( ${#web_vitest[@]} > 0 )); then
  (cd "$RAIZ/web" && ./node_modules/.bin/vitest run "${web_vitest[@]#web/}") || status=$?
fi
# Rust: nextest e doctest de cada pacote alterado ou dependente; clippy do workspace, com -D warnings, uma vez.
if (( ${#rust[@]} > 0 )); then
  for pacote in "${rust[@]}"; do
    (cd "$RAIZ" && "$CARGO" nextest run -p "$pacote") || status=$?
    if [[ " ${libs[*]} " == *" $pacote "* ]]; then
      (cd "$RAIZ" && "$CARGO" test --doc -p "$pacote") || status=$?
    fi
  done
  (cd "$RAIZ" && "$CARGO" clippy --all-targets -- -D warnings) || status=$?
fi
if printf '%s\n' "$mudancas" | grep -qE "$TIPOS_RE"; then
  (cd "$RAIZ" && npm run tipos) || status=$?
fi
exit "$status"
