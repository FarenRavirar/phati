#!/usr/bin/env bash
# Consulta de leitura, nomeada e fixa, no banco da homologação (VM maruko). Saída só de contagens (`chave|inteiro`).
# Uso: scripts/consulta-homologacao.sh <nome>. O nome tem de estar na lista `consulta_sql`; nome desconhecido, argumento
# extra ou falta de nome são recusados antes de qualquer conexão. Nenhum valor do nome vai ao comando remoto.
# Destino do banco ativo: lido dos PgBouncers pgb1 e pgb2 do projeto `phati` (`/cfg/banco-destino`, depois
# `PHATI_BANCO_DESTINO`, padrão `banco`: a mesma precedência do entrypoint, servidor/pgbouncer/entrypoint.sh:55-65), com
# concordância entre os dois e allowlist. Nesta máquina (VM da homologação, compose de implantação detectado) o destino e a
# consulta vão por `docker`; fora dela, `ssh maruko` faz as mesmas duas etapas. Senha só no ambiente do contêiner
# (`$POSTGRES_PASSWORD`, o mesmo padrão de scripts/trocar-banco.sh e scripts/implantar.sh). Este script não lê `.env` nem `banco-ativo`.
# Transação somente leitura: `BEGIN READ ONLY` dentro do próprio SQL. Não há papel de leitura no banco (papeis.sql só cria
# dono, app, replicador), e o papel de app tem RLS, o que faria a contagem faltar linhas; por isso o superusuário do
# contêiner entra em transação somente leitura, e o script só devolve agregados.
set -euo pipefail

# O SQL de cada consulta fica em scripts/consultas/<nome>.sql, o mesmo arquivo que o teste Python do servidor executa
# (servidor/catalogo/testes/test_consulta_revisoes_divergentes.py). Só SELECT no arquivo; a transação somente leitura é
# montada aqui. Divergência = mais de uma data de referência entre as versões de camada da revisão (itens da revisão). Nula
# conta como valor próprio ("<ausente>"), como em catalogo/regras.py (`_contexto`: `datas_por_sigla` guarda None no conjunto).
# Vigente = `estado = 'vigente'` (catalogo/models.py, ESTADO_VIGENTE), o mesmo filtro de catalogo/exportacao_area.py.
CONSULTAS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/consultas"
consulta_sql() {
  local arquivo
  case "$1" in
    revisoes_com_datas_divergentes) arquivo="$CONSULTAS/revisoes_com_datas_divergentes.sql" ;;
    *) echo "consulta fora da lista (recusada)" >&2; return 2 ;;
  esac
  [[ -f "$arquivo" && -r "$arquivo" ]] || { echo "arquivo da consulta ausente (recusada)" >&2; return 2; }
  # Falha do cat sai antes de imprimir qualquer parte: sem SQL parcial e sem COMMIT, nada chega a conectar.
  local corpo
  corpo="$(cat "$arquivo")" || { echo "arquivo da consulta ilegível (recusada)" >&2; return 2; }
  printf 'BEGIN READ ONLY;\n%s\nCOMMIT;\n' "$corpo"
}

if [[ $# -ne 1 ]]; then
  echo "uso: scripts/consulta-homologacao.sh <nome>" >&2
  exit 2
fi
sql="$(consulta_sql "$1")" || exit 2

# Detecção de compose local: o projeto cujo contêiner de banco ou de PgBouncer foi criado com o compose de implantação nesta
# máquina (rótulo `config_files`). Procura por `banco`, `banco_novo`, `pgb1` e `pgb2`: a troca pode remover `banco` (limpar-destino),
# e os PgBouncers ficam sempre de pé. Não lê o disco: /opt/phati é do dono root. Sem contêiner, não imprime nada e o script usa ssh.
local_projeto() {
  local svc linha
  for svc in banco banco_novo pgb1 pgb2; do
    while IFS= read -r linha; do
      if [[ "$linha" == *"/compose.implantacao.yaml"* ]]; then printf '%s' "${linha%%|*}"; return 0; fi
    done < <(docker ps --filter label=com.docker.compose.service="$svc" --format '{{.Label "com.docker.compose.project"}}|{{.Label "com.docker.compose.project.config_files"}}' 2>/dev/null)
  done
  return 1
}

# Destino dos PgBouncers, um script fixo: roda com `sh -c` na VM (`P` = projeto detectado) ou com `ssh maruko` (`P=phati`).
# Imprime `pgb1|<destino>` e `pgb2|<destino>`. Precedência do entrypoint: `/cfg/banco-destino` não vazio vence
# `PHATI_BANCO_DESTINO` (gravado pelo trocar-banco.sh; o ambiente do contêiner fica com o valor antigo). Sem o arquivo, vale
# a variável; sem variável ou vazia, `banco`. Leitura só: `cat` no volume pgb_cfg montado :ro.
read -r -d '' destino_sh <<'DESTINO' || true
for s in pgb1 pgb2; do
  id="$(docker ps -q --filter label=com.docker.compose.project="$P" --filter label=com.docker.compose.service="$s" 2>/dev/null | head -n 1)"
  if [ -z "$id" ]; then echo "$s sem contêiner" >&2; exit 3; fi
  arq="$(docker exec "$id" sh -c 'if [ -s /cfg/banco-destino ]; then cat /cfg/banco-destino; else echo __AUSENTE__; fi')" || { echo "$s: destino ilegível" >&2; exit 3; }
  if [ "$arq" = __AUSENTE__ ]; then
    # Inspeção validada antes de filtrar: falha do docker inspect não vira o padrão `banco` em silêncio.
    env_ct="$(docker inspect "$id" --format '{{range .Config.Env}}{{println .}}{{end}}')" || { echo "$s: inspect falhou" >&2; exit 3; }
    d="$(printf '%s\n' "$env_ct" | sed -n 's/^PHATI_BANCO_DESTINO=//p' | tail -n 1)"
    arq="${d:-banco}"
  fi
  echo "$s|$arq"
done
DESTINO

# Valida a saída do destino: as duas linhas, concordância e allowlist. Imprime o destino ou recusa (rc 3).
resolve_destino() {
  local linha d1="" d2=""
  while IFS= read -r linha; do
    case "$linha" in
      pgb1\|*) d1="${linha#pgb1|}" ;;
      pgb2\|*) d2="${linha#pgb2|}" ;;
      *) echo "destino dos PgBouncers fora do formato (recusada)" >&2; return 3 ;;
    esac
  done <<< "$1"
  [[ -n "$d1" && -n "$d2" ]] || { echo "destino de pgb1 ou pgb2 ausente (recusada)" >&2; return 3; }
  [[ "$d1" == "$d2" ]] || { echo "PgBouncers divergentes (recusada)" >&2; return 3; }
  case "$d1" in banco|banco_novo) ;; *) echo "banco ativo fora da lista" >&2; return 3 ;; esac
  printf '%s' "$d1"
}

# Comando remoto da consulta: `DEST` é o destino já validado (allowlist acima) e não vem do nome. `-f -` lê o SQL da entrada padrão.
read -r -d '' remoto <<'REMOTO' || true
cd /opt/phati || exit 3
docker compose -p phati --env-file .env -f repo/servidor/compose.yaml -f repo/servidor/compose.implantacao.yaml exec -T "$DEST" sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -X -A -t -F "|" -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -U postgres -d "${PHATI_BANCO_NOME:-phati}" -f -'
REMOTO

# Lê e valida o destino pelo caminho da VM (local, com `P` = projeto detectado) ou pelo ssh. Imprime o destino ou recusa (rc 3).
ler_destino() {
  local saida_destino
  if [[ -n "$proj" ]]; then
    saida_destino="$(P="$proj" sh -c "$destino_sh")" || { echo "destino dos PgBouncers não lido (recusada)" >&2; return 3; }
  else
    saida_destino="$(ssh maruko "P=phati"$'\n'"$destino_sh" </dev/null)" || { echo "destino dos PgBouncers não lido (recusada)" >&2; return 3; }
  fi
  resolve_destino "$saida_destino"
}

proj="$(local_projeto)" || proj=""
destino="$(ler_destino)" || exit 3
if [[ -n "$proj" ]]; then
  # Na VM da homologação: consulta pelo contêiner local.
  id="$(docker ps -q --filter label=com.docker.compose.project="$proj" --filter label=com.docker.compose.service="$destino")"
  id="${id%%$'\n'*}"
  [[ -n "$id" ]] || { echo "contêiner do banco ativo ausente (recusada)" >&2; exit 3; }
  saida="$(printf '%s\n' "$sql" | docker exec -i "$id" sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -X -A -t -F "|" -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -U postgres -d "${PHATI_BANCO_NOME:-phati}" -f -')" || { echo "consulta falhou (rc $?), sem saída" >&2; exit 1; }
else
  saida="$(printf '%s\n' "$sql" | ssh maruko "DEST=$destino"$'\n'"$remoto")" || { echo "consulta falhou (rc $?), sem saída" >&2; exit 1; }
fi

# Releitura do destino depois da consulta, pelo mesmo caminho: se o banco trocou no meio, a contagem é de um banco que já não
# está ativo, e nada é impresso.
destino_depois="$(ler_destino)" || exit 3
[[ "$destino_depois" == "$destino" ]] || { echo "destino mudou durante a consulta (recusada, nada impresso)" >&2; exit 3; }

# Guarda de saída: só linhas `chave|inteiro`. Valida tudo antes de imprimir: nenhuma linha sai se alguma for recusada.
valida=""
while IFS= read -r linha; do
  [[ -z "$linha" ]] && continue
  if [[ ! "$linha" =~ ^(revisoes_total|revisoes_divergentes|vigentes_total|vigentes_divergentes)\|[0-9]+$ ]]; then
    echo "saída fora do formato de contagem (recusada, conteúdo omitido)" >&2
    exit 4
  fi
  valida+="$linha"$'\n'
done <<< "$saida"
printf '%s' "$valida"
