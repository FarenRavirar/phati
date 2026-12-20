-- Spec 020 (R33): empresas e fazendas que a pessoa alcança por vínculo numa só avaliação de app.vinculos_com_base.
-- Aditiva: não altera nem remove app.fazendas_vinculadas (0003), que continua existindo. Linha com fazenda nula é
-- empresa; linha com fazenda é fazenda alcançada. Concessão de empresa inteira (fazenda nula) expande para todas as
-- fazendas da empresa, igual a app.fazendas_vinculadas. A CTE MATERIALIZED garante uma avaliação só.
CREATE OR REPLACE FUNCTION app.empresas_e_fazendas_vinculadas(pessoa bigint, agora timestamptz)
RETURNS TABLE (empresa_id bigint, fazenda_id bigint)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    WITH v AS MATERIALIZED (
        SELECT x.empresa_id, x.fazenda_id
        FROM app.vinculos_com_base(pessoa, agora) x
    )
    SELECT v.empresa_id, NULL::bigint
    FROM v
    UNION
    SELECT v.empresa_id, v.fazenda_id
    FROM v
    WHERE v.fazenda_id IS NOT NULL
    UNION
    SELECT v.empresa_id, f.id
    FROM v
    JOIN app.fazenda f ON f.empresa_id = v.empresa_id
    WHERE v.fazenda_id IS NULL
$$;
ALTER FUNCTION app.empresas_e_fazendas_vinculadas(bigint, timestamptz) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.empresas_e_fazendas_vinculadas(bigint, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.empresas_e_fazendas_vinculadas(bigint, timestamptz) TO app;
