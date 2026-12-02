#!/usr/bin/env bash
# Biblioteca comum dos scripts do Turborepo. Gera segredos sintéticos na hora e nunca os imprime.
set -euo pipefail

export TURBO_TELEMETRY_DISABLED=1
export DO_NOT_TRACK=1
export TURBO_NO_UPDATE_NOTIFIER=1

RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

resolver_python() {
  if [[ -n "${PHATI_PYTHON:-}" ]]; then
    printf '%s\n' "$PHATI_PYTHON"
  elif [[ -x "$RAIZ/.venv/bin/python" ]]; then
    printf '%s\n' "$RAIZ/.venv/bin/python"
  elif command -v python >/dev/null 2>&1; then
    command -v python
  else
    command -v python3
  fi
}

resolver_pyright() {
  if [[ -n "${PHATI_PYRIGHT:-}" ]]; then
    printf '%s\n' "$PHATI_PYRIGHT"
  elif [[ -x "$RAIZ/.venv/bin/pyright" ]]; then
    printf '%s\n' "$RAIZ/.venv/bin/pyright"
  else
    command -v pyright
  fi
}

segredo_hex() {
  openssl rand -hex 32
}

segredo_base64_32() {
  openssl rand -base64 32 | tr '+/' '-_' | tr -d '\n'
}

esperar_postgres() {
  local nome="$1"
  local tentativa
  for tentativa in $(seq 1 60); do
    if docker exec "$nome" pg_isready -h 127.0.0.1 -U postgres -d postgres >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  echo "banco descartável não ficou pronto: $nome" >&2
  return 1
}

subir_banco_descartavel() {
  local prefixo="$1"
  local nome="phati-teste-turbo-${prefixo}-$$-${RANDOM}"
  local imagem="phati-teste-turbo-banco:teste"

  docker build --quiet --tag "$imagem" "$RAIZ/servidor/banco" >/dev/null
  # Registra o nome antes de criar: se a espera, a porta ou os papéis falharem, a limpeza ainda remove o contêiner.
  BANCO_CONTEINER="$nome"
  docker run -d --rm --name "$nome" \
    -e POSTGRES_PASSWORD="$(segredo_hex)" \
    -p "127.0.0.1::5432" \
    -v "$RAIZ/servidor/banco/papeis.sql:/papeis.sql:ro" \
    "$imagem" >/dev/null

  esperar_postgres "$nome"

  local porta
  porta="$(docker port "$nome" 5432/tcp | head -n1 | sed 's/.*://')"
  [[ -n "$porta" ]] || { echo "porta do banco descartável não encontrada" >&2; return 1; }

  local valor_dono valor_app valor_replicador
  valor_dono="$(segredo_hex)"
  valor_app="$(segredo_hex)"
  valor_replicador="$(segredo_hex)"

  docker exec \
    -e PHATI_BANCO_NOME=phati \
    -e PHATI_BANCO_DONO_USUARIO=dono \
    -e PHATI_BANCO_DONO_SENHA="$valor_dono" \
    -e PHATI_BANCO_APP_USUARIO=app \
    -e PHATI_BANCO_APP_SENHA="$valor_app" \
    -e PHATI_BANCO_REPLICADOR_SENHA="$valor_replicador" \
    "$nome" psql -h 127.0.0.1 -U postgres -d postgres -v ON_ERROR_STOP=1 -f /papeis.sql >/dev/null

  BANCO_PORTA="$porta"
  BANCO_SENHA_DONO="$valor_dono"
  BANCO_SENHA_APP="$valor_app"
  BANCO_SENHA_REPLICADOR="$valor_replicador"
}

derrubar_banco_descartavel() {
  if [[ -n "${BANCO_CONTEINER:-}" ]]; then
    docker rm -f "$BANCO_CONTEINER" >/dev/null 2>&1 || true
    BANCO_CONTEINER=""
  fi
}
