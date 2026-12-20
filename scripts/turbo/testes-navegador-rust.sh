#!/usr/bin/env bash
# Sobe/reusa a pilha Rust separada e roda somente specs Rust.
# PHATI_RUST_MANTER_PILHA=1 mantém a pilha que este script subir para o próximo ciclo.
set -euo pipefail
export PATH="$PATH:/home/ubuntu/.cargo/bin"
export RUSTC_WRAPPER="${RUSTC_WRAPPER:-sccache}"
if [[ "$#" -eq 0 ]]; then
  printf '%s\n' 'exija ao menos um alvo navegador/rust-*.spec.js' >&2
  exit 2
fi
for alvo in "$@"; do
  if ! [[ "$alvo" =~ ^navegador/rust-.*\.spec\.js$ ]]; then
    printf '%s\n' "alvo inválido: $alvo" >&2
    exit 2
  fi
done
raiz="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# Barreira comum de suíte: todo ponto de entrada testes-*.sh chama a trava antes de preparar a pilha.
node "$raiz/scripts/turbo/trava-suite.js" --checar -- "$@"
# Pilha fixa (30001/55499) e reuso opcional entre ciclos: uma trava estrutural serializa o ciclo inteiro, inclusive criação,
# reuso, testes e limpeza, para duas execuções concorrentes não compartilharem projeto/portas nem se derrubarem.
trava="${TMPDIR:-/tmp}/phati-testes-navegador-rust.lock"
exec {TRAVA_FD}>"$trava"
flock -x "$TRAVA_FD"
# Segredos sintéticos nunca impressos: a pilha Rust exige todos por interpolação (sem literal no compose).
export PHATI_BANCO_SUPER_SENHA="$(openssl rand -hex 16)"
export PHATI_BANCO_DONO_SENHA="$(openssl rand -hex 16)"
export PHATI_BANCO_APP_SENHA="$(openssl rand -hex 16)"
export PHATI_BANCO_REPLICADOR_SENHA="$(openssl rand -hex 16)"
export PHATI_BANCO_PGB_SENHA="$(openssl rand -hex 16)"
compose=(docker compose -p phati020-rust -f "$raiz/infra/rust/compose.dev.yaml")
manter_pilha="${PHATI_RUST_MANTER_PILHA:-0}"
subiu_pilha=0
limpar() {
  if [[ "$subiu_pilha" -eq 1 && "$manter_pilha" != 1 ]]; then
    "${compose[@]}" down --remove-orphans --volumes >/dev/null 2>&1 || true
  fi
}
trap limpar EXIT INT TERM
reusar_pilha=0
if curl --fail --silent --show-error http://localhost:30001/saude >/dev/null \
  && docker inspect -f '{{.State.Running}}' phati020-rust-app-1 2>/dev/null | grep -qx true; then
  reusar_pilha=1
fi
if [[ "$reusar_pilha" -eq 1 ]]; then
  cargo build --locked -p web
else
  cargo build --locked -p banco -p web
  # Marca antes do up: se a criação falhar no meio, o trap ainda derruba o que subiu. Pilha só reutilizada não é limpa.
  subiu_pilha=1
  "${compose[@]}" up -d
fi
cargo build --locked -p ponte_mapa --target wasm32-unknown-unknown
wasm-bindgen target/wasm32-unknown-unknown/debug/ponte_mapa.wasm --target web --out-dir target/wasm32-unknown-unknown/debug
if [[ "$reusar_pilha" -eq 1 ]]; then
  "${compose[@]}" restart app
fi
for tentativa in $(seq 1 120); do
  if curl --fail --silent --show-error http://localhost:30001/saude >/dev/null; then
    break
  fi
  if ! docker inspect -f '{{.State.Running}}' phati020-rust-app-1 2>/dev/null | grep -qx true; then
    "${compose[@]}" logs --no-color app >&2
    exit 1
  fi
  if [[ "$tentativa" -eq 120 ]]; then
    "${compose[@]}" logs --no-color app >&2
    exit 1
  fi
  sleep 1
done
export PHATI_AMBIENTE=teste
export PHATI_DADOS=sinteticos
export PHATI_CHAVE_CPF=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=
export PHATI_SEGREDO_RLS=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=
export PHATI_TEST_DATABASE_URL="postgres://postgres@127.0.0.1:55499/phati_teste"
export PGPASSWORD="$PHATI_BANCO_SUPER_SENHA"
if [[ "$reusar_pilha" -eq 0 ]]; then
  "${compose[@]}" exec -T \
    -e PHATI_AMBIENTE=teste -e PHATI_DADOS=sinteticos \
    -e PHATI_CHAVE_CPF="$PHATI_CHAVE_CPF" \
    -e PHATI_SEGREDO_RLS="$PHATI_SEGREDO_RLS" \
    -e PHATI_TEST_DATABASE_URL="$PHATI_TEST_DATABASE_URL" \
    -e PGPASSWORD="$PGPASSWORD" \
    app target/debug/banco seed
fi
export PHATI_URL_NAVEGADOR=http://localhost:30001
export PHATI_ALVO_RUST=1
npx playwright test "$@"
