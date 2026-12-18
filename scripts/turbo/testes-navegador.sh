#!/usr/bin/env bash
# Playwright autossuficiente: sobe a pilha descartável (app, banco, PgBouncer, nginx), popula com dado sintético,
# roda a rodada comum e as duas provas à parte (fundo Google e mapa desligado), e derruba tudo.
# Segredos sintéticos são gerados na hora; nada é impresso. Tudo com prefixo `phati-teste-turbo`.
set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"
# Este runner é a rodada Django: nunca herda o alvo Rust da config do Playwright.
unset PHATI_ALVO_RUST
# Trava da suíte (AGENTS.md §Testes): sem CI, sem alvo e sem PHATI_SUITE_LOCAL=mantenedor, recusa antes de subir a pilha.
node "$RAIZ/scripts/turbo/trava-suite.js" --checar -- "$@"
# Alvo de spec (.js) vai só às rodadas que a config admite; flags e valores vão a todas, como antes.
OUTROS=(); SPECS=()
for argumento in "$@"; do
  if [[ "$argumento" == */rust-*.spec.js ]]; then
    echo "spec Rust exige o job local infra/rust; runner Django não executa: $argumento" >&2
    exit 2
  elif [[ "$argumento" == *.js ]]; then SPECS+=("$argumento"); else OUTROS+=("$argumento"); fi
done

# Specs que uma rodada admite (alvos-navegador.js lê playwright.config.js, a fonte). Prova vazia = rodada comum.
admitidos() {
  (cd "$RAIZ" && env -u PHATI_PROVA_GOOGLE -u PHATI_PROVA_MAPA_DESLIGADO -u PHATI_PROVA_ANEXOS_DESLIGADOS ${1:+"$1=1"} node "$RAIZ/scripts/turbo/alvos-navegador.js" "${SPECS[@]}")
}

# Com alvo de spec, cada rodada tem a sua lista; spec que nenhuma admite recusa antes do Docker (ausência de teste detectada).
ADM_COMUM=""; ADM_GOOGLE=""; ADM_DESLIGADO=""; ADM_ANEXOS=""
if (( ${#SPECS[@]} > 0 )); then
  ADM_COMUM="$(admitidos "")"
  ADM_GOOGLE="$(admitidos PHATI_PROVA_GOOGLE)"
  ADM_DESLIGADO="$(admitidos PHATI_PROVA_MAPA_DESLIGADO)"
  ADM_ANEXOS="$(admitidos PHATI_PROVA_ANEXOS_DESLIGADOS)"
  for spec in "${SPECS[@]}"; do
    if ! printf '%s\n%s\n%s\n%s\n' "$ADM_COMUM" "$ADM_GOOGLE" "$ADM_DESLIGADO" "$ADM_ANEXOS" | grep -Fxq -- "$spec"; then
      echo "spec de navegador que nenhuma rodada admite: $spec (rode a suíte no CI da PR)" >&2
      exit 2
    fi
  done
fi

# Rodada com alvo de spec só roda se a config admite algum; sem alvo de spec, roda como antes (suíte de CI).
rodada_ativa() {
  (( ${#SPECS[@]} == 0 )) || [[ -n "$1" ]]
}

# Identidade exclusiva por execução: dois checkouts no mesmo daemon Docker não podem compartilhar o projeto Compose,
# senão o `down -v` de um derruba a pilha do outro. O shard entra junto para manter a partição identificável.
sufixo="-$$-${RANDOM}"
if [[ -n "${PHATI_SHARD_INDICE:-}" ]]; then
  sufixo="${sufixo}-${PHATI_SHARD_INDICE}"
fi
PROJETO="phati-teste-turbo-navegador${sufixo}"
COMPOSE=(
  docker compose
  --project-name "$PROJETO"
  --project-directory "$RAIZ/servidor"
  --ansi never
  -f "$RAIZ/servidor/compose.yaml"
  -f "$RAIZ/scripts/turbo/compose.teste.yaml"
)

compose() {
  "${COMPOSE[@]}" "$@"
}

TEMP_SEGREDOS="$(mktemp -d "${TMPDIR:-/tmp}/phati-teste-turbo-segredos.XXXXXX")"
limpar() {
  local status=$?
  compose down -v --remove-orphans --timeout 20 >/dev/null 2>&1 || true
  rm -rf "$TEMP_SEGREDOS"
  exit "$status"
}
trap limpar EXIT INT TERM

export PHATI_CHAVE_SECRETA="$(segredo_hex)"
export PHATI_CHAVE_CPF="$(segredo_base64_32)"
export PHATI_SEGREDO_RLS="$(segredo_base64_32)"
export PHATI_BANCO_SUPER_SENHA="$(segredo_hex)"
export PHATI_BANCO_NOME=phati
export PHATI_BANCO_DONO_USUARIO=dono
export PHATI_BANCO_DONO_SENHA="$(segredo_hex)"
export PHATI_BANCO_APP_USUARIO=app
export PHATI_BANCO_APP_SENHA="$(segredo_hex)"
export PHATI_BANCO_REPLICADOR_SENHA="$(segredo_hex)"
export PHATI_AMBIENTE=teste
export PHATI_ARMAZENAMENTO_TESTE=memoria
export PHATI_MAPA_TESTE_ATIVO=1
export PHATI_MAPA_FUNDO_GOOGLE_ATIVO=0
export PHATI_MAPA_GOOGLE_CHAVE=
export PHATI_IMPLANTACAO=0
export PHATI_SEGREDOS_DIR="$TEMP_SEGREDOS"

porta_nginx() {
  compose port nginx 8080 | sed -n 's/^127\.0\.0\.1://p' | head -n1
}

esperar_entrar() {
  local url="http://127.0.0.1:$(porta_nginx)/entrar"
  local tentativa
  for tentativa in $(seq 1 60); do
    if curl -fsS -o /dev/null "$url"; then
      return 0
    fi
    sleep 2
  done
  echo "a pilha descartável não respondeu em /entrar" >&2
  return 1
}

# A pilha é sempre derrubada antes, para o teste começar do zero mesmo após uma execução interrompida.
compose down -v --remove-orphans --timeout 20 >/dev/null 2>&1 || true

compose up -d --build
esperar_entrar

# Dado sintético do ambiente de navegador (nunca dado de cliente).
compose run --rm --no-deps -T migracao python manage.py popular_sintetico >"$RAIZ/navegador/dados.json"

# Chromium já instalado no runner; localmente, instala só o navegador se faltar (as dependências de sistema são do CI).
if ! node -e "const {chromium}=require('@playwright/test'); process.exit(require('node:fs').existsSync(chromium.executablePath())?0:1)" >/dev/null 2>&1; then
  "$RAIZ/node_modules/.bin/playwright" install chromium
fi

rodar_playwright() {
  local url="http://127.0.0.1:$(porta_nginx)"
  local argumentos=(test)
  if [[ -n "${PHATI_SHARD:-}" ]]; then
    argumentos+=("--shard=$PHATI_SHARD")
  fi
  if [[ -n "${PHATI_SHARD_INDICE:-}" ]]; then
    argumentos+=("--output=$RAIZ/test-results/shard-$PHATI_SHARD_INDICE")
  fi
  if [[ ${#OUTROS[@]} -gt 0 ]]; then
    argumentos+=("${OUTROS[@]}")
  fi
  # $1: specs que esta rodada admite (uma linha cada); vazio sem alvo de spec.
  local spec
  while IFS= read -r spec; do
    if [[ -n "$spec" ]]; then argumentos+=("$spec"); fi
  done <<<"$1"
  ( cd "$RAIZ" && PHATI_URL_NAVEGADOR="$url" "$RAIZ/node_modules/.bin/playwright" "${argumentos[@]}" )
}

if rodada_ativa "$ADM_COMUM"; then
  rodar_playwright "$ADM_COMUM"
fi

# Fundo Google (004 Fase 3): recria o app com a flag e uma chave sintética; o dublê de rede nunca deixa sair para o Google.
# Cada rodada define todo o estado que usa: se a rodada anterior foi pulada, não herda o dela.
if rodada_ativa "$ADM_GOOGLE"; then
  export PHATI_MAPA_FUNDO_GOOGLE_ATIVO=1
  export PHATI_MAPA_GOOGLE_CHAVE=chave-sintetica-turbo
  compose up -d app_azul >/dev/null
  compose restart nginx >/dev/null
  esperar_entrar
  PHATI_PROVA_GOOGLE=1 rodar_playwright "$ADM_GOOGLE"
fi

# Mapa desligado (004 T5.3): mesmo teste de navegador com o padrão de produção.
if rodada_ativa "$ADM_DESLIGADO"; then
  export PHATI_MAPA_FUNDO_GOOGLE_ATIVO=0
  export PHATI_MAPA_GOOGLE_CHAVE=
  export PHATI_MAPA_TESTE_ATIVO=0
  compose up -d app_azul >/dev/null
  compose restart nginx >/dev/null
  esperar_entrar
  PHATI_PROVA_MAPA_DESLIGADO=1 rodar_playwright "$ADM_DESLIGADO"
fi

# Anexos desligados (016 R2, P12): sem armazenamento de teste e sem CLOUDINARY_URL, o servidor mostra o aviso; o link segue, o arquivo não tem download nem envio.
if rodada_ativa "$ADM_ANEXOS"; then
  export PHATI_MAPA_FUNDO_GOOGLE_ATIVO=0
  export PHATI_MAPA_GOOGLE_CHAVE=
  export PHATI_MAPA_TESTE_ATIVO=1
  export PHATI_ARMAZENAMENTO_TESTE=
  export CLOUDINARY_URL=
  compose up -d app_azul >/dev/null
  compose restart nginx >/dev/null
  esperar_entrar
  PHATI_PROVA_ANEXOS_DESLIGADOS=1 rodar_playwright "$ADM_ANEXOS"
fi
