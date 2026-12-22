#!/usr/bin/env bash
# Limpeza do target/ do Cargo na VM de desenvolvimento: apaga unidades de build e sessões incrementais sem uso há mais de 4 dias.
# Quem chama: phati-limpeza-target.service (usuário), com o caminho do target como argumento.
# "Último uso" = maior atime/mtime de qualquer entrada da unidade (a medição do atime com relatime mostrou que o cargo renova os fingerprint e os run/ de unidades que reaproveita).
# Alvos: <target>/<perfil>/build/<pacote>/<16 hex> com fingerprint/ dentro, e <target>/<perfil>/incremental/<crate>/s-*, também com <triple>/ na frente.
# Recusa: target vazio, inexistente, symlink ou sem CACHEDIR.TAG. Não segue symlink (find -P, rm não segue). Sai sem fazer nada se cargo ou rustc estiver rodando.
# Erro ao apagar ou ler uma unidade é relatado e faz o script sair com 1; não é escondido.
# Uso: phati-limpeza-target.sh [--dry-run] <diretorio-target>
set -Eeuo pipefail

PRAZO_DIAS=4
DRY=0
ALVO=""

uso() {
  echo "uso: $0 [--dry-run] <diretorio-target>" >&2
  exit 2
}
recusa() {
  echo "recusado: $1" >&2
  exit 2
}

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1 ;;
    -h | --help) uso ;;
    *) [ -z "$ALVO" ] || uso; ALVO="$1" ;;
  esac
  shift
done
[ -n "$ALVO" ] || uso

# Barras finais saem antes dos testes: `test -L link/` segue o link e daria falso.
while [ "${ALVO%/}" != "$ALVO" ]; do ALVO="${ALVO%/}"; done
[ -n "$ALVO" ] || recusa "raiz não é target"
[ ! -L "$ALVO" ] || recusa "$ALVO é symlink"
[ -d "$ALVO" ] || recusa "$ALVO não é diretório"
[ -f "$ALVO/CACHEDIR.TAG" ] || recusa "$ALVO sem CACHEDIR.TAG"

# pgrep sai 1 quando não acha; qualquer outro código é falha de verificação e não pode passar como "livre".
ativo() {
  local p rc
  for p in cargo rustc; do
    rc=0
    pgrep -x "$p" >/dev/null || rc=$?
    case "$rc" in
      0) return 0 ;;
      1) ;;
      *) echo "erro: pgrep falhou ao procurar $p (rc $rc)" >&2; exit 1 ;;
    esac
  done
  return 1
}
if ativo; then
  echo "cargo ou rustc ativo: nada feito"
  exit 0
fi

agora=$(date +%s)
limite=$((agora - PRAZO_DIAS * 86400))
falhas=0
apagados=0
liberado=0

# Maior instante (epoch) entre atime e mtime dos arquivos da unidade. Pastas entram só pelo mtime: ler uma pasta
# (find, du) renova o atime dela, e a própria varredura não pode contar como uso.
ultimo_uso() {
  find -P "$1" -printf '%y %A@ %T@\n' | awk '{ if ($1 == "f" && $2 > m) m = $2; if ($3 > m) m = $3 } END { printf "%d\n", m }'
}

processa() {
  local d uso_epoch idade tam
  for d in "$@"; do
    if ! uso_epoch=$(ultimo_uso "$d"); then
      echo "ERRO ao ler $d" >&2
      falhas=$((falhas + 1))
      continue
    fi
    if [ "$uso_epoch" -ge "$limite" ]; then
      continue
    fi
    idade=$(((agora - uso_epoch) / 86400))
    if ! tam=$(du -sb -- "$d" | cut -f1); then
      echo "ERRO ao medir $d" >&2
      falhas=$((falhas + 1))
      continue
    fi
    if [ "$DRY" -eq 1 ]; then
      echo "[dry-run] apagaria $d (sem uso há $idade dias, $tam bytes)"
      liberado=$((liberado + tam))
      apagados=$((apagados + 1))
    elif rm -rf -- "$d"; then
      echo "apagado $d (sem uso há $idade dias, $tam bytes)"
      liberado=$((liberado + tam))
      apagados=$((apagados + 1))
    else
      echo "ERRO ao apagar $d (parcial possível)" >&2
      falhas=$((falhas + 1))
    fi
  done
}

# Unidades de build: <target>[/<triple>]/<perfil>/build/<pacote>/<16 hex>, só quando têm fingerprint/.
unidades=()
while IFS= read -r -d '' d; do
  [ -d "$d/fingerprint" ] && unidades+=("$d")
done < <(find -P "$ALVO" -type d -regextype posix-extended -regex '.*/build/[^/]+/[0-9a-f]{16}' -print0)

# Sessões incrementais: <target>[/<triple>]/<perfil>/incremental/<crate>/s-*.
sessoes=()
while IFS= read -r -d '' d; do
  sessoes+=("$d")
done < <(find -P "$ALVO" -type d -regextype posix-extended -regex '.*/incremental/[^/]+/s-[^/]+' -print0)

processa "${unidades[@]+"${unidades[@]}"}"
processa "${sessoes[@]+"${sessoes[@]}"}"

if [ "$DRY" -eq 1 ]; then rotulo="estimado (dry-run)"; else rotulo="liberado"; fi
echo "resumo: prazo=${PRAZO_DIAS}d itens=$apagados falhas=$falhas $rotulo=$liberado bytes"
[ "$falhas" -eq 0 ] || exit 1
