#!/usr/bin/env bash
set -euo pipefail

raiz="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
destino="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
mkdir -p "$destino"
install -m 0644 "$raiz/scripts/systemd/phati-coderabbit-revisao.timer" "$destino/phati-coderabbit-revisao.timer"
sed "s#__PHATI_ROOT__#$raiz#g" "$raiz/scripts/systemd/phati-coderabbit-revisao.service" > "$destino/phati-coderabbit-revisao.service"
chmod 0644 "$destino/phati-coderabbit-revisao.service"
systemctl --user daemon-reload
# Timer desligado por decisão do mantenedor (2026-12-20): o instalador não o liga.
echo "Unidades gravadas; timer não ligado. Ligar só a pedido: systemctl --user enable --now phati-coderabbit-revisao.timer"
