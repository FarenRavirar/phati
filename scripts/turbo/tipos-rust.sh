#!/usr/bin/env bash
# cargo check do workspace Rust (crates/*, todos os alvos). Chamado pelo tipos.sh; sem argumentos.
# Cargo: PHATI_CARGO (caminho explícito), senão o `cargo` do PATH, senão ~/.cargo/bin/cargo (rustup). Sem cargo, falha com erro.
set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

# PHATI_TIPOS_RUST=0 só no CI, no job sem toolchain Rust (testes-parte): o job rust cobre o cargo check. Só o valor 0 pula;
# antes da busca do cargo, para o job sem cargo não falhar com rc 2.
if [[ "${PHATI_TIPOS_RUST:-}" == 0 ]]; then
  echo "tipos-rust: pulado por PHATI_TIPOS_RUST=0 (o job rust cobre)"
  exit 0
fi

if [[ -n "${PHATI_CARGO:-}" ]]; then
  cargo="$PHATI_CARGO"
elif command -v cargo >/dev/null 2>&1; then
  cargo="$(command -v cargo)"
elif [[ -x "$HOME/.cargo/bin/cargo" ]]; then
  cargo="$HOME/.cargo/bin/cargo"
else
  echo "tipos-rust: cargo não encontrado (PATH, ~/.cargo/bin e PHATI_CARGO). Instale a toolchain pelo rustup (rust-toolchain.toml)." >&2
  exit 2
fi
if [[ ! -x "$cargo" ]]; then
  echo "tipos-rust: PHATI_CARGO não é executável: $cargo" >&2
  exit 2
fi

cd "$RAIZ"
exec "$cargo" check --workspace --all-targets
