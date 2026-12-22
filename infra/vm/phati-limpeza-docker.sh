#!/usr/bin/env bash
# Limpeza diária do Docker da VM (sem volumes: `volume prune` é proibido aqui e em qualquer automação, ver scripts/limpeza-vm.test.js).
# Quem chama: phati-limpeza-docker.service, sob `flock -w 3600 -E 75 /opt/phati/.trava` (a mesma trava do backup.sh e do implantar.sh).
# Remove contêiner parado do phati, imagem pendurada (dangling) e cache do BuildKit, todos com mais de 7 dias (168 h).
# Ordem do mantenedor: nada de fora do phati sai (o valheim, parado ou não, é intocável). Por isso não há `container prune`:
# ele apaga todo contêiner parado, sem filtro de nome. Aqui o contêiner é escolhido por nome (`^phati`) e idade (inspect).
# Imagem com tag (incluindo a dos slots azul e verde, usada no rollback) não sai: `image prune` sem `-a` só remove dangling.
# Dangling não tem tag, então a imagem tagueada do valheim não entra. Risco residual: um dangling dele (sem tag) sairia.
# `builder prune` só toca o cache do BuildKit, não imagem nem contêiner.
# Doc (medida em 2026-12-10): https://docs.docker.com/reference/cli/docker/image/prune/ e .../builder/prune/
# Variáveis: DOCKER (para teste). Sai no primeiro erro; sem remoção parcial escondida.
set -Eeuo pipefail

docker="${DOCKER:-docker}"
# Fail-closed: se o date falhar (corte ou data de criação), nada de contêiner nem de imagem de teste sai, avisa-se e o rc é 1 no fim.
# Date vazio nunca vira "antigo".
pendencia_date=0
corte="$(date -d '-168 hours' +%s)" || corte=""
if [[ -z "$corte" ]]; then
  echo "AVISO: date -d falhou; nenhum contêiner nem imagem de teste removidos (fail-closed)" >&2
  pendencia_date=1
else
  # Contêiner parado (exited, created, dead) cujo nome começa com phati. `docker rm` sem -f recusa contêiner em execução.
  # Falha do `ps` para a limpeza antes de remover qualquer coisa.
  parados="$("$docker" ps -a --filter status=exited --filter status=created --filter status=dead --format '{{.ID}}|{{.Names}}')" \
    || { echo "ERRO: docker ps falhou; nenhum contêiner removido" >&2; exit 1; }
  while IFS='|' read -r id nome; do
    [[ -n "$id" ]] || continue
    if [[ ! "$nome" =~ ^phati ]]; then
      echo "fora-do-phati=$nome (mantido)"
      continue
    fi
    criado="$("$docker" inspect -f '{{.Created}}' "$id")" || { echo "ERRO: inspect falhou em $nome" >&2; exit 1; }
    if ! criado_epoch="$(date -d "$criado" +%s)"; then
      echo "AVISO: data de criação ilegível em $nome; mantido (fail-closed)" >&2
      pendencia_date=1
      continue
    fi
    [[ "$criado_epoch" -lt "$corte" ]] || continue
    if err="$("$docker" rm "$id" 2>&1)"; then
      echo "removido-contêiner=$nome"
    else
      echo "mantido-recusado-pelo-docker=$nome"
      printf '%s\n' "$err" >&2
      pendencia_date=1
    fi
  done <<< "$parados"
fi

"$docker" image prune -f --filter until=168h
# Tagueadas de teste (phati-t*-teste-*, phati017-*, phati020-*): `image prune` não as pega (têm tag). Sai só o que tem mais
# de 168 h e não é usado por contêiner: `rmi` sem -f recusa imagem em uso (contêiner parado ou de pé, inclusive a de rollback).
# Nenhuma remoção forçada; a recusa é anotada, não escondida.
padrao_teste='^(phati-t[0-9a-z]+-teste-|phati017-|phati020-)'
if [[ -n "$corte" ]]; then
  # A lista vai para variável antes do laço (here-string, sem pipe): o laço roda no processo principal e pendencia_date chega ao rc.
  # Falha do `images` para antes de remover qualquer imagem, como o `ps` dos contêineres.
  lista="$("$docker" images --format '{{.Repository}}:{{.Tag}}')" || { echo "ERRO: docker images falhou; nenhuma imagem de teste removida" >&2; exit 1; }
  candidatas="$(grep -E "$padrao_teste" <<< "$lista" || true)"
  while IFS= read -r ref; do
    [[ -n "$ref" ]] || continue
    criada="$("$docker" image inspect -f '{{.Created}}' "$ref")" || { echo "AVISO: image inspect falhou em $ref; mantida (fail-closed)" >&2; pendencia_date=1; continue; }
    if ! criada_epoch="$(date -d "$criada" +%s)"; then
      echo "AVISO: data de criação ilegível em $ref; mantida (fail-closed)" >&2
      pendencia_date=1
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
  done <<< "$candidatas"
fi
"$docker" builder prune -f --filter until=168h
"$docker" system df
[ "$pendencia_date" -eq 0 ] || exit 1
