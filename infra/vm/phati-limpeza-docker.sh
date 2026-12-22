#!/usr/bin/env bash
# Limpeza diária do Docker da VM (sem volumes: `volume prune` é proibido aqui e em qualquer automação, ver scripts/limpeza-vm.test.js).
# Quem chama: phati-limpeza-docker.service, sob `flock -w 3600 -E 75 /opt/phati/.trava` (a mesma trava do backup.sh e do implantar.sh).
# Remove contêiner parado, imagem pendurada (dangling) e cache do BuildKit, todos com mais de 7 dias (`until=168h`).
# Imagem com tag (incluindo a dos slots azul e verde, usada no rollback) não sai: `image prune` sem `-a` só remove dangling.
# Doc (medida em 2026-12-10): https://docs.docker.com/reference/cli/docker/image/prune/ e .../builder/prune/
# Variáveis: DOCKER (para teste). Sai no primeiro erro; sem remoção parcial escondida.
set -Eeuo pipefail

docker="${DOCKER:-docker}"

"$docker" container prune -f --filter until=168h
"$docker" image prune -f --filter until=168h
# Tagueadas de teste (phati-t*-teste-*, phati017-*, phati020-*): `image prune` não as pega (têm tag). Sai só o que tem mais
# de 168 h e não é usado por contêiner: `rmi` sem -f recusa imagem em uso (contêiner parado ou de pé, inclusive a de rollback).
# Nenhuma remoção forçada; a recusa é anotada, não escondida.
padrao_teste='^(phati-t[0-9a-z]+-teste-|phati017-|phati020-)'
# Fail-closed: se o date falhar (corte ou data de criação), a imagem fica, avisa-se e o rc é 1 no fim. Date vazio nunca vira "antigo".
pendencia_date=0
corte="$(date -d '-168 hours' +%s)" || corte=""
if [[ -z "$corte" ]]; then
  echo "AVISO: date -d falhou; nenhuma imagem de teste removida (fail-closed)" >&2
  pendencia_date=1
else
  "$docker" images --format '{{.Repository}}:{{.Tag}}' | { grep -E "$padrao_teste" || true; } | while IFS= read -r ref; do
    criada="$("$docker" image inspect -f '{{.Created}}' "$ref")"
    if ! criada_epoch="$(date -d "$criada" +%s)"; then
      echo "AVISO: data de criação ilegível em $ref; mantida (fail-closed)" >&2
      continue
    fi
    [[ "$criada_epoch" -lt "$corte" ]] || continue
    # A saída do rmi não é descartada: a recusa do Docker (ex.: imagem em uso) vai para o stderr da limpeza.
    if err="$("$docker" rmi "$ref" 2>&1)"; then
      echo "removida-teste=$ref"
    else
      echo "mantida-recusada-pelo-docker=$ref"
      printf '%s\n' "$err" >&2
    fi
  done
fi
"$docker" builder prune -f --filter until=168h
"$docker" system df
[ "$pendencia_date" -eq 0 ] || exit 1
