-- Spec 020 T5.5.4 (R18, R23, R27; D121): índices de busca que o planejador usa e vigência da feição por sub-área.
-- Migração aditiva (spec 009 R4): só ALTER FUNCTION e CREATE FUNCTION; nada removido, renomeado ou estreitado.

-- `app.normalizar_texto` (0002) é SQL IMMUTABLE sem SET: o planejador a incorpora e a expressão da consulta
-- (lower(translate(...))) deixa de casar com os índices `*_nome_normalizado_idx`. Medido por EXPLAIN com seq scan
-- desligado: a consulta de imóvel usava `empresa_id_fazenda_idx` e não o índice de nome normalizado. Com SET a função
-- não é incorporada e a expressão casa com o índice; o resultado não muda.
ALTER FUNCTION app.normalizar_texto(text) SET search_path = pg_catalog, pg_temp;

-- Vigência da versão de uma feição, lida sem a RLS de `versao_camada`. Essa RLS usa a fazenda inteira
-- (`app.autorizado(empresa, fazenda, NULL, 'ver')`) e tirava da busca a feição de quem tem só a sub-área (D121).
-- A checagem de acesso é a mesma de `feicao_escopo`: `app.autorizado` sobre a sub-área da própria feição.
-- Sem feição visível, devolve falso; a função só responde o booleano de uma feição autorizada.
CREATE OR REPLACE FUNCTION app.feicao_vigente(alvo_feicao bigint)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    SELECT COALESCE((
        SELECT v.vigente
        FROM app.feicao f
        JOIN app.versao_camada v ON v.id = f.versao_id AND v.empresa_id = f.empresa_id
         AND v.fazenda_id = f.fazenda_id
        WHERE f.id = alvo_feicao
          AND app.autorizado(f.empresa_id, f.fazenda_id, f.sub_area_id, 'ver')
    ), false)
$$;
ALTER FUNCTION app.feicao_vigente(bigint) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.feicao_vigente(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.feicao_vigente(bigint) TO app;
