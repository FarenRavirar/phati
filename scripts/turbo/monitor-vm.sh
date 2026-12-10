#!/usr/bin/env bash
# Monitor da VM: 1 amostra por segundo em CSV (ts,cpu_pct,load1,mem_used_mb,pytest,cont_teste,cont_cpu_pct,top_cpu).
# Uso: bash scripts/turbo/monitor-vm.sh [arquivo.csv]   (padrão: PHATI_MONITOR_CSV ou /tmp/phati-monitor-vm.csv)
# Parar: touch <arquivo.csv>.stop. Limite de amostras: PHATI_MONITOR_MAX (padrão 14400).
# iowait conta como ocioso. Não grava variável de ambiente nem argumento de processo: top_cpu é só o nome do executável.
set -u
CSV="${1:-${PHATI_MONITOR_CSV:-/tmp/phati-monitor-vm.csv}}"
MAX="${PHATI_MONITOR_MAX:-14400}"
STOP_F="$CSV.stop"

case "$MAX" in
  ''|*[!0-9]*) echo "monitor-vm: PHATI_MONITOR_MAX inválido: use inteiro não negativo" >&2; exit 2 ;;
esac
if [ ! -d "$(dirname "$CSV")" ]; then
  echo "monitor-vm: diretório do CSV não existe: $(dirname "$CSV")" >&2
  exit 1
fi
if ! { [ -s "$CSV" ] || echo "ts,cpu_pct,load1,mem_used_mb,pytest,cont_teste,cont_cpu_pct,top_cpu" > "$CSV"; } 2>/dev/null; then
  echo "monitor-vm: não consigo gravar o CSV: $CSV" >&2
  exit 1
fi

# Linha de base do /proc/stat: campos user nice system idle iowait irq softirq steal
read -r _ u0 n0 s0 i0 w0 q0 sq0 st0 _ < /proc/stat
prev_busy=$((u0 + n0 + s0 + q0 + sq0 + st0))
prev_tot=$((prev_busy + i0 + w0))

cont=0; cont_cpu=""; top=""
for ((k = 0; k < MAX; k++)); do
  [ -e "$STOP_F" ] && break

  if (( k % 5 == 0 )); then
    ids="$(docker ps -q --filter label=phati.teste 2>/dev/null)"
    cont="$(printf '%s\n' "$ids" | grep -c . || true)"
    cont_cpu=""
    if (( cont > 0 )); then
      cont_cpu="$(docker stats --no-stream --format '{{.CPUPerc}}' $ids 2>/dev/null \
        | tr -d '%' | awk '{ s += $1 } END { if (NR) printf "%.1f", s }')"
    fi
    top="$(ps -eo comm,%cpu --sort=-%cpu 2>/dev/null | sed -n 2p | awk '{ print $1 }')"
  fi

  read -r _ u n s i w q sq st _ < /proc/stat
  busy=$((u + n + s + q + sq + st))
  tot=$((busy + i + w))
  cpu_pct="0"
  if (( tot > prev_tot )); then
    cpu_pct="$(( 100 * (busy - prev_busy) / (tot - prev_tot) ))"
  fi
  prev_busy=$busy; prev_tot=$tot

  load1="$(cut -d' ' -f1 /proc/loadavg)"
  mem="$(awk '/^MemTotal:/ { t = $2 } /^MemAvailable:/ { a = $2 } END { printf "%d", (t - a) / 1024 }' /proc/meminfo)"
  pyt="$(pgrep -fc pytest 2>/dev/null || true)"
  pyt="${pyt:-0}"

  echo "$(date -Iseconds),$cpu_pct,$load1,$mem,$pyt,$cont,$cont_cpu,$top" >> "$CSV"
  sleep 1
done
