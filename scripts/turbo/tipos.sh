#!/usr/bin/env bash
# pyright autossuficiente: usa o interpretador/ferramenta do ambiente (ou o venv local), sem banco.
set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

cd "$RAIZ/servidor"
# Aponta o pyright ao interpretador que tem as dependências (venv local ou o Python do CI).
exec "$(resolver_pyright)" --pythonpath "$(resolver_python)" "$@"
