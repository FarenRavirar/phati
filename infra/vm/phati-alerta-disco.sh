#!/usr/bin/env bash
# Alerta de disco da VM: sai 1 com ALERTA quando o uso do sistema de arquivos chega ao limite (padrão 80%).
# Sai 2 em erro de entrada (limite fora de 1 a 100) ou se o `df` não der um percentual (medição indeterminada: não se afirma uso).
# Variáveis: PHATI_DISCO_LIMITE (padrão 80), PHATI_DISCO_ALVO (padrão /), DF (para teste).
set -Eeuo pipefail

limite="${PHATI_DISCO_LIMITE:-80}"
alvo="${PHATI_DISCO_ALVO:-/}"
df_cmd="${DF:-df}"

[[ "$limite" =~ ^[0-9]{1,3}$ ]] && (( limite >= 1 && limite <= 100 )) || { echo "ERRO: PHATI_DISCO_LIMITE inválido: $limite" >&2; exit 2; }
uso="$("$df_cmd" -P "$alvo" | awk 'NR==2 { sub("%", "", $5); print $5 }')"
[[ "$uso" =~ ^[0-9]{1,3}$ ]] || { echo "ERRO: df não deu percentual para $alvo (saída: '$uso')" >&2; exit 2; }

if (( uso >= limite )); then
  echo "ALERTA: disco $alvo em ${uso}% (limite ${limite}%)" >&2
  exit 1
fi
echo "disco $alvo em ${uso}% (limite ${limite}%)"
