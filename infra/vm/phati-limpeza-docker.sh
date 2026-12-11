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
"$docker" builder prune -f --filter until=168h
"$docker" system df
