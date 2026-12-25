#!/usr/bin/env bash
# Ensaio da restauração da pilha Rust (spec 020 T8.2a) no runner efêmero do job `ensaio-restauracao` do CI. Sobe a pilha
# com ambiente sintético gerado aqui, grava um dump, cria um marcador, roda o restaurar.sh de verdade e confere: o marcador
# sumiu, as contagens de tabelas batem e o app voltou de pé. Nenhum segredo é impresso. `down -v` roda sempre, mesmo com falha.
# Uso: bash scripts/ensaio-restauracao.sh (só no GitHub Actions). PHATI_ENSAIO_DIR fixa o diretório; sem ele, um mktemp,
# apagado ao fim.
# Rede externa: o compose da pilha Rust declara `phati_default` (origem Django, só o serviço `importar`). O restaurar.sh
# recebe só os dois arquivos da pilha, sem override; então o runner cria essa rede vazia e a remove ao fim. Se ela já existir
# (máquina com a Django), o script não a cria nem a remove.
set -Eeuo pipefail

[[ "${GITHUB_ACTIONS:-}" == true ]] || { echo "ERRO: o ensaio só roda no runner do GitHub Actions (GITHUB_ACTIONS=true)" >&2; exit 1; }

raiz="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
docker="${DOCKER:-docker}"
projeto=phati-ensaio
dir="${PHATI_ENSAIO_DIR:-}"
criado_dir=0
if [[ -z "$dir" ]]; then dir="$(mktemp -d)"; criado_dir=1; fi
rede_criada=0
passo=inicio

limpar() {
  local rc=$?
  set +e
  if [[ $rc -ne 0 ]]; then
    # Sem `compose logs`: o log dos contêineres pode trazer segredo do .env sintético; a causa vem do passo e da mensagem.
    echo "ERRO: ensaio de restauração falhou no passo $passo (rc $rc)" >&2
  fi
  compor down -v </dev/null >/dev/null 2>&1 || echo "AVISO: compose down -v falhou; conferir a VM do runner" >&2
  if [[ $rede_criada == 1 ]]; then "$docker" network rm phati_default >/dev/null 2>&1 || true; fi
  if [[ $criado_dir == 1 ]]; then rm -rf -- "$dir"; fi
  exit "$rc"
}
trap limpar EXIT

fail() { echo "ERRO: $*" >&2; exit 1; }

compor() {
  "$docker" compose --env-file "$dir/.env" -f "$raiz/infra/rust/compose.yaml" -f "$raiz/infra/rust/compose.implantacao.yaml" "$@"
}

# SQL pela entrada padrão, no banco de dentro do contêiner (superusuário, como a restauração do restaurar.sh).
psql_banco() {
  compor exec -T banco sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -At -v ON_ERROR_STOP=1 -h 127.0.0.1 -U postgres -d "$PHATI_BANCO_NOME" -f -'
}

# Uma linha: `esquema.tabela=linhas` por tabela de app e public (exceto o marcador), em ordem. Vazio se não há tabela.
contagens() {
  psql_banco <<'SQL'
SELECT string_agg(
  format('%s.%s=%s', t.table_schema, t.table_name,
    (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', t.table_schema, t.table_name), false, true, '')))[1]::text),
  ' ' ORDER BY t.table_schema, t.table_name)
FROM information_schema.tables t
WHERE t.table_schema IN ('app', 'public') AND t.table_type = 'BASE TABLE' AND t.table_name <> 'ensaio_marcador';
SQL
}

marcador() {
  psql_banco <<'SQL'
SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'ensaio_marcador';
SQL
}

# Espera o contêiner ficar `healthy` (o healthcheck da imagem é o /saude do web). Tentativas e intervalo são ajustáveis só
# para o teste de falha; no CI valem 60 tentativas de 2 s.
esperar_saude() {
  local servico="$1" id="" estado="" _
  for _ in $(seq "${ENSAIO_TENTATIVAS:-60}"); do
    id="$(compor ps -q "$servico" </dev/null || true)"
    estado="$("$docker" inspect -f '{{.State.Health.Status}}' "$id" 2>/dev/null || true)"
    [[ "$estado" == healthy ]] && return 0
    sleep "${ENSAIO_INTERVALO:-2}"
  done
  fail "$servico não ficou healthy (último estado: ${estado:-sem contêiner})"
}

passo=ambiente
mkdir -p "$dir/backups" "$dir/alvo"
ln -sfn "$raiz" "$dir/repo"
# Segredos sintéticos, gerados aqui e só gravados no .env do diretório temporário (modo 600, apagado ao fim).
super="$(openssl rand -hex 24)"
dono="$(openssl rand -hex 24)"
app="$(openssl rand -hex 24)"
replicador="$(openssl rand -hex 24)"
rls="$(openssl rand -base64 32 | tr '+/' '-_')"
cpf="$(openssl rand -base64 32 | tr '+/' '-_')"
semente="$(openssl rand -hex 16)"
(
  umask 077
  printf '%s\n' \
    "PHATI_BANCO_SUPER_SENHA=$super" \
    "PHATI_BANCO_DONO_SENHA=$dono" \
    "PHATI_BANCO_APP_SENHA=$app" \
    "PHATI_BANCO_REPLICADOR_SENHA=$replicador" \
    "PHATI_SEGREDO_RLS=$rls" \
    "PHATI_CHAVE_CPF=$cpf" \
    "PHATI_SEED_SENHA=$semente" \
    "PHATI_BANCO_NOME=phati" > "$dir/.env"
)
# Variáveis que o restaurar.sh e o compose leem do ambiente (o restaurar.sh exige PHATI_ALVO_DIR e PHATI_DIR).
export COMPOSE_PROJECT_NAME="$projeto" PHATI_PROJETO="$projeto" PHATI_DIR="$dir" PHATI_PILHA=rust
export PHATI_ALVO_DIR="$dir/alvo" DOCKER="$docker"

passo=rede
if ! "$docker" network inspect phati_default >/dev/null 2>&1; then
  "$docker" network create phati_default >/dev/null
  rede_criada=1
fi

passo=subir-app
compor up -d --build app_azul </dev/null
esperar_saude app_azul

passo=semente
compor run --build --rm -T semente </dev/null

passo=contagens-antes
antes="$(contagens)"
[[ -n "$antes" ]] || fail "não há tabelas em app/public depois da semente"

passo=dump
compor exec -T banco sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" pg_dump -Fc -h 127.0.0.1 -U postgres -d "$PHATI_BANCO_NOME"' </dev/null > "$dir/backups/ensaio.dump"
[[ -s "$dir/backups/ensaio.dump" ]] || fail "dump vazio"

passo=marcador
psql_banco <<'SQL' >/dev/null
CREATE TABLE public.ensaio_marcador (id int);
INSERT INTO public.ensaio_marcador VALUES (1);
SQL
[[ "$(marcador)" == 1 ]] || fail "marcador não criado: o ensaio não prova nada sem ele"

passo=restaurar
bash "$raiz/scripts/restaurar.sh" "$dir/backups/ensaio.dump" RESTAURAR

passo=conferir
[[ "$(marcador)" == 0 ]] || fail "marcador ainda existe depois da restauração: o banco não voltou ao dump"
depois="$(contagens)"
[[ "$depois" == "$antes" ]] || fail "contagens diferem do antes do dump"

passo=app-depois
esperar_saude app_azul
codigo="$(compor exec -T app_azul curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/saude </dev/null || true)"
[[ "$codigo" == 200 ]] || fail "app não respondeu 200 em /saude depois da restauração (código: ${codigo:-nenhum})"

read -ra partes <<< "$antes"
echo "ensaio de restauração OK: marcador sumiu, ${#partes[@]} tabelas com as mesmas linhas, app 200 em /saude"
