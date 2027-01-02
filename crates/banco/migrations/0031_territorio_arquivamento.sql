-- Spec 022 Fase 3 (T3.1 a T3.5): arquivar e desarquivar empresa, fazenda e sub-área em cascata, com o mesmo
-- identificador no ato, e convites pendentes do escopo cancelados na mesma transação (D082, Django
-- `servidor/territorio/cadastro.py:254-318`). Migração aditiva (spec 009 R4 e R5): só GRANT, política ampliada,
-- funções novas e comentários; nada é removido, renomeado ou estreitado, e não há dado carregado aqui.
--
-- As colunas arquivada_em, arquivada_por_id e arquivamento já existem desde 0003, com a checagem de coerência. O papel
-- app recebe UPDATE só nessas colunas; nome e município continuam com o GRANT da 0025. A restritiva de UPDATE da 0025
-- passa a aceitar arquivar e desarquivar: a regra fina (escrita em escopo arquivado) continua em `dominio::pode` e a
-- RLS é a segunda barreira, como nas demais escritas de território. No banco, nome e município continuam exigindo
-- `renomear` (trigger BEFORE UPDATE mais abaixo), para quem só arquiva não alterar essas colunas.
GRANT UPDATE (arquivada_em, arquivada_por_id, arquivamento) ON app.empresa TO app;
GRANT UPDATE (arquivada_em, arquivada_por_id, arquivamento) ON app.fazenda TO app;
GRANT UPDATE (arquivada_em, arquivada_por_id, arquivamento) ON app.sub_area TO app;

ALTER POLICY empresa_renomear_restritiva ON app.empresa
    USING (
        app.autorizado(id, NULL, NULL, 'renomear')
        OR app.autorizado(id, NULL, NULL, 'criar_fazenda')
        OR app.autorizado(id, NULL, NULL, 'arquivar')
        OR app.autorizado(id, NULL, NULL, 'desarquivar')
    )
    WITH CHECK (
        app.autorizado(id, NULL, NULL, 'renomear')
        OR app.autorizado(id, NULL, NULL, 'arquivar')
        OR app.autorizado(id, NULL, NULL, 'desarquivar')
    );

ALTER POLICY fazenda_renomear_restritiva ON app.fazenda
    USING (
        app.autorizado(empresa_id, id, NULL, 'renomear')
        OR app.autorizado(empresa_id, id, NULL, 'criar_sub_area')
        OR EXISTS (
            SELECT 1 FROM app.sub_area s
             WHERE s.empresa_id = fazenda.empresa_id
               AND s.fazenda_id = fazenda.id
               AND app.autorizado(s.empresa_id, s.fazenda_id, s.id, 'criar_sub_area')
        )
        OR app.autorizado(empresa_id, id, NULL, 'arquivar')
        OR app.autorizado(empresa_id, id, NULL, 'desarquivar')
    )
    WITH CHECK (
        app.autorizado(empresa_id, id, NULL, 'renomear')
        OR app.autorizado(empresa_id, id, NULL, 'arquivar')
        OR app.autorizado(empresa_id, id, NULL, 'desarquivar')
    );

ALTER POLICY sub_area_renomear_restritiva ON app.sub_area
    USING (
        app.autorizado(empresa_id, fazenda_id, id, 'renomear')
        OR app.autorizado(empresa_id, fazenda_id, id, 'criar_sub_area')
        OR app.autorizado(empresa_id, fazenda_id, id, 'arquivar')
        OR app.autorizado(empresa_id, fazenda_id, id, 'desarquivar')
    )
    WITH CHECK (
        app.autorizado(empresa_id, fazenda_id, id, 'renomear')
        OR app.autorizado(empresa_id, fazenda_id, id, 'arquivar')
        OR app.autorizado(empresa_id, fazenda_id, id, 'desarquivar')
    );

-- As políticas acima deixam arquivar e desarquivar passar o WITH CHECK, e uma política não compara a linha antiga com a
-- nova. Por isso a coluna fica na trigger: qualquer alteração fora das colunas de arquivamento exige `renomear` no alvo,
-- pela mesma função de autorização. Só roda quando a RLS se aplica ao papel corrente; dono e superusuário seguem como antes.
CREATE OR REPLACE FUNCTION app.renomear_exige_acao_de_nome()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
    permitido boolean;
BEGIN
    IF NOT row_security_active(TG_RELID::regclass) THEN
        RETURN NEW;
    END IF;
    IF (to_jsonb(NEW) - 'arquivada_em' - 'arquivada_por_id' - 'arquivamento')
       = (to_jsonb(OLD) - 'arquivada_em' - 'arquivada_por_id' - 'arquivamento') THEN
        RETURN NEW;
    END IF;
    IF TG_TABLE_NAME = 'empresa' THEN
        permitido := app.autorizado(NEW.id, NULL, NULL, 'renomear');
    ELSIF TG_TABLE_NAME = 'fazenda' THEN
        permitido := app.autorizado(NEW.empresa_id, NEW.id, NULL, 'renomear');
    ELSE
        permitido := app.autorizado(NEW.empresa_id, NEW.fazenda_id, NEW.id, 'renomear');
    END IF;
    IF NOT permitido THEN
        RAISE EXCEPTION 'alterar nome ou município exige renomear' USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
END
$$;
ALTER FUNCTION app.renomear_exige_acao_de_nome() OWNER TO phati_migracao;

CREATE TRIGGER empresa_renomear_exige_acao BEFORE UPDATE ON app.empresa
    FOR EACH ROW EXECUTE FUNCTION app.renomear_exige_acao_de_nome();
CREATE TRIGGER fazenda_renomear_exige_acao BEFORE UPDATE ON app.fazenda
    FOR EACH ROW EXECUTE FUNCTION app.renomear_exige_acao_de_nome();
CREATE TRIGGER sub_area_renomear_exige_acao BEFORE UPDATE ON app.sub_area
    FOR EACH ROW EXECUTE FUNCTION app.renomear_exige_acao_de_nome();

-- Convites pendentes que o arquivamento do alvo atinge, na mesma regra de `_convites_pendentes` do Django:
-- empresa: todos os convites da empresa; fazenda: convites da fazenda e das sub-áreas ativas dela; sub-área:
-- convites das sub-áreas ativas do ramo (a própria e as descendentes ativas). Vencidos não entram.
CREATE OR REPLACE FUNCTION app.convites_pendentes_do_escopo(
    empresa_alvo bigint,
    fazenda_alvo bigint,
    sub_area_alvo bigint,
    agora timestamptz
)
RETURNS bigint[]
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    WITH RECURSIVE ramo AS (
        SELECT s.id, s.pai_id, s.arquivada_em
          FROM app.sub_area s
         WHERE sub_area_alvo IS NOT NULL
           AND s.id = sub_area_alvo
           AND s.empresa_id = empresa_alvo
           AND s.fazenda_id = fazenda_alvo
        UNION ALL
        SELECT s.id, s.pai_id, s.arquivada_em
          FROM app.sub_area s
          JOIN ramo r ON s.pai_id = r.id
         WHERE s.empresa_id = empresa_alvo
           AND s.fazenda_id = fazenda_alvo
    ), pendentes AS (
        SELECT cv.id, cv.expira_em
          FROM app.convite cv
         WHERE cv.aceito_em IS NULL
           AND cv.recusado_em IS NULL
           AND cv.cancelado_em IS NULL
           AND (
               (fazenda_alvo IS NULL AND sub_area_alvo IS NULL AND cv.empresa_id = empresa_alvo)
               OR (
                   fazenda_alvo IS NOT NULL AND sub_area_alvo IS NULL
                   AND (
                       cv.fazenda_id = fazenda_alvo
                       OR cv.sub_area_id IN (
                           SELECT s.id FROM app.sub_area s
                            WHERE s.empresa_id = empresa_alvo
                              AND s.fazenda_id = fazenda_alvo
                              AND s.arquivada_em IS NULL
                       )
                   )
               )
               OR (
                   sub_area_alvo IS NOT NULL
                   AND cv.sub_area_id IN (SELECT r.id FROM ramo r WHERE r.arquivada_em IS NULL)
               )
           )
    )
    SELECT COALESCE(array_agg(id ORDER BY id), '{}'::bigint[])
      FROM pendentes
     WHERE expira_em > agora
$$;
ALTER FUNCTION app.convites_pendentes_do_escopo(bigint, bigint, bigint, timestamptz) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.convites_pendentes_do_escopo(bigint, bigint, bigint, timestamptz) FROM PUBLIC;

-- Leitura (cancelar = false) para a tela de confirmação e cancelamento (cancelar = true) na transação do arquivamento.
-- A autoridade é a de `arquivar` no próprio alvo, pelo contexto assinado; sem ela, recusa fechado. A tabela de
-- convite em si continua sem GRANT para o papel app: o cancelamento passa só por esta função, como nas demais
-- operações de convite da 021.
CREATE OR REPLACE FUNCTION app.convites_do_arquivamento(
    empresa_alvo bigint,
    fazenda_alvo bigint,
    sub_area_alvo bigint,
    agora timestamptz,
    cancelar boolean
)
RETURNS bigint[]
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
    pendentes bigint[];
BEGIN
    IF NOT app.autorizado(empresa_alvo, fazenda_alvo, sub_area_alvo, 'arquivar') THEN
        RAISE EXCEPTION 'convites_do_arquivamento: sem autoridade' USING ERRCODE = 'insufficient_privilege';
    END IF;
    pendentes := app.convites_pendentes_do_escopo(empresa_alvo, fazenda_alvo, sub_area_alvo, agora);
    IF cancelar AND cardinality(pendentes) > 0 THEN
        PERFORM 1 FROM app.convite cv
         WHERE cv.id = ANY(pendentes)
         ORDER BY cv.id
         FOR UPDATE;
        UPDATE app.convite cv SET cancelado_em = agora WHERE cv.id = ANY(pendentes);
    END IF;
    RETURN pendentes;
END
$$;
ALTER FUNCTION app.convites_do_arquivamento(bigint, bigint, bigint, timestamptz, boolean) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.convites_do_arquivamento(bigint, bigint, bigint, timestamptz, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.convites_do_arquivamento(bigint, bigint, bigint, timestamptz, boolean) TO app;
