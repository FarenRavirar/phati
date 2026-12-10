#!/usr/bin/env bash
# pytest autossuficiente: sobe um PostgreSQL 18 + PostGIS descartável e roda a suíte dentro da imagem do próprio
# servidor (GDAL/GEOS/PROJ do sistema, venv e CLIs do pacote offline), com o repositório montado. Segredos sintéticos
# são gerados na hora; nada é impresso. O Docker fica disponível para os testes marcados `docker` (compose e nginx).
set -euo pipefail
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"
# Limites do host (limites.js) só para o runner: o source da lib não os calcula, então outros consumidores não os herdam.
carregar_limites || exit 1
# Trava da suíte (AGENTS.md §Testes): sem CI, sem alvo e sem PHATI_SUITE_LOCAL=mantenedor, recusa antes de subir o banco.
node "$RAIZ/scripts/turbo/trava-suite.js" --checar -- "$@"

# Modo local (PHATI_TESTES_LOCAL=1, usado por testes-afetados.sh): tira a cobertura, que o CI exige para as linhas
# alteradas (diff-cover), e mostra os 30 testes mais lentos. Padrão e CI ficam como estavam.
case "${PHATI_TESTES_LOCAL:-}" in
  "" | 0) modo_pytest=(--cov=. --cov-report=xml) ;;
  1) modo_pytest=(--durations=30) ;;
  *) echo "PHATI_TESTES_LOCAL aceita só 1 (modo local) ou 0/vazio (CI): valor recusado" >&2; exit 1 ;;
esac

SELF="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/testes-python.sh"
# Id da corrida: o supervisor (pai) define e repassa à unidade; é a label phati.teste de todo contêiner que a corrida sobe.
export PHATI_RUN_ID="${PHATI_RUN_ID:-$$}"
TEMP_TMP=""
TEMP_ENV=""
HEARTBEAT_PID=""
UNIDADE_SYSTEMD=""
GRUPO_SYSTEMD=""
WATCHDOG_PID=""
RUNNER_CONTEINER="${PHATI_CONTEINER_RUNNER:-phati-teste-turbo-pytest-runner-${PHATI_RUN_ID}-${RANDOM}}"
limpar() {
  # Só mata o que este script subiu: heartbeat e watchdog por PID, unidade por nome, grupo por PGID (setsid).
  if [[ -n "$HEARTBEAT_PID" ]]; then
    pkill -P "$HEARTBEAT_PID" 2>/dev/null || true
    kill "$HEARTBEAT_PID" 2>/dev/null || true
  fi
  # Heartbeat do build (lib.sh): sem isso sobrevive a SIGHUP/SIGTERM no meio do build e segura os pipes.
  encerrar_heartbeat_imagem
  if [[ -n "$GRUPO_SYSTEMD" ]]; then
    encerrar_grupo "$GRUPO_SYSTEMD"
  fi
  if [[ -n "$UNIDADE_SYSTEMD" ]]; then
    systemctl --user stop "$UNIDADE_SYSTEMD" >/dev/null 2>&1 || true
  fi
  if [[ -n "$WATCHDOG_PID" ]]; then
    pkill -P "$WATCHDOG_PID" 2>/dev/null || true
    kill "$WATCHDOG_PID" 2>/dev/null || true
  fi
  # Contêineres da corrida pela label (nunca por nome): cobre o runner, o banco e o que a unidade deixou.
  remover_por_label "$PHATI_RUN_ID"
  derrubar_banco_descartavel
  # Só informa a remoção quando o Docker confirma (lib.sh, confirmar_limpeza); a falha é aviso, não derruba a saída.
  confirmar_limpeza "$PHATI_RUN_ID" || true
  if [[ -n "$TEMP_TMP" ]]; then
    rm -rf "$TEMP_TMP"
  fi
  if [[ -n "$TEMP_ENV" ]]; then
    rm -f "$TEMP_ENV"
  fi
}
# A limpeza roda no EXIT; INT, TERM e HUP encerram com status não zero, sem continuar até o fim do runner.
trap limpar EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

# Guarda: carga de 1 min acima de 70% dos núcleos recusa antes de subir qualquer coisa (rc 3).
if [[ -z "${PHATI_DENTRO_UNIDADE:-}" ]]; then
  node "$RAIZ/scripts/turbo/limites.js" --guarda >/dev/null || exit 3
  # Reaper: remove só contêiner de corrida abandonada (supervisor morto ou prazo da própria corrida vencido).
  reaper_contineres
  # Vaga (semáforo flock, lib.sh): corrida sem vaga espera até PHATI_TESTES_ESPERA_SEG; a cota por corrida já é total/vagas.
  adquirir_vaga || exit $?
  # Supervisor (mecanismo principal, medido nesta VM): o corpo roda numa unidade transitória do systemd (scope, com sufixo
  # .scope), em grupo de processos próprio (setsid), com CPUQuota, MemoryMax e RuntimeMaxSec. O watchdog para a unidade,
  # encerra o grupo e remove os contêineres da corrida quando o pai morre (KILL incluído). Sem systemd (ex.: CI), o watchdog
  # vigia só pela label: o runner continua dono dos seus contêineres e a remoção no KILL vale nos dois mecanismos.
  # Sobe antes dos builds: o supervisor pode morrer no meio de um build, e o watchdog precisa estar vigiando desde então.
  if systemd-run --user --scope --quiet true >/dev/null 2>&1; then
    UNIDADE_SYSTEMD="phati-testes-python-${PHATI_RUN_ID}.scope"
  fi
  ( fechar_vaga_herdada; vigiar_pai "$$" "$UNIDADE_SYSTEMD" "$PHATI_RUN_ID" ) >/dev/null 2>&1 &
  WATCHDOG_PID=$!
  # Builds antes do scope: o corpo dentro da unidade só roda o pytest, e o tempo de build não conta no RuntimeMaxSec
  # (que encerraria a unidade antes do pytest). O banco sobe depois, dentro da unidade, com o prazo gravado.
  garantir_imagem "$(tag_imagem_runner)" "$RAIZ/servidor"
  garantir_imagem "$(tag_imagem_banco)" "$RAIZ/servidor/banco"
fi

if [[ -n "$UNIDADE_SYSTEMD" ]]; then
  echo "[testes-python] mecanismo: systemd-run --user (unidade $UNIDADE_SYSTEMD, grupo setsid: CPUQuota=${PHATI_LIMITE_CPU_QUOTA_PCT}%, CPUWeight=$PHATI_LIMITE_PESO_CPU, IOWeight=$PHATI_LIMITE_PESO_CPU, MemoryMax=${PHATI_LIMITE_MEM_MB}M, RuntimeMaxSec=$((PHATI_LIMITE_TIMEOUT_SEG + 120))s) + docker --cpus/--cpu-shares/--memory, nice -n 10"
  rc=0
  # Prioridade abaixo do sistema e do SSH: CPUWeight/IOWeight 20 (padrão 100) e nice 10 no processo da unidade.
  setsid env PHATI_DENTRO_UNIDADE=1 PHATI_CONTEINER_RUNNER="$RUNNER_CONTEINER" \
    nice -n 10 systemd-run --user --scope --quiet --unit="$UNIDADE_SYSTEMD" \
      -p CPUQuota="${PHATI_LIMITE_CPU_QUOTA_PCT}%" -p CPUWeight="$PHATI_LIMITE_PESO_CPU" -p IOWeight="$PHATI_LIMITE_PESO_CPU" \
      -p MemoryMax="${PHATI_LIMITE_MEM_MB}M" -p RuntimeMaxSec="$((PHATI_LIMITE_TIMEOUT_SEG + 120))" \
      bash "$SELF" "$@" &
  GRUPO_SYSTEMD=$!
  # `wait` (e não o bloqueio do foreground) deixa o TERM disparar a limpeza na hora, que encerra o grupo e para a unidade.
  wait "$GRUPO_SYSTEMD" || rc=$?
  # O corpo dentro da unidade já classificou o rc e imprimiu o motivo; o supervisor só repassa.
  exit "$rc"
fi

echo "[testes-python] limites: cota=$PHATI_LIMITE_CPUS núcleos ($PHATI_LIMITE_FRACAO_CPU de base $PHATI_LIMITE_CPU_BASE; nproc $PHATI_LIMITE_NPROC), peso CPU=$PHATI_LIMITE_PESO_CPU, memória=$PHATI_LIMITE_MEM_MB MB de $PHATI_LIMITE_MEM_TOTAL_MB MB, xdist=-n $PHATI_LIMITE_XDIST, timeout=${PHATI_LIMITE_TIMEOUT_SEG}s, banco=$PHATI_LIMITE_BANCO_CPUS núcleo(s) e $PHATI_LIMITE_BANCO_MEM_MB MB"
if [[ -n "${PHATI_DENTRO_UNIDADE:-}" ]]; then
  echo "[testes-python] mecanismo: systemd-run --user (corpo dentro da unidade, supervisor ativo); limites herdados do supervisor (nproc $PHATI_LIMITE_NPROC, cota $PHATI_LIMITE_CPUS núcleos, xdist=-n $PHATI_LIMITE_XDIST)"
else
  echo "[testes-python] mecanismo: docker --cpus/--cpu-shares/--memory, nice -n 10, timeout (systemd-run --user indisponível: sem watchdog de unidade e sem CPUWeight)"
fi

# Imagem do servidor com as dependências de teste e as bibliotecas geoespaciais do sistema (mesma do compose/CI).
# Antes do banco: o prazo do banco (label phati.teste.prazo, gravado no docker run) não pode esperar um build longo,
# senão o reaper remove o banco no meio da corrida.
IMAGEM="$(tag_imagem_runner)"
garantir_imagem "$IMAGEM" "$RAIZ/servidor"

subir_banco_descartavel pytest

# `test_nginx_alvo` roda `docker run --pull never` com a referência fixada no compose: no CI a imagem ainda não existe.
# Puxa só quando falta; localmente a presença é conferida sem rede.
imagem_nginx="$(sed -n 's/^ *image: *\(nginx:[^ ]*\)$/\1/p' "$RAIZ/servidor/compose.yaml")"
[[ "$(printf '%s\n' "$imagem_nginx" | grep -c .)" -eq 1 ]] || { echo "compose.yaml: esperava uma linha nginx" >&2; exit 1; }
docker image inspect "$imagem_nginx" >/dev/null 2>&1 || docker pull "$imagem_nginx" >/dev/null

# O TMPDIR fica dentro do repositório montado: o `tmp_path` do pytest precisa existir também no host, porque o
# `test_nginx_alvo` o usa como origem de bind mount para o Docker do host.
mkdir -p "$RAIZ/.turbo"
TEMP_TMP="$(mktemp -d "$RAIZ/.turbo/tmp-pytest.XXXXXX")"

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

# Heartbeat: uma linha a cada 30 s enquanto o pytest roda, para não parecer travado (PID guardado para limpeza). Sai sozinho
# se o supervisor morrer (lib.sh, iniciar_heartbeat).
msg_heartbeat_pytest() {
  echo "[testes-python] em execução $(date +%T) carga=$(cut -d' ' -f1-3 /proc/loadavg) contêiner=$RUNNER_CONTEINER"
}
iniciar_heartbeat "$$" msg_heartbeat_pytest
HEARTBEAT_PID=$HEARTBEAT_ULTIMO_PID

rc=0
inicio_pytest="$(date +%s)"
nice -n 10 timeout --kill-after=30 "$PHATI_LIMITE_TIMEOUT_SEG" docker run --rm --name "$RUNNER_CONTEINER" \
  --label "phati.teste=$PHATI_RUN_ID" --label "phati.teste.prazo=$(prazo_da_corrida)" \
  --cpus "$PHATI_LIMITE_CPUS" --cpu-shares "$PHATI_LIMITE_CPU_SHARES" \
  --memory "${PHATI_LIMITE_MEM_MB}m" --memory-swap "${PHATI_LIMITE_MEM_MB}m" \
  --network host \
  --user "$(id -u):$(id -g)" \
  --group-add "$socket_gid" \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v /usr/bin/docker:/usr/bin/docker:ro \
  -v /usr/libexec/docker/cli-plugins:/usr/libexec/docker/cli-plugins:ro \
  -v "$RAIZ:$RAIZ" \
  -w "$RAIZ/servidor" \
  --env-file "$TEMP_ENV" \
  "$IMAGEM" sh -c 'python manage.py check && exec python -m pytest -q "$@"' _ "${modo_pytest[@]}" -n "$PHATI_LIMITE_XDIST" "$@" || rc=$?

# O rc é convertido em 124 só com evidência medida: a duração do próprio `docker run` (sob o timeout) chegou ao limite.
# Fora disso, o rc do pytest passa intacto (um 137 de memória, por exemplo, não vira timeout).
duracao=$(( $(date +%s) - inicio_pytest ))
rc="$(rc_do_pytest "$rc" "$duracao" "$PHATI_LIMITE_TIMEOUT_SEG")"
case "$rc" in
  0) ;;
  124) echo "[testes-python] ABORTADO: timeout de ${PHATI_LIMITE_TIMEOUT_SEG}s estourado (rc 124); a limpeza da corrida $PHATI_RUN_ID roda no encerramento" >&2 ;;
  137) echo "[testes-python] MORTO: rc 137 (estouro do limite de ${PHATI_LIMITE_MEM_MB} MB ou morte forçada); a limpeza da corrida $PHATI_RUN_ID roda no encerramento" >&2 ;;
  *) echo "[testes-python] pytest terminou com rc $rc" >&2 ;;
esac
exit "$rc"
