#!/usr/bin/env bash
# pytest autossuficiente: sobe um PostgreSQL 18 + PostGIS descartável e roda a suíte dentro da imagem do próprio
# servidor (GDAL/GEOS/PROJ do sistema, venv e CLIs do pacote offline), com o repositório montado. Segredos sintéticos
# são gerados na hora; nada é impresso. O Docker fica disponível para os testes marcados `docker` (compose e nginx).
set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"
# Trava da suíte (AGENTS.md §Testes): sem CI, sem alvo e sem PHATI_SUITE_LOCAL=mantenedor, recusa antes de subir o banco.
node "$RAIZ/scripts/turbo/trava-suite.js" --checar -- "$@"

# Modo local (PHATI_TESTES_LOCAL=1, usado por testes-afetados.sh): tira a cobertura, que o CI exige para as linhas
# alteradas (diff-cover), e mostra os 30 testes mais lentos. Padrão e CI ficam como estavam.
case "${PHATI_TESTES_LOCAL:-}" in
  "" | 0) modo_pytest=(--cov=. --cov-report=xml) ;;
  1) modo_pytest=(--durations=30) ;;
  *) echo "PHATI_TESTES_LOCAL aceita só 1 (modo local) ou 0/vazio (CI): valor recusado" >&2; exit 1 ;;
esac

TEMP_TMP=""
TEMP_ENV=""
limpar() {
  derrubar_banco_descartavel
  if [[ -n "${RUNNER_CONTEINER:-}" ]]; then
    docker rm -f "$RUNNER_CONTEINER" >/dev/null 2>&1 || true
  fi
  if [[ -n "$TEMP_TMP" ]]; then
    rm -rf "$TEMP_TMP"
  fi
  if [[ -n "$TEMP_ENV" ]]; then
    rm -f "$TEMP_ENV"
  fi
}
# A limpeza roda só no EXIT; INT e TERM encerram o processo com status não zero, sem continuar até o runner.
trap limpar EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
subir_banco_descartavel pytest

# Imagem do servidor com as dependências de teste e as bibliotecas geoespaciais do sistema (mesma do compose/CI).
IMAGEM="phati-teste-turbo-pytest-runner:teste"
docker build --quiet --tag "$IMAGEM" "$RAIZ/servidor" >/dev/null

# `test_nginx_alvo` roda `docker run --pull never` com a referência fixada no compose: no CI a imagem ainda não existe.
# Puxa só quando falta; localmente a presença é conferida sem rede.
imagem_nginx="$(sed -n 's/^ *image: *\(nginx:[^ ]*\)$/\1/p' "$RAIZ/servidor/compose.yaml")"
[[ "$(printf '%s\n' "$imagem_nginx" | grep -c .)" -eq 1 ]] || { echo "compose.yaml: esperava uma linha nginx" >&2; exit 1; }
docker image inspect "$imagem_nginx" >/dev/null 2>&1 || docker pull "$imagem_nginx" >/dev/null

# O TMPDIR fica dentro do repositório montado: o `tmp_path` do pytest precisa existir também no host, porque o
# `test_nginx_alvo` o usa como origem de bind mount para o Docker do host.
mkdir -p "$RAIZ/.turbo"
TEMP_TMP="$(mktemp -d "$RAIZ/.turbo/tmp-pytest.XXXXXX")"

RUNNER_CONTEINER="phati-teste-turbo-pytest-runner-$$-${RANDOM}"
socket_gid="$(stat -c '%g' /var/run/docker.sock)"

# Segredo não vai na linha de comando do contêiner (visível em `ps`): usa arquivo temporário 0600.
TEMP_ENV="$(mktemp "${TMPDIR:-/tmp}/phati-teste-turbo-env.XXXXXX")"
chmod 600 "$TEMP_ENV"
{
  printf 'TMPDIR=%s\n' "$TEMP_TMP"
  # O contêiner roda com o uid do host, que não existe no /etc/passwd da imagem: `getpass.getuser()` da auditoria
  # precisa de USER/LOGNAME (mesma família do E036).
  printf 'USER=%s\n' "$(id -un)"
  printf 'LOGNAME=%s\n' "$(id -un)"
  printf 'PHATI_BANCO_NOME=phati\n'
  printf 'PHATI_BANCO_HOST=127.0.0.1\n'
  printf 'PHATI_BANCO_PORTA=%s\n' "$BANCO_PORTA"
  printf 'PHATI_BANCO_DONO_USUARIO=dono\n'
  printf 'PHATI_BANCO_DONO_SENHA=%s\n' "$BANCO_SENHA_DONO"
  printf 'PHATI_BANCO_APP_USUARIO=app\n'
  printf 'PHATI_BANCO_APP_SENHA=%s\n' "$BANCO_SENHA_APP"
  printf 'PHATI_BANCO_REPLICADOR_SENHA=%s\n' "$BANCO_SENHA_REPLICADOR"
  printf 'PHATI_CHAVE_SECRETA=%s\n' "$(segredo_hex)"
  printf 'PHATI_CHAVE_CPF=%s\n' "$(segredo_base64_32)"
  printf 'PHATI_SEGREDO_RLS=%s\n' "$(segredo_base64_32)"
  # Shard (`PHATI_SHARD=i/N`, o mesmo do Playwright): o conftest filtra a coleta e grava as listas em `.turbo/particao-pytest`.
  printf 'PHATI_SHARD=%s\n' "${PHATI_SHARD:-}"
  printf 'PHATI_SHARD_INDICE=%s\n' "${PHATI_SHARD_INDICE:-}"
  printf 'PHATI_LISTA_PARTICAO=%s\n' "$RAIZ/.turbo/particao-pytest"
} >"$TEMP_ENV"

docker run --rm --name "$RUNNER_CONTEINER" \
  --network host \
  --user "$(id -u):$(id -g)" \
  --group-add "$socket_gid" \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v /usr/bin/docker:/usr/bin/docker:ro \
  -v /usr/libexec/docker/cli-plugins:/usr/libexec/docker/cli-plugins:ro \
  -v "$RAIZ:$RAIZ" \
  -w "$RAIZ/servidor" \
  --env-file "$TEMP_ENV" \
  "$IMAGEM" sh -c 'python manage.py check && exec python -m pytest -q "$@"' _ "${modo_pytest[@]}" "$@"
