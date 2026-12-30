-- Spec 021 Fase 4 (T4.1): a listagem de cargo devolve o nível efetivo pela base (`app.nivel_da_base(c.base)`), como o
-- Django mostra em "Nível" (`cargos_paginas.py`: `NOMES[c['base']]`). Cargo importado do Django guarda `nivel = 0`
-- (0021, comentário de `criar_cargo`), e a tela mostrava "Sem informação". Migração aditiva (AGENTS §Código; spec 009 R4
-- e R5): não edita 0001 a 0023. Mesma assinatura e devoluções da 0021.
CREATE OR REPLACE FUNCTION app.cargos_com_permissoes(empresa_ref bigint)
RETURNS TABLE (id bigint, nome text, nivel integer, de_base boolean, versao integer, permissoes text[])
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
BEGIN
    PERFORM app.exigir_acao_empresa(empresa_ref, 'gerenciar_cargo');
    RETURN QUERY
    SELECT c.id, c.nome, app.nivel_da_base(c.base), c.de_base, c.versao,
        ARRAY(SELECT p.chave FROM app.cargo_permissao cp
                JOIN app.permissao p ON p.id = cp.permissao_id
               WHERE cp.cargo_id = c.id AND cp.revogada_em IS NULL
               ORDER BY p.chave COLLATE "C")
      FROM app.cargo c
     WHERE c.empresa_id = empresa_ref
     ORDER BY c.id;
END $$;

REVOKE ALL ON FUNCTION app.cargos_com_permissoes(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.cargos_com_permissoes(bigint) TO app;
ALTER FUNCTION app.cargos_com_permissoes(bigint) OWNER TO phati_migracao;
