#!/usr/bin/env bash
# Sobe/reusa a pilha Rust separada e roda somente specs Rust.
# PHATI_RUST_MANTER_PILHA=1 mantém a pilha que este script subir para o próximo ciclo.
# Compilação: dentro da mesma imagem trixie do compose (digest fixo, igual a infra/rust/compose.dev.yaml e ao
# Dockerfile), para o binário ligar à libgdal do contêiner (3.10.3), não à do host. Alvo e caches em volumes nomeados
# externos: o target/ do host fica intacto (sem dono root) e os caches sobrevivem entre ciclos.
set -euo pipefail
export PATH="$PATH:/home/ubuntu/.cargo/bin"
if [[ "$#" -eq 0 ]]; then
  printf '%s\n' 'exija ao menos um alvo navegador/rust-*.spec.js' >&2
  exit 2
fi
for alvo in "$@"; do
  if ! [[ "$alvo" =~ ^navegador/rust-.*\.spec\.js$ ]]; then
    printf '%s\n' "alvo inválido: $alvo" >&2
    exit 2
  fi
done
raiz="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# Barreira comum de suíte: todo ponto de entrada testes-*.sh chama a trava antes de preparar a pilha.
node "$raiz/scripts/turbo/trava-suite.js" --checar -- "$@"
# Pilha fixa (30001/55499) e reuso opcional entre ciclos: uma trava estrutural serializa o ciclo inteiro, inclusive criação,
# reuso, testes e limpeza, para duas execuções concorrentes não compartilharem projeto/portas nem se derrubarem.
trava="${TMPDIR:-/tmp}/phati-testes-navegador-rust.lock"
exec {TRAVA_FD}>"$trava"
flock -x "$TRAVA_FD"
# Segredos sintéticos nunca impressos: a pilha Rust exige todos por interpolação (sem literal no compose).
export PHATI_BANCO_SUPER_SENHA="$(openssl rand -hex 16)"
export PHATI_BANCO_DONO_SENHA="$(openssl rand -hex 16)"
export PHATI_BANCO_APP_SENHA="$(openssl rand -hex 16)"
export PHATI_BANCO_REPLICADOR_SENHA="$(openssl rand -hex 16)"
export PHATI_BANCO_PGB_SENHA="$(openssl rand -hex 16)"
# Front SvelteKit como o job web do CI (ci.yml): npm ci --ignore-scripts e npm run build em web/. O app serve esse build
# por PHATI_WEB_ESTATICO (infra/rust/compose.dev.yaml); sem ele /entrar e o mapa respondem 503 e o navegador quebra.
(cd "$raiz/web" && npm ci --ignore-scripts && npm run build)
compose=(docker compose -p phati020-rust -f "$raiz/infra/rust/compose.dev.yaml")
manter_pilha="${PHATI_RUST_MANTER_PILHA:-0}"
subiu_pilha=0
# Imagem de compilação e execução: a mesma do compose.dev.yaml e do Dockerfile (digest fixado).
imagem_rust="rust:1.100-trixie@sha256:d8efef4176c256ac3b3a94cb964ce570e37906df5a818b4e8a0993a886b5932f"
# Volumes nomeados externos (o compose os declara `external: true`; `down --volumes` não os apaga, o cache sobrevive).
volumes_rust=(phati020-rust-target phati020-rust-registro phati020-rust-ferramentas phati020-rust-rustup)
compilar() {
  local comando="$1"
  for volume in "${volumes_rust[@]}"; do
    docker volume create "$volume" >/dev/null
  done
  docker run --rm \
    -v "$raiz:/workspace" -w /workspace \
    -v phati020-rust-target:/workspace/target \
    -v phati020-rust-registro:/usr/local/cargo/registry \
    -v phati020-rust-ferramentas:/ferramentas \
    -v phati020-rust-rustup:/usr/local/rustup \
    -e 'PATH=/ferramentas/bin:/usr/local/cargo/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' \
    -e CARGO_INSTALL_ROOT=/ferramentas \
    -e CARGO_TERM_COLOR=never \
    "$imagem_rust" sh -c "set -e; $comando"
}
limpar() {
  if [[ "$subiu_pilha" -eq 1 && "$manter_pilha" != 1 ]]; then
    "${compose[@]}" down --remove-orphans --volumes >/dev/null 2>&1 || true
  fi
}
trap limpar EXIT INT TERM
# Compila só o backend na imagem trixie (sem ponte wasm: o front é SvelteKit, spec 020, T5.9.9).
# libgdal-dev e pkg-config antes do cargo: o crate gdal (gdal-sys) exige os headers, como no Dockerfile.
# shortcut: instala a cada compilação (lento, sem cache de apt), mesma troca de infra/rust/compose.dev.yaml.
construcao='apt-get update -qq && apt-get install -y -qq --no-install-recommends libgdal-dev pkg-config >/dev/null && cargo build --locked -p banco -p web'
reusar_pilha=0
if curl --fail --silent --show-error http://localhost:30001/saude >/dev/null \
  && docker inspect -f '{{.State.Running}}' phati020-rust-app-1 2>/dev/null | grep -qx true; then
  reusar_pilha=1
fi
if [[ "$reusar_pilha" -eq 1 ]]; then
  # Pilha de outra montagem (target do host, em vez do volume nomeado) ou de outra imagem: o app serviria binário
  # antigo, e os artefatos novos iriam para o volume. Para antes da compilação e não derruba a pilha (o trap só limpa o
  # que este ciclo subiu).
  montagem_target="$(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/workspace/target"}}{{.Type}}:{{.Name}}{{end}}{{end}}' phati020-rust-app-1 2>/dev/null || true)"
  imagem_app="$(docker inspect -f '{{.Config.Image}}' phati020-rust-app-1 2>/dev/null || true)"
  if [[ "$montagem_target" != "volume:phati020-rust-target" || "$imagem_app" != "$imagem_rust" ]]; then
    printf '%s\n' "pilha reusada incompatível: app com target '$montagem_target' e imagem '$imagem_app'; o esperado é volume:phati020-rust-target e $imagem_rust." >&2
    printf '%s\n' "Recrie a pilha: docker compose -p phati020-rust -f $raiz/infra/rust/compose.dev.yaml down --remove-orphans --volumes, e rode de novo." >&2
    exit 1
  fi
  compilar "$construcao"
else
  compilar "$construcao"
  # Marca antes do up: se a criação falhar no meio, o trap ainda derruba o que subiu. Pilha só reutilizada não é limpa.
  subiu_pilha=1
  # --build: a imagem do banco vem de servidor/banco (compose.dev.yaml), nunca de uma tag local já existente.
  # shortcut: o healthcheck do banco (pg_isready por socket) passa no servidor temporário do init, que desliga logo depois;
  # o pgbouncer_papel conecta por TCP nessa janela e recebe connection refused (medido: exit 2). Sobe o banco antes e
  # espera o TCP; remover quando o healthcheck de infra/rust/compose.dev.yaml passar a checar TCP.
  "${compose[@]}" up -d --build banco
  for tentativa in $(seq 1 60); do
    "${compose[@]}" exec -T banco pg_isready -h 127.0.0.1 -U postgres -d phati_teste >/dev/null 2>&1 && break
    if [[ "$tentativa" -eq 60 ]]; then
      printf '%s\n' 'banco sem TCP em 60 s' >&2
      exit 1
    fi
    sleep 1
  done
  "${compose[@]}" up -d --build
fi
if [[ "$reusar_pilha" -eq 1 ]]; then
  "${compose[@]}" restart app
fi
for tentativa in $(seq 1 120); do
  if curl --fail --silent --show-error http://localhost:30001/saude >/dev/null; then
    break
  fi
  if ! docker inspect -f '{{.State.Running}}' phati020-rust-app-1 2>/dev/null | grep -qx true; then
    "${compose[@]}" logs --no-color app >&2
    exit 1
  fi
  if [[ "$tentativa" -eq 120 ]]; then
    "${compose[@]}" logs --no-color app >&2
    exit 1
  fi
  sleep 1
done
export PHATI_AMBIENTE=teste
export PHATI_DADOS=sinteticos
export PHATI_CHAVE_CPF=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=
export PHATI_SEGREDO_RLS=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=
export PHATI_TEST_DATABASE_URL="postgres://postgres@127.0.0.1:55499/phati_teste"
export PGPASSWORD="$PHATI_BANCO_SUPER_SENHA"
if [[ "$reusar_pilha" -eq 0 ]]; then
  "${compose[@]}" exec -T \
    -e PHATI_AMBIENTE=teste -e PHATI_DADOS=sinteticos \
    -e PHATI_CHAVE_CPF="$PHATI_CHAVE_CPF" \
    -e PHATI_SEGREDO_RLS="$PHATI_SEGREDO_RLS" \
    -e PHATI_TEST_DATABASE_URL="$PHATI_TEST_DATABASE_URL" \
    -e PGPASSWORD="$PGPASSWORD" \
    app target/debug/banco seed
fi
# Convites do spec rust-convites (dado sintético, idempotente): roda a cada execução, com ou sem pilha reusada.
"${compose[@]}" exec -T -e PGPASSWORD="$PHATI_BANCO_SUPER_SENHA" banco \
  psql -U postgres -d phati_teste -v ON_ERROR_STOP=1 -q < "$raiz/navegador/rust-convites-seed.sql"
# Administrador de plataforma do spec rust-empresa-nova (dado sintético, idempotente): mesma forma do seed de convites.
"${compose[@]}" exec -T -e PGPASSWORD="$PHATI_BANCO_SUPER_SENHA" banco \
  psql -U postgres -d phati_teste -v ON_ERROR_STOP=1 -q < "$raiz/navegador/rust-empresa-nova-seed.sql"
export PHATI_URL_NAVEGADOR=http://localhost:30001
export PHATI_ALVO_RUST=1
# Senha da conta sintética da semente (a mesma de SENHA_SINTETICA em crates/web/tests/common): os specs leem daqui, não de literal.
export PHATI_SENHA_SINTETICA=senha-correta
npx playwright test "$@"
