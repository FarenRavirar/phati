#!/usr/bin/env bash
# Pré-constrói as imagens do runner de testes e do banco descartável com cache de camadas (type=gha) e as carrega com a
# MESMA tag que o lib.sh calcula (hash_do_contexto), para o garantir_imagem achar a imagem local e não construir de novo.
# Só para o CI: depende do buildx com driver docker-container (docker/setup-buildx-action). Não altera o lib.sh.
# ignore-error=true no cache-to: falha na EXPORTAÇÃO do cache (gha) não derruba os testes; erro de construção continua
# propagando (set -e). Doc do buildx, backend gha, opção ignore-error (padrão false): https://docs.docker.com/build/cache/backends/gha/
set -euo pipefail

RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# Sourcing só define funções e exporta variáveis; hash_do_contexto é a fonte única da tag.
source "$RAIZ/scripts/turbo/lib.sh"

construir() {
  local escopo="$1" tag="$2" contexto="$3"
  echo "[ci-cache-imagens] construindo $tag (escopo de cache: $escopo)" >&2
  docker buildx build \
    --load \
    --cache-from "type=gha,scope=$escopo" \
    --cache-to "type=gha,scope=$escopo,mode=max,ignore-error=true" \
    --tag "$tag" \
    "$contexto"
}

construir banco "phati-teste-turbo-banco:$(hash_do_contexto "$RAIZ/servidor/banco")" "$RAIZ/servidor/banco"
construir pytest-runner "phati-teste-turbo-pytest-runner:$(hash_do_contexto "$RAIZ/servidor")" "$RAIZ/servidor"
