#!/usr/bin/env bash
# Consulta de leitura, nomeada e fixa, no banco da homologação (VM maruko). Saída só de contagens (`chave|inteiro`).
# Uso: scripts/consulta-homologacao.sh <nome>. O nome tem de estar na lista `consulta_sql`; nome desconhecido, argumento
# extra ou falta de nome são recusados antes de qualquer conexão. Nenhum valor do nome vai ao comando remoto.
# Conexão: `ssh maruko` e, na VM, `docker compose exec -T <banco ativo> psql`, com a senha só no ambiente do contêiner
# (`$POSTGRES_PASSWORD`, o mesmo padrão de scripts/trocar-banco.sh e scripts/implantar.sh). Este script não lê `.env`.
# Transação somente leitura: `BEGIN READ ONLY` dentro do próprio SQL. Não há papel de leitura no banco (papeis.sql só cria
# dono, app, replicador), e o papel de app tem RLS, o que faria a contagem faltar linhas; por isso o superusuário do
# contêiner entra em transação somente leitura, e o script só devolve agregados.
set -euo pipefail

consulta_sql() {
  case "$1" in
    revisoes_com_datas_divergentes)
      # Divergência = mais de uma data de referência entre as versões de camada da revisão (itens da revisão). Nula conta
      # como valor próprio ("<ausente>"), como em catalogo/regras.py (`_contexto`: `datas_por_sigla` guarda None no conjunto).
      # Vigente = `estado = 'vigente'` (catalogo/models.py, ESTADO_VIGENTE), o mesmo filtro de catalogo/exportacao_area.py.
      cat <<'SQL'
BEGIN READ ONLY;
WITH porrevisao AS (
  SELECT r.id, r.estado, COUNT(DISTINCT COALESCE(v.data_referencia::text, '<ausente>')) AS datas
  FROM catalogo_revisao_estudo r
  JOIN catalogo_item_revisao i ON i.revisao_id = r.id
  JOIN catalogo_versao_camada v ON v.id = i.versao_id
  GROUP BY r.id, r.estado
)
SELECT 'revisoes_total|' || (SELECT COUNT(*) FROM catalogo_revisao_estudo)
UNION ALL SELECT 'revisoes_divergentes|' || (SELECT COUNT(*) FROM porrevisao WHERE datas > 1)
UNION ALL SELECT 'vigentes_total|' || (SELECT COUNT(*) FROM catalogo_revisao_estudo WHERE estado = 'vigente')
UNION ALL SELECT 'vigentes_divergentes|' || (SELECT COUNT(*) FROM porrevisao WHERE estado = 'vigente' AND datas > 1);
COMMIT;
SQL
      ;;
    *) return 1 ;;
  esac
}

if [[ $# -ne 1 ]]; then
  echo "uso: scripts/consulta-homologacao.sh <nome>" >&2
  exit 2
fi
sql="$(consulta_sql "$1")" || { echo "consulta fora da lista (recusada)" >&2; exit 2; }

# Comando remoto fixo: nenhum pedaço do nome entra aqui. `-f -` lê o SQL da entrada padrão.
read -r -d '' remoto <<'REMOTO' || true
cd /opt/phati || exit 3
b=$(cat banco-ativo 2>/dev/null || echo banco)
case "$b" in banco|banco_novo) ;; *) echo "banco ativo fora da lista" >&2; exit 3 ;; esac
docker compose --env-file .env -f repo/servidor/compose.yaml -f repo/servidor/compose.implantacao.yaml exec -T "$b" sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -X -A -t -F "|" -q -v ON_ERROR_STOP=1 -h 127.0.0.1 -U postgres -d "${PHATI_BANCO_NOME:-phati}" -f -'
REMOTO

saida="$(printf '%s\n' "$sql" | ssh maruko "$remoto")" || { echo "consulta falhou (rc $?), sem saída" >&2; exit 1; }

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
