#!/usr/bin/env bash
# Cobertura das linhas alteradas do Rust (spec 019, T1.8; D076 do Python). Mesmo piso e mesmo diff-cover do Python:
# cargo-llvm-cov grava LCOV, e o diff-cover (o do lock do servidor, em .venv da raiz) confere as linhas alteradas
# contra a base com --fail-under=90, igual ao job testes-parte/agregador do ci.yml. Sem segundo mecanismo de piso.
# Uso: cobertura-rust.sh [caminho do LCOV]. Base: PHATI_BASE (padrão origin/dev). Cargo: PHATI_CARGO (padrão cargo do PATH).
# PHATI_LCOV_RUST: LCOV já gerado (o job rust do CI passa lcov-rust.info); com ele o script não roda o llvm-cov de novo.
# diff-cover: PHATI_DIFF_COVER, senão .venv/bin/diff-cover da raiz, senão diff-cover do PATH.
set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

BASE="${PHATI_BASE:-origin/dev}"
PISO=90
LCOV="${1:-$RAIZ/target/cobertura-rust/lcov.info}"
LCOV_PRONTO="${PHATI_LCOV_RUST:-}"
CARGO="${PHATI_CARGO:-cargo}"
if [[ "$LCOV" != /* ]]; then
  LCOV="$PWD/$LCOV"
fi

if [[ -n "$LCOV_PRONTO" ]]; then
  if [[ "$LCOV_PRONTO" != /* ]]; then
    LCOV_PRONTO="$PWD/$LCOV_PRONTO"
  fi
  if [[ ! -f "$LCOV_PRONTO" ]]; then
    echo "cobertura-rust: PHATI_LCOV_RUST aponta para arquivo inexistente: $LCOV_PRONTO. Gere o LCOV antes (cargo llvm-cov nextest --lcov)." >&2
    exit 2
  fi
  LCOV="$LCOV_PRONTO"
elif ! command -v "$CARGO" >/dev/null 2>&1; then
  echo "cobertura-rust: cargo não encontrado ($CARGO). Instale a toolchain pelo rustup (rust-toolchain.toml)." >&2
  exit 2
fi
if [[ -n "${PHATI_DIFF_COVER:-}" ]]; then
  diff_cover="$PHATI_DIFF_COVER"
elif [[ -x "$RAIZ/.venv/bin/diff-cover" ]]; then
  diff_cover="$RAIZ/.venv/bin/diff-cover"
elif command -v diff-cover >/dev/null 2>&1; then
  diff_cover="$(command -v diff-cover)"
else
  echo "cobertura-rust: diff-cover não encontrado (PHATI_DIFF_COVER, .venv/bin ou PATH). Sem ele não há piso: rode no CI." >&2
  exit 2
fi
if [[ ! -x "$diff_cover" ]]; then
  echo "cobertura-rust: diff-cover não executável: $diff_cover" >&2
  exit 2
fi

if [[ -z "$LCOV_PRONTO" ]]; then
  mkdir -p "$(dirname "$LCOV")"
  (cd "$RAIZ" && "$CARGO" llvm-cov nextest --workspace --lcov --output-path "$LCOV")
fi
(cd "$RAIZ" && "$diff_cover" "$LCOV" --compare-branch="$BASE" --fail-under="$PISO")
