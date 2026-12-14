#!/usr/bin/env bash
# Tipos autossuficientes: pyright do Python congelado (usa o interpretador/ferramenta do ambiente, ou o venv local, sem banco)
# e, depois, cargo check do workspace Rust (spec 019, R6). Um erro em qualquer dos dois faz o tipos.sh sair com o status dele.
set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

cd "$RAIZ/servidor"
if [[ -z "${PHATI_PYTHON:-}" ]]; then
  # Aponta o pyright ao interpretador que tem as dependências (venv local ou o Python do CI).
  "$(resolver_pyright)" --pythonpath "$(resolver_python)" "$@"
else
  # Com PHATI_PYTHON, o `venv` de [tool.pyright] (a .venv da raiz) vence o `--pythonpath`: medido com pyright 1.1.414 (import
  # de módulo só no PHATI_PYTHON não resolve; o da .venv resolve) e na doc de import-resolution (venv é o mecanismo 1, pythonPath o 2).
  # `--venvpath` junto de `--pythonpath` é recusado (rc=4). Por isso o config sem venv é gerado do próprio pyproject, na raiz do
  # servidor (o pyright não analisa arquivo fora da raiz do config, medido: filesAnalyzed 0) e apagado ao sair. O pyproject segue com venv.
  config="$RAIZ/servidor/.pyright-tipos-$$.json"
  trap 'rm -f "$config"' EXIT
  "$(resolver_python)" - "$RAIZ/servidor" "$config" <<'PY'
import json, os, sys, tomllib

servidor, destino = sys.argv[1], sys.argv[2]
with open(os.path.join(servidor, 'pyproject.toml'), 'rb') as arquivo:
    cfg = tomllib.load(arquivo)['tool']['pyright']
cfg.pop('venv', None)
cfg.pop('venvPath', None)
cfg['include'] = [os.path.join(servidor, p) for p in cfg.get('include', ['.'])]
cfg['exclude'] = [os.path.join(servidor, p) for p in cfg.get('exclude', [])]
with open(destino, 'w') as arquivo:
    json.dump(cfg, arquivo)
PY
  "$(resolver_pyright)" --project "$config" --pythonpath "$PHATI_PYTHON" "$@"
fi

# Tipos do Rust: workspace na raiz (crates/*), mesmo status de saída (set -e para no primeiro erro).
bash "$RAIZ/scripts/turbo/tipos-rust.sh"
