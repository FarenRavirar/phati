-- Grupo do painel de camadas (spec 020; Django `camadas_sinteticas.geojson`: o grupo é o tema do estudo).
-- Aditiva: coluna nula, sem backfill. Nenhuma camada do Django é importada hoje (`crates/banco/src/importar.rs`:
-- "camada_id aponta para camada/versão, que não são importadas"), então camada sem estudo fica sem grupo.
ALTER TABLE app.camada ADD COLUMN estudo_id bigint;
ALTER TABLE app.camada ADD CONSTRAINT camada_estudo_fk
    FOREIGN KEY (estudo_id, empresa_id, fazenda_id) REFERENCES app.estudo(id, empresa_id, fazenda_id);

-- O papel `app` não lê tema nem estudo (REVOKE da 0003), e não ganha SELECT neles. O nome do tema sai por esta função:
-- ela roda como dona (para ler tema e estudo) e só devolve o nome se a pessoa atual vê a fazenda do estudo
-- (`app.autorizado`, mesma regra das políticas `tema_escopo` e `estudo_escopo`). Camada sem estudo ou sem acesso: nulo.
CREATE FUNCTION app.grupo_da_camada(camada_id_busca bigint) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, app, pg_temp AS $$
    SELECT t.nome
    FROM app.camada c
    JOIN app.estudo e ON e.id = c.estudo_id AND e.empresa_id = c.empresa_id AND e.fazenda_id = c.fazenda_id
    JOIN app.tema t ON t.id = e.tema_id AND t.empresa_id = e.empresa_id
    WHERE c.id = camada_id_busca
      AND app.autorizado(e.empresa_id, e.fazenda_id, NULL, 'ver')
$$;
-- Dona phati_migracao (BYPASSRLS), como as outras funções SECURITY DEFINER das migrações 0001 a 0009.
ALTER FUNCTION app.grupo_da_camada(bigint) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.grupo_da_camada(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.grupo_da_camada(bigint) TO app;
