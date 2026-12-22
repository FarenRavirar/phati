#!/usr/bin/env bash
# Shell dos passos cargo do job `rust` do CI (ci.yml): cada passo roda com `docker exec` num contêiner único do job, criado
# na primeira chamada a partir da imagem de build de produção (estágio `construcao` de infra/rust/Dockerfile). Assim
# libgdal-dev, componentes do rustup e `cargo install` feitos num passo valem nos seguintes. A rede é a do host (postgis e
# PgBouncer ficam em 127.0.0.1). A referência da imagem vem só do Dockerfile. Uso no ci.yml:
#   passos: `shell: bash scripts/ci-rust-imagem.sh {0}`; último passo (if: always()): `bash scripts/ci-rust-imagem.sh --encerrar`.
# O cache do cargo do host (registry e git) entra no CARGO_HOME da imagem; os bins do taiki-e entram em /opt/ferramentas.
# Ao fim de cada passo, o contêiner (root) devolve a posse dos caminhos ao usuário do runner, com o rc do roteiro preservado;
# falha do chown não muda o rc.
set -euo pipefail

raiz="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
imagem="$(sed -n 's/^FROM \(rust:[^ ]*\) AS construcao$/\1/p' "$raiz/infra/rust/Dockerfile")"
if [ -z "$imagem" ]; then
  echo "ci-rust-imagem: sem a imagem do estágio construcao em infra/rust/Dockerfile" >&2
  exit 1
fi

# Um contêiner por execução e job (o mesmo nome em todos os passos; o de encerrar acha o mesmo).
nome="phati-ci-rust-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-0}-${GITHUB_JOB:-rust}"

if [ "${1:-}" = "--encerrar" ]; then
  if docker inspect "$nome" >/dev/null 2>&1; then
    docker rm -f "$nome" >/dev/null
  fi
  exit 0
fi

roteiro="${1:?uso: ci-rust-imagem.sh <roteiro> | --encerrar}"
espaco="${GITHUB_WORKSPACE:-$PWD}"
cargo_host="${CARGO_HOME:-$HOME/.cargo}"
pasta_roteiro="$(dirname "$roteiro")"
# Pasta montada no contêiner: a temporária do runner, onde ficam os roteiros de todos os passos do job.
pasta_temporaria="${RUNNER_TEMP:-$pasta_roteiro}"
# CARGO_HOME da imagem oficial rust:* é /usr/local/cargo.
cargo_imagem=/usr/local/cargo

# Montagens e PATH só valem na criação do contêiner (primeiro passo do job).
montagens=(
  -v "$espaco:$espaco"
  -v "$pasta_temporaria:$pasta_temporaria"
)
posse=("$espaco")
# registry e git podem não existir antes do primeiro restauro do cache: a pasta é criada no host para o cache restaurado
# entrar no contêiner, sem depender da ordem dos passos.
for pasta in registry git; do
  mkdir -p "$cargo_host/$pasta"
  montagens+=(-v "$cargo_host/$pasta:$cargo_imagem/$pasta")
  posse+=("$cargo_imagem/$pasta")
done
if [ -d "$cargo_host/bin" ]; then
  montagens+=(-v "$cargo_host/bin:/opt/ferramentas:ro")
fi

if ! docker inspect "$nome" >/dev/null 2>&1; then
  docker run -d --name "$nome" --network host "${montagens[@]}" -w "$espaco" \
    -e GIT_CONFIG_COUNT=1 -e GIT_CONFIG_KEY_0=safe.directory -e 'GIT_CONFIG_VALUE_0=*' \
    -e PATH=$cargo_imagem/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/opt/ferramentas \
    "$imagem" sleep infinity >/dev/null
fi

# Variáveis do ambiente do passo (segredos sintéticos de teste, URLs do banco), por nome, em cada passo.
envs=()
while IFS= read -r -d '' linha; do
  variavel="${linha%%=*}"
  case "$variavel" in
    PATH|HOME|CARGO_HOME|RUSTUP_HOME|PWD|OLDPWD|SHLVL|_|HOSTNAME|GIT_CONFIG_*) continue ;;
  esac
  if [[ "$variavel" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
    envs+=(-e "$variavel")
  fi
done < <(env -0)

# Dentro do contêiner: roda o roteiro, devolve a posse dos caminhos ao usuário do runner e sai com o rc do roteiro.
script_contenor='r="$1"; u="$2"; g="$3"; shift 3; bash --noprofile --norc -eo pipefail "$r"; rc=$?; chown -R "$u:$g" "$@" 2>/dev/null || true; exit $rc'
exec docker exec -w "$PWD" "${envs[@]}" "$nome" bash -c "$script_contenor" ci-rust-imagem "$roteiro" "$(id -u)" "$(id -g)" "${posse[@]}"
