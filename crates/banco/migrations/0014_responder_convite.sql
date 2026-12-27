-- Spec 021 Fase 2, F3 (T2.3): responder convite (Django `permissao.convite.convites_da_pessoa`, `aceitar`, `recusar`,
-- `_convite_aberto`; `servidor/permissao/convite.py:191-236`). Migração aditiva (AGENTS §Código; spec 009 R4 e R5): só cria
-- funções, nada é removido ou estreitado. Não edita 0001 a 0013 (a 0013 só ganhou o miolo `app.pode_convidar_de`).
--
-- Autoridade pelo contexto assinado: só a própria pessoa lê, aceita e recusa. Convite de outra pessoa e convite inexistente
-- dão a mesma resposta (`convite_nao_encontrado`). Regras de aceite (D225 em decisions.md, e o valor gravado de R7 da 021):
-- o convite vale como foi gravado; recusa se já foi respondido, se venceu, se quem convidou não pode mais conceder (inclui
-- escopo arquivado), e se uma categoria foi arquivada antes de criar concessão nova (Django `exigir_categorias_ativas`).
-- O aceite segue a ordem do Django: as duas pessoas por id crescente, convite, escopo, cargo (compartilhado), autoridade,
-- categoria, concessão. A auditoria (convite_aceito, convite_recusado, concessao_criada) é gravada pela camada Rust na
-- mesma transação, com o contrato da allowlist.

-- Convites pendentes de quem chama, como o Início lista (Django `_pendentes`, `com_fim_no_futuro`). Datas em UTC.
CREATE OR REPLACE FUNCTION app.convites_recebidos()
RETURNS TABLE (id bigint, empresa_nome text, cargo_nome text, convidado_por_nome text,
               inicio text, fim text, expira_em text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    SELECT cv.id, cv.empresa_nome, cv.cargo_nome, p.nome,
           to_char(cv.inicio AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
           to_char(cv.fim AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
           to_char(cv.expira_em AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
      FROM app.convite cv
      JOIN app.pessoa p ON p.id = cv.convidado_por_id
     WHERE cv.pessoa_id = (SELECT c.pessoa_id FROM app.contexto() c LIMIT 1)
       AND EXISTS (SELECT 1 FROM app.pessoa q WHERE q.id = cv.pessoa_id AND q.ativo)
       AND cv.aceito_em IS NULL AND cv.recusado_em IS NULL AND cv.cancelado_em IS NULL
       AND cv.expira_em > now() AND (cv.fim IS NULL OR cv.fim > now())
     ORDER BY cv.id
$$;
ALTER FUNCTION app.convites_recebidos() OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.convites_recebidos() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.convites_recebidos() TO app;

-- Aceite (Django `aceitar`, `convite.py:201-226`). Devolve a concessão (criada ou reaproveitada) e o alvo da auditoria.
CREATE OR REPLACE FUNCTION app.aceitar_convite(convite_id bigint)
RETURNS TABLE (concessao_id bigint, criada boolean, empresa_id bigint, cargo_id bigint,
               fazenda_id bigint, sub_area_id bigint, convidador_id bigint)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    quem bigint;
    dono bigint;
    pessoa_travada bigint;
    cv record;
    categorias_ids bigint[];
    concessao_igual_id bigint;
    base_cargo text;
    concessao_nova bigint;
    nova boolean := false;
BEGIN
    SELECT c.pessoa_id INTO quem FROM app.contexto() c LIMIT 1;
    IF quem IS NULL THEN
        RAISE EXCEPTION 'convite_nao_encontrado' USING ERRCODE = 'no_data_found';
    END IF;
    SELECT x.convidado_por_id INTO dono FROM app.convite x WHERE x.id = convite_id AND x.pessoa_id = quem;
    IF dono IS NULL THEN
        RAISE EXCEPTION 'convite_nao_encontrado' USING ERRCODE = 'no_data_found';
    END IF;

    -- As duas pessoas por id crescente, antes de qualquer outra trava (sem deadlock entre aceites cruzados).
    FOR pessoa_travada IN SELECT DISTINCT v FROM unnest(ARRAY[quem, dono]) AS v ORDER BY v LOOP
        PERFORM 1 FROM app.pessoa p WHERE p.id = pessoa_travada FOR NO KEY UPDATE;
    END LOOP;

    -- Pessoa inativa não responde convite (sessão aberta de quem foi desativado): mesma resposta do inexistente.
    IF NOT EXISTS (SELECT 1 FROM app.pessoa p WHERE p.id = quem AND p.ativo) THEN
        RAISE EXCEPTION 'convite_nao_encontrado' USING ERRCODE = 'no_data_found';
    END IF;

    -- Convite relido sob trava: quem cancelou, recusou ou aceitou antes desta chamada já gravou.
    SELECT x.* INTO cv FROM app.convite x WHERE x.id = convite_id AND x.pessoa_id = quem FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'convite_nao_encontrado' USING ERRCODE = 'no_data_found';
    END IF;
    IF cv.aceito_em IS NOT NULL OR cv.recusado_em IS NOT NULL OR cv.cancelado_em IS NOT NULL THEN
        RAISE EXCEPTION 'convite_encerrado' USING ERRCODE = 'check_violation';
    END IF;
    IF cv.expira_em <= now() OR (cv.fim IS NOT NULL AND cv.fim <= now()) THEN
        RAISE EXCEPTION 'convite_vencido' USING ERRCODE = 'check_violation';
    END IF;

    -- Escopo (arquivamento em curso espera esta gravação), cargo (compartilhado, como `travar_cargo`) e categorias.
    IF cv.sub_area_id IS NOT NULL THEN
        PERFORM 1 FROM app.sub_area s WHERE s.id = cv.sub_area_id FOR NO KEY UPDATE;
    ELSIF cv.fazenda_id IS NOT NULL THEN
        PERFORM 1 FROM app.fazenda f WHERE f.id = cv.fazenda_id FOR NO KEY UPDATE;
    ELSE
        PERFORM 1 FROM app.empresa e WHERE e.id = cv.empresa_id FOR NO KEY UPDATE;
    END IF;
    PERFORM pg_advisory_xact_lock_shared((49344::bigint << 32) | (cv.cargo_id & 4294967295::bigint));
    categorias_ids := ARRAY(SELECT x.categoria_id FROM app.convite_categoria x WHERE x.convite_id = cv.id
                             ORDER BY x.categoria_id ASC);
    PERFORM 1 FROM app.categoria_dado cd WHERE cd.id = ANY (categorias_ids) FOR SHARE;

    -- Autoridade de quem convidou, com a mesma regra do convite (`pode_conceder`, D225): se ele perdeu o poder, recusa.
    IF NOT app.pode_convidar_de(dono, cv.cargo_id, cv.empresa_id, cv.fazenda_id, cv.sub_area_id,
                                cv.fim, categorias_ids) THEN
        RAISE EXCEPTION 'convite_sem_autoridade' USING ERRCODE = 'check_violation';
    END IF;

    -- Categoria só em Técnico e Usuário (D035): a base do cargo pode ter virado Curador depois do envio (gatilho do Django).
    SELECT ca.base INTO base_cargo FROM app.cargo ca WHERE ca.id = cv.cargo_id;
    IF cardinality(categorias_ids) > 0 AND base_cargo NOT IN ('tecnico', 'usuario') THEN
        RAISE EXCEPTION 'categoria_incompativel' USING ERRCODE = 'check_violation';
    END IF;

    -- Concessão igual reaproveitada (Django `concessao_igual or _gravar`). Só a gravação nova confere categoria ativa.
    concessao_igual_id := app.tem_concessao_igual(quem, cv.cargo_id, cv.empresa_id, cv.fazenda_id, cv.sub_area_id,
                                                  COALESCE(cv.inicio, now()), cv.fim, categorias_ids);
    IF concessao_igual_id IS NULL THEN
        IF EXISTS (SELECT 1 FROM app.categoria_dado cd
                    WHERE cd.id = ANY (categorias_ids) AND cd.arquivada_em IS NOT NULL) THEN
            RAISE EXCEPTION 'categoria_arquivada' USING ERRCODE = 'check_violation';
        END IF;
        INSERT INTO app.concessao (pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id, inicio, fim, concedida_por_id)
        VALUES (quem, cv.empresa_id, cv.fazenda_id, cv.sub_area_id, cv.cargo_id,
                COALESCE(cv.inicio, now()), cv.fim, dono)
        RETURNING id INTO concessao_nova;
        INSERT INTO app.concessao_categoria (concessao_id, categoria)
        SELECT concessao_nova, COALESCE(cd.chave, 'id:' || cd.id)
          FROM app.categoria_dado cd WHERE cd.id = ANY (categorias_ids);
        concessao_igual_id := concessao_nova;
        nova := true;
    END IF;

    UPDATE app.convite x SET aceito_em = now() WHERE x.id = cv.id;
    RETURN QUERY SELECT concessao_igual_id, nova, cv.empresa_id, cv.cargo_id, cv.fazenda_id, cv.sub_area_id, dono;
END
$$;
ALTER FUNCTION app.aceitar_convite(bigint) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.aceitar_convite(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.aceitar_convite(bigint) TO app;

-- Recusa (Django `recusar`, `convite.py:229-236`): só a própria pessoa, convite em aberto. Não confere vencimento.
CREATE OR REPLACE FUNCTION app.recusar_convite(convite_id bigint)
RETURNS TABLE (empresa_id bigint)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    quem bigint;
    cv record;
BEGIN
    SELECT c.pessoa_id INTO quem FROM app.contexto() c LIMIT 1;
    IF quem IS NULL THEN
        RAISE EXCEPTION 'convite_nao_encontrado' USING ERRCODE = 'no_data_found';
    END IF;
    PERFORM 1 FROM app.pessoa p WHERE p.id = quem FOR NO KEY UPDATE;
    IF NOT EXISTS (SELECT 1 FROM app.pessoa p WHERE p.id = quem AND p.ativo) THEN
        RAISE EXCEPTION 'convite_nao_encontrado' USING ERRCODE = 'no_data_found';
    END IF;
    SELECT x.* INTO cv FROM app.convite x WHERE x.id = convite_id AND x.pessoa_id = quem FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'convite_nao_encontrado' USING ERRCODE = 'no_data_found';
    END IF;
    IF cv.aceito_em IS NOT NULL OR cv.recusado_em IS NOT NULL OR cv.cancelado_em IS NOT NULL THEN
        RAISE EXCEPTION 'convite_encerrado' USING ERRCODE = 'check_violation';
    END IF;
    UPDATE app.convite x SET recusado_em = now() WHERE x.id = cv.id;
    RETURN QUERY SELECT cv.empresa_id;
END
$$;
ALTER FUNCTION app.recusar_convite(bigint) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.recusar_convite(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.recusar_convite(bigint) TO app;
