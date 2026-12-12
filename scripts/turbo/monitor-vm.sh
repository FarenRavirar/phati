#!/usr/bin/env bash
# Monitor da VM: 1 amostra por segundo em CSV (ts,cpu_pct,load1,mem_used_mb,pytest,cont_teste,cont_cpu_pct,top_cpu).
# Uso: bash scripts/turbo/monitor-vm.sh [arquivo.csv]   (padrão: PHATI_MONITOR_CSV ou /tmp/phati-monitor-vm.csv)
# Parar: touch <arquivo.csv>.stop. Limite de amostras: PHATI_MONITOR_MAX (padrão 14400, faixa 0 a 1000000).
# Testes: as fontes do host podem ser trocadas por PHATI_MONITOR_STAT, PHATI_MONITOR_MEMINFO e PHATI_MONITOR_LOADAVG
# (padrão /proc/stat, /proc/meminfo e /proc/loadavg); o intervalo entre amostras, PHATI_MONITOR_INTERVALO (padrão 1 s).
# iowait conta como ocioso. Não grava variável de ambiente nem argumento de processo: top_cpu é só o nome do executável.
set -u
CSV="${1:-${PHATI_MONITOR_CSV:-/tmp/phati-monitor-vm.csv}}"
MAX="${PHATI_MONITOR_MAX:-14400}"
STAT="${PHATI_MONITOR_STAT:-/proc/stat}"
MEMINFO="${PHATI_MONITOR_MEMINFO:-/proc/meminfo}"
LOADAVG="${PHATI_MONITOR_LOADAVG:-/proc/loadavg}"
INTERVALO="${PHATI_MONITOR_INTERVALO:-1}"
STOP_F="$CSV.stop"

# Aceita zeros à esquerda ("010" são dez amostras, não octal) e recusa o que não é inteiro ou passa da faixa.
if ! [[ "$MAX" =~ ^0*[0-9]{1,7}$ ]]; then
  echo "monitor-vm: PHATI_MONITOR_MAX inválido: use inteiro não negativo" >&2
  exit 2
fi
MAX=$((10#$MAX))
if (( MAX > 1000000 )); then
  echo "monitor-vm: PHATI_MONITOR_MAX fora da faixa 0 a 1000000: recusado" >&2
  exit 2
fi
if ! [[ "$INTERVALO" =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
  echo "monitor-vm: PHATI_MONITOR_INTERVALO inválido: use número não negativo de segundos" >&2
  exit 2
fi
if [[ ! -d "$(dirname "$CSV")" ]]; then
  echo "monitor-vm: diretório do CSV não existe: $(dirname "$CSV")" >&2
  exit 1
fi
if ! { [ -s "$CSV" ] || echo "ts,cpu_pct,load1,mem_used_mb,pytest,cont_teste,cont_cpu_pct,top_cpu" > "$CSV"; } 2>/dev/null; then
  echo "monitor-vm: não consigo gravar o CSV: $CSV" >&2
  exit 1
fi

# Linha de base do /proc/stat: campos user nice system idle iowait irq softirq steal
read -r _ u0 n0 s0 i0 w0 q0 sq0 st0 _ < "$STAT"
prev_busy=$((u0 + n0 + s0 + q0 + sq0 + st0))
prev_tot=$((prev_busy + i0 + w0))

cont=0; cont_cpu=""; top=""
for ((k = 0; k < MAX; k++)); do
  [[ -e "$STOP_F" ]] && break

  if (( k % 5 == 0 )); then
    ids="$(docker ps -q --filter label=phati.teste 2>/dev/null)"
    cont="$(printf '%s\n' "$ids" | grep -c . || true)"
    cont_cpu=""
    if (( cont > 0 )); then
      cont_cpu="$(docker stats --no-stream --format '{{.CPUPerc}}' $ids 2>/dev/null \
        | tr -d '%' | awk '{ s += $1 } END { if (NR) printf "%.1f", s }')"
    fi
    # Nome do executável sem vírgula, aspas ou quebra de linha: qualquer outro caractere vira `_`, para não quebrar o CSV.
    top="$(ps -eo comm,%cpu --sort=-%cpu 2>/dev/null | sed -n 2p | awk '{ print $1 }')"
    top="$(printf '%s' "$top" | tr -c 'A-Za-z0-9._+-' '_')"
  fi

  read -r _ u n s i w q sq st _ < "$STAT"
  busy=$((u + n + s + q + sq + st))
  tot=$((busy + i + w))
  cpu_pct="0"
  if (( tot > prev_tot )); then
    cpu_pct="$(( 100 * (busy - prev_busy) / (tot - prev_tot) ))"
  fi
  prev_busy=$busy; prev_tot=$tot

  # Cada leitura conferida antes de gravar: fonte ilegível ou sem o campo não vira amostra incompleta (sai com rc 1).
  if ! load1="$(cut -d' ' -f1 "$LOADAVG" 2>/dev/null)" || [[ -z "$load1" ]]; then
    echo "monitor-vm: fonte de carga ilegível ou vazia: $LOADAVG (amostra não gravada)" >&2
    exit 1
  fi
  # awk sai com erro se faltar MemTotal ou MemAvailable (sem isso, o uso sairia 0 em silêncio).
  if ! mem="$(awk '/^MemTotal:/ { t = $2 } /^MemAvailable:/ { a = $2 } END { if (t == "" || a == "") exit 1; printf "%d", (t - a) / 1024 }' "$MEMINFO" 2>/dev/null)" || [[ -z "$mem" ]]; then
    echo "monitor-vm: fonte de memória ilegível ou sem MemTotal/MemAvailable: $MEMINFO (amostra não gravada)" >&2
    exit 1
  fi
  pyt="$(pgrep -fc pytest 2>/dev/null || true)"
  pyt="${pyt:-0}"

  if ! echo "$(date -Iseconds),$cpu_pct,$load1,$mem,$pyt,$cont,$cont_cpu,$top" >> "$CSV"; then
    echo "monitor-vm: falha ao gravar amostra em $CSV" >&2
    exit 1
  fi
  sleep "$INTERVALO"
done
