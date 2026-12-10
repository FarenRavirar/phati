#!/usr/bin/env bash
# Biblioteca comum dos scripts do Turborepo. Gera segredos sintéticos na hora e nunca os imprime.
set -euo pipefail

export TURBO_TELEMETRY_DISABLED=1
export DO_NOT_TRACK=1
export TURBO_NO_UPDATE_NOTIFIER=1

RAIZ="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

# Limites de recursos do host (scripts/turbo/limites.js): único ponto, calculado do host e sobrescrevível por PHATI_TESTES_*.
# Exporta PHATI_LIMITE_* (cota de CPU e memória dos testes, folga do sistema, timeout e os limites do banco descartável).
# Não roda no source: só quem usa os limites chama carregar_limites (o runner de testes Python, logo após o source).
carregar_limites() {
  local limites_sh nome
  # Dentro da unidade systemd (PHATI_DENTRO_UNIDADE): o supervisor já calculou e exportou os limites; aqui só se confere
  # que chegaram. Calcular de novo daria outro valor (o host de dentro do scope pode devolver nproc/cpu.max diferentes).
  if [[ -n "${PHATI_DENTRO_UNIDADE:-}" ]]; then
    if [[ -z "${PHATI_LIMITES_NOMES:-}" ]]; then
      echo "carregar_limites dentro da unidade: PHATI_LIMITES_NOMES ausente (o supervisor não repassou os limites)" >&2
      return 1
    fi
    for nome in $PHATI_LIMITES_NOMES; do
      if [[ -z "${!nome:-}" ]]; then
        echo "carregar_limites dentro da unidade: $nome ausente (herança do supervisor quebrada)" >&2
        return 1
      fi
    done
    return 0
  fi
  limites_sh="$(node "$RAIZ/scripts/turbo/limites.js")" || { echo "limites de recursos recusados (ver mensagem acima)" >&2; return 1; }
  # set -a: as atribuições do eval são exportadas, então o corpo do runner e o scope systemd herdam os limites.
  set -a
  eval "$limites_sh"
  set +a
  # Lista única: os nomes que limites.js emite (paraShell). O corpo dentro da unidade confere essa lista sem chamar node.
  PHATI_LIMITES_NOMES="$(printf '%s\n' "$limites_sh" | cut -d= -f1 | tr '\n' ' ' | sed 's/ $//')"
  export PHATI_LIMITES_NOMES
}

# Semáforo de vagas (PHATI_LIMITE_VAGAS corridas ao mesmo tempo). Cada vaga é um flock num arquivo; o fd fica aberto no
# processo e o kernel solta o lock ao morrer, sem arquivo de estado a limpar. Espera até PHATI_LIMITE_ESPERA_SEG e,
# sem vaga no prazo, recusa com rc 5. Fonte: flock(1) (util-linux) e flock(2). Sem systemd, o contêiner fica fora do scope:
# por isso a cota por corrida é a total dividida pelas vagas (limites.js), não uma slice.
# Config das vagas: a corrida segura um flock compartilhado em config-vagas-<PHATI_LIMITE_VAGAS>.lock (fd em CONFIG_FD)
# e recusa (rc 5) se outra config tem corrida ativa. Sem isso, corridas com PHATI_TESTES_VAGAS diferentes na mesma pasta
# somariam mais corridas que a cota e a memória dimensionadas para uma delas.
checar_config_vagas() {
  local pasta="$1" arq numero ofd
  for arq in "$pasta"/config-vagas-*.lock; do
    [[ -e "$arq" ]] || continue
    numero="${arq##*config-vagas-}"
    numero="${numero%.lock}"
    [[ "$numero" == "$PHATI_LIMITE_VAGAS" ]] && continue
    exec {ofd}>"$arq"
    if ! flock -x -n "$ofd"; then
      exec {ofd}>&-
      echo "[testes-python] vagas incompatíveis: corrida ativa com PHATI_TESTES_VAGAS=$numero e esta pede $PHATI_LIMITE_VAGAS: recusado" >&2
      return 1
    fi
    exec {ofd}>&-
  done
  return 0
}

# shortcut: duas corridas de configs diferentes que começam no mesmo instante podem se recusar mutuamente (cada uma
# pega o -s antes de checar a outra), mas nunca passam as duas; sem fila entre configs. Subir se mais de uma config
# passar a ser usada em paralelo no host.
adquirir_vaga() {
  : "${PHATI_LIMITE_VAGAS:?carregar_limites antes de adquirir_vaga: PHATI_LIMITE_VAGAS ausente}"
  : "${PHATI_LIMITE_ESPERA_SEG:?carregar_limites antes de adquirir_vaga: PHATI_LIMITE_ESPERA_SEG ausente}"
  local pasta="${PHATI_TESTES_VAGAS_DIR:-/tmp/phati-testes-vagas}" i fd fim
  mkdir -p "$pasta"
  fim=$(( $(date +%s) + PHATI_LIMITE_ESPERA_SEG ))
  while :; do
    for ((i = 1; i <= PHATI_LIMITE_VAGAS; i++)); do
      exec {fd}>"$pasta/$i.lock"
      if flock -n "$fd"; then
        exec {CONFIG_FD}>"$pasta/config-vagas-$PHATI_LIMITE_VAGAS.lock"
        if ! flock -s -n "$CONFIG_FD"; then
          # Outra corrida checando a config (flock -x momentâneo) bloqueou: solta a vaga e tenta de novo.
          exec {CONFIG_FD}>&-
          CONFIG_FD=""
          exec {fd}>&-
          continue
        fi
        if ! checar_config_vagas "$pasta"; then
          exec {CONFIG_FD}>&-
          CONFIG_FD=""
          exec {fd}>&-
          return 5
        fi
        VAGA_FD="$fd"
        return 0
      fi
      exec {fd}>&-
    done
    if (( $(date +%s) >= fim )); then
      echo "[testes-python] sem vaga por ${PHATI_LIMITE_ESPERA_SEG}s (${PHATI_LIMITE_VAGAS} corridas simultâneas): recusado" >&2
      return 5
    fi
    sleep 1
  done
}

# Fecha o fd da vaga neste processo. Chamar no início de filho em segundo plano (heartbeat, watchdog) e de comando longo
# (build): sem isso o filho herda o flock e o segura depois que o supervisor morre. Fecha só no processo que chama.
fechar_vaga_herdada() {
  if [[ "${VAGA_FD:-}" =~ ^[0-9]+$ ]]; then
    eval "exec ${VAGA_FD}>&-"
  fi
  if [[ "${CONFIG_FD:-}" =~ ^[0-9]+$ ]]; then
    eval "exec ${CONFIG_FD}>&-"
  fi
  return 0
}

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

# Hash do conteúdo do contexto de build (o que o Docker copia): mudou o conteúdo, muda a tag; sem mudança, a imagem é reaproveitada.
# Exclui o que o .dockerignore também exclui e o que muda a cada corrida (cache, relatório de cobertura, bytecode).
hash_do_contexto() {
  local dir="$1"
  (cd "$dir" && find . -type f \
    ! -path '*/__pycache__/*' ! -path './.pytest_cache/*' ! -path './.complexipy_cache/*' ! -path './.turbo/*' \
    ! -path './.venv/*' ! -path '*/node_modules/*' ! -name '*.pyc' ! -name 'coverage.xml' ! -name '.coverage*' \
    ! -name '.env' -print0 | sort -z | xargs -0 sha256sum | sha256sum | cut -c1-16)
}

# Tags das imagens de teste: as mesmas calculadas pelo supervisor (antes do scope) e pelo corpo do runner (dentro da unidade).
tag_imagem_banco() {
  local hash
  hash="$(hash_do_contexto "$RAIZ/servidor/banco")" || return 1
  echo "phati-teste-turbo-banco:$hash"
}
tag_imagem_runner() {
  local hash
  hash="$(hash_do_contexto "$RAIZ/servidor")" || return 1
  echo "phati-teste-turbo-pytest-runner:$hash"
}

# PID do heartbeat de fundo (build ou pytest). Fica em variável global para a limpeza do chamador (testes-python.sh `limpar`)
# encerrá-lo: com o PID só local, um SIGHUP/SIGTERM no meio do build deixava o heartbeat vivo e com os pipes abertos.
HEARTBEAT_IMAGEM_PID=""
# Último heartbeat criado por iniciar_heartbeat; quem chama copia para a variável que a limpeza usa.
HEARTBEAT_ULTIMO_PID=""

# Heartbeat de fundo: chama a função $2 a cada HEARTBEAT_SEG (padrão 30 s) enquanto o processo $1 vive. Sai sozinho quando o
# pai morre, também por KILL (o trap de limpeza não roda nesse caso), para não segurar os pipes do supervisor. Devolve o PID
# em HEARTBEAT_ULTIMO_PID.
iniciar_heartbeat() {
  local pai="$1" funcao="$2"
  ( fechar_vaga_herdada; while sleep "${PHATI_HEARTBEAT_SEG:-30}"; do kill -0 "$pai" 2>/dev/null || exit 0; "$funcao"; done ) &
  HEARTBEAT_ULTIMO_PID=$!
}

# Encerra o heartbeat do build e o `sleep` dele (filho), e colhe o job. Chamada no fim de garantir_imagem e na limpeza.
encerrar_heartbeat_imagem() {
  if [[ -n "$HEARTBEAT_IMAGEM_PID" ]]; then
    pkill -P "$HEARTBEAT_IMAGEM_PID" 2>/dev/null || true
    kill "$HEARTBEAT_IMAGEM_PID" 2>/dev/null || true
    wait "$HEARTBEAT_IMAGEM_PID" 2>/dev/null || true
    HEARTBEAT_IMAGEM_PID=""
  fi
  return 0
}

msg_heartbeat_build() {
  echo "[testes-python] build em andamento $(date +%T) carga=$(cut -d' ' -f1-3 /proc/loadavg)" >&2
}

# Só constrói se a tag não existir. O build roda com --cpu-quota (aceito pelo BuildKit deste host, medido rc 0; a
# aplicação da cota não foi medida). Enquanto constrói, imprime aviso e um heartbeat a cada 30 s.
garantir_imagem() {
  local tag="$1" contexto="$2" rc=0
  # Tag vazia (hash do contexto falhou) nunca vira build nem cache: recusa.
  [[ -n "$tag" ]] || { echo "[testes-python] tag de imagem vazia: hash do contexto $contexto falhou" >&2; return 1; }
  if docker image inspect "$tag" >/dev/null 2>&1; then
    echo "[testes-python] imagem em cache, sem build: $tag" >&2
    return 0
  fi
  echo "[testes-python] AVISO: construindo imagem $tag (cache miss; cota --cpu-quota=50000 no build). Pode levar minutos." >&2
  iniciar_heartbeat "$$" msg_heartbeat_build
  HEARTBEAT_IMAGEM_PID=$HEARTBEAT_ULTIMO_PID
  ( fechar_vaga_herdada; docker build --quiet --cpu-quota=50000 --tag "$tag" "$contexto" >/dev/null ) || rc=$?
  # Enquanto o pai ainda está ativo: encerra o heartbeat e os filhos dele (o `sleep 30`) e espera a colheita.
  encerrar_heartbeat_imagem
  return "$rc"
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
  # O nome leva o id da execução (PHATI_RUN_ID, do supervisor, ou o PID): o watchdog remove só os contêineres desse id.
  local nome="phati-teste-turbo-${prefixo}-${PHATI_RUN_ID:-$$}-${RANDOM}"
  local imagem
  imagem="$(tag_imagem_banco)"
  garantir_imagem "$imagem" "$RAIZ/servidor/banco"
  # Registra o nome antes de criar: se a espera, a porta ou os papéis falharem, a limpeza ainda remove o contêiner.
  BANCO_CONTEINER="$nome"
  docker run -d --rm --name "$nome" --label "phati.teste=${PHATI_RUN_ID:-$$}" --label "phati.teste.prazo=$(prazo_da_corrida)" \
    --cpus "$PHATI_LIMITE_BANCO_CPUS" --memory "${PHATI_LIMITE_BANCO_MEM_MB}m" --memory-swap "${PHATI_LIMITE_BANCO_MEM_MB}m" \
    --cpu-shares "$PHATI_LIMITE_CPU_SHARES" \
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

# Prazo próprio da corrida: agora + timeout da corrida + folga. Gravado como label phati.teste.prazo em cada contêiner.
prazo_da_corrida() {
  : "${PHATI_LIMITE_TIMEOUT_SEG:?carregar_limites antes de prazo_da_corrida: PHATI_LIMITE_TIMEOUT_SEG ausente}"
  echo $(( $(date +%s) + PHATI_LIMITE_TIMEOUT_SEG + 300 ))
}

# rc final do pytest. 124 (do próprio `timeout`) ou 137 (depois do --kill-after) só viram timeout se a execução mediu
# pelo menos o limite; caso contrário o rc passa intacto. Duração e limite vêm de quem chamou, não do tempo total.
rc_do_pytest() {
  local rc="$1" duracao="$2" limite="$3"
  if (( (rc == 124 || rc == 137) && duracao >= limite )); then
    echo 124
  else
    echo "$rc"
  fi
}

# Todo contêiner do runner leva a label phati.teste=<pid do supervisor> e phati.teste.prazo=<epoch>. A limpeza é sempre por label, nunca por nome
# (contêiner sem a label não é tocado: phati-app_*, banco*, pgb*, nginx, cloudflared e valheim ficam de fora).
remover_por_label() {
  local id="$1" conteiner
  [[ -n "$id" ]] || return 0
  while read -r conteiner; do
    [[ -n "$conteiner" ]] || continue
    docker rm -f "$conteiner" >/dev/null 2>&1 || true
  done < <(docker ps -aq --filter "label=phati.teste=$id" 2>/dev/null || true)
  return 0
}

# Reaper: remove só contêiner de corrida abandonada. Abandonada = o supervisor (label phati.teste = pid) não existe mais,
# OU o prazo gravado pela PRÓPRIA corrida já passou. Corrida ativa com prazo diferente é preservada; contêiner sem as
# duas labels não é tocado. Não usa o timeout da corrida atual: cada contêiner carrega o seu.
reaper_contineres() {
  local conteiner info pid prazo agora
  agora="$(date +%s)"
  while read -r conteiner; do
    [[ -n "$conteiner" ]] || continue
    info="$(docker inspect -f '{{index .Config.Labels "phati.teste"}}|{{index .Config.Labels "phati.teste.prazo"}}' "$conteiner" 2>/dev/null || true)"
    pid="${info%%|*}"
    prazo="${info#*|}"
    [[ "$pid" =~ ^[0-9]+$ && "$prazo" =~ ^[0-9]+$ ]] || continue
    # Existência por /proc, não por `kill -0`: sem permissão para sondar o PID (EPERM) o processo existe, não é abandono.
    if [[ ! -d "/proc/$pid" ]] || (( agora > prazo )); then
      docker rm -f "$conteiner" >/dev/null 2>&1 || true
    fi
  done < <(docker ps -aq --filter label=phati.teste 2>/dev/null || true)
  return 0
}

# Confirma a limpeza pelo Docker: lista de novo os contêineres da corrida pela label. Só informa "removidos" quando o Docker
# não lista nenhum; falha do `docker ps` ou resto na lista é aviso, nunca conclusão.
confirmar_limpeza() {
  local id="$1" restos
  restos="$(docker ps -aq --filter "label=phati.teste=$id" 2>/dev/null)" || {
    echo "[testes-python] limpeza da corrida $id não confirmada: docker ps falhou" >&2
    return 1
  }
  if [[ -n "$restos" ]]; then
    echo "[testes-python] AVISO: contêineres da corrida $id ainda listados pelo Docker: $(printf '%s' "$restos" | tr '\n' ' ')" >&2
    return 1
  fi
  echo "[testes-python] contêineres da corrida $id removidos (Docker confirmou)" >&2
  return 0
}

# Encerra só o grupo de processos dado (criado pelo runner com setsid). Recusa o grupo do próprio shell.
encerrar_grupo() {
  local grupo="$1"
  [[ "$grupo" =~ ^[0-9]+$ && "$grupo" -gt 1 ]] || return 0
  [[ "$grupo" != "$(ps -o pgid= -p $$ | tr -d ' ')" ]] || return 0
  kill -TERM -- "-$grupo" 2>/dev/null || true
  return 0
}

# Watchdog do supervisor: quando o pai some (KILL incluído), para a unidade e remove os contêineres da corrida pela label.
# Sem unidade (fallback sem systemd-run --user), só a remoção pela label: não chama systemctl com nome vazio.
vigiar_pai() {
  local pai="$1" unidade="$2" id="$3"
  while kill -0 "$pai" 2>/dev/null; do sleep 2; done
  if [[ -n "$unidade" ]]; then
    systemctl --user stop "$unidade" >/dev/null 2>&1 || true
  fi
  remover_por_label "$id"
  return 0
}

derrubar_banco_descartavel() {
  if [[ -n "${BANCO_CONTEINER:-}" ]]; then
    docker rm -f "$BANCO_CONTEINER" >/dev/null 2>&1 || true
    BANCO_CONTEINER=""
  fi
}
