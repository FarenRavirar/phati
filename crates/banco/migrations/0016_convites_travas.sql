-- Spec 021 Fase 2, F4 (T2.4): correção de travas de reenvio e cancelamento de convite enviado (achados da PR 223).
-- Migração aditiva (AGENTS §Código; spec 009 R4 e R5): só substitui o corpo de duas funções já criadas pela 0015, com a mesma
-- assinatura, o mesmo dono, search_path e grants. A 0015 não é editada; nada é removido ou estreitado.
-- Ordem de travas, igual à de 0013 e 0014 (`convidar_por_cpf` segura o escopo e depois grava o convite): pessoa, escopo
-- (sub-áreas do ramo, fazenda, empresa), trava consultiva do convidador (só reenvio), e só então o convite travado.
-- O convite é lido sem trava antes do escopo, para não travá-lo fora da ordem (deadlock com `convidar_por_cpf`).
-- Cancela o convite de quem chama (Django `cancelar`, `convite.py:255-267`). Ordem: só quem convidou, ainda convida ali e o
-- escopo não está arquivado (senão `convite_nao_encontrado`), depois o convite já respondido (`convite_encerrado`).
CREATE OR REPLACE FUNCTION app.cancelar_convite(convite_id bigint)
RETURNS TABLE (empresa_id bigint, pessoa_id bigint)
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
    -- Leitura sem trava: o convite só é travado depois do escopo (ordem de 0013/0014).
    SELECT x.* INTO cv FROM app.convite x WHERE x.id = convite_id AND x.convidado_por_id = quem;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'convite_nao_encontrado' USING ERRCODE = 'no_data_found';
    END IF;
    -- Mesmo bloco de travas de escopo de `app.reenviar_convite`: arquivar espera esta gravação, senão o cancelamento
    -- lê o escopo antes do arquivamento.
    PERFORM 1 FROM app.sub_area s
     WHERE s.id IN (WITH RECURSIVE ramo AS (
                        SELECT x.id, x.pai_id FROM app.sub_area x WHERE x.id = cv.sub_area_id
                        UNION ALL
                        SELECT p.id, p.pai_id FROM app.sub_area p JOIN ramo r ON p.id = r.pai_id)
                    SELECT id FROM ramo)
     ORDER BY s.id FOR NO KEY UPDATE;
    PERFORM 1 FROM app.fazenda f WHERE f.id = cv.fazenda_id FOR NO KEY UPDATE;
    PERFORM 1 FROM app.empresa e WHERE e.id = cv.empresa_id FOR NO KEY UPDATE;
    -- Relê o convite travado depois do escopo: as checagens e a gravação usam esta linha.
    SELECT x.* INTO cv FROM app.convite x WHERE x.id = convite_id AND x.convidado_por_id = quem FOR UPDATE;
    IF NOT FOUND OR NOT app.convida_no_lugar(quem, cv.empresa_id, cv.fazenda_id, cv.sub_area_id) THEN
        RAISE EXCEPTION 'convite_nao_encontrado' USING ERRCODE = 'no_data_found';
    END IF;
    IF app.escopo_arquivado_de(cv.empresa_id, cv.fazenda_id, cv.sub_area_id) THEN
        RAISE EXCEPTION 'convite_nao_encontrado' USING ERRCODE = 'no_data_found';
    END IF;
    IF cv.aceito_em IS NOT NULL OR cv.recusado_em IS NOT NULL OR cv.cancelado_em IS NOT NULL THEN
        RAISE EXCEPTION 'convite_encerrado' USING ERRCODE = 'check_violation';
    END IF;
    UPDATE app.convite x SET cancelado_em = clock_timestamp() WHERE x.id = cv.id;
    RETURN QUERY SELECT cv.empresa_id, cv.pessoa_id;
END
$$;
ALTER FUNCTION app.cancelar_convite(bigint) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.cancelar_convite(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.cancelar_convite(bigint) TO app;

-- Reenvia o convite de quem chama (Django `reenviar`, `convite.py:270-281`, e `_exigir_pode_enviar`, `convite.py:62-67`).
-- Ordem: autoridade e escopo arquivado (404), convite encerrado, período encerrado (`convite_vencido`, mesmo se o prazo do envio venceu),
-- teto de 4 envios (`reenvio_esgotado`) e 60 s entre envios (`reenvio_cedo`). Renova 7 dias, `enviado_em` e `envios + 1`.
-- Devolve o que o e-mail de convite usa; o envio é da camada web, depois do commit (falha de SMTP não desfaz).
CREATE OR REPLACE FUNCTION app.reenviar_convite(convite_id bigint)
RETURNS TABLE (empresa_id bigint, pessoa_id bigint, destino_nome text, destino_email text,
               empresa_nome text, cargo_nome text, validade text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    quem bigint;
    cv record;
    agora timestamptz;
    expira timestamptz;
BEGIN
    SELECT c.pessoa_id INTO quem FROM app.contexto() c LIMIT 1;
    IF quem IS NULL THEN
        RAISE EXCEPTION 'convite_nao_encontrado' USING ERRCODE = 'no_data_found';
    END IF;
    PERFORM 1 FROM app.pessoa p WHERE p.id = quem FOR NO KEY UPDATE;
    -- Leitura sem trava: o convite só é travado depois do escopo e da trava do convidador (ordem de 0013/0014).
    SELECT x.* INTO cv FROM app.convite x WHERE x.id = convite_id AND x.convidado_por_id = quem;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'convite_nao_encontrado' USING ERRCODE = 'no_data_found';
    END IF;
    -- Escopo travado antes da checagem de arquivamento (sub-áreas do ramo, fazenda, empresa; mesma ordem de
    -- `app.convidar_por_cpf` 0013 e `app.responder_convite` 0014). Arquivar espera esta gravação, senão o reenvio
    -- lê o escopo ainda não arquivado e grava envio num lugar que acabou de ser arquivado.
    PERFORM 1 FROM app.sub_area s
     WHERE s.id IN (WITH RECURSIVE ramo AS (
                        SELECT x.id, x.pai_id FROM app.sub_area x WHERE x.id = cv.sub_area_id
                        UNION ALL
                        SELECT p.id, p.pai_id FROM app.sub_area p JOIN ramo r ON p.id = r.pai_id)
                    SELECT id FROM ramo)
     ORDER BY s.id FOR NO KEY UPDATE;
    PERFORM 1 FROM app.fazenda f WHERE f.id = cv.fazenda_id FOR NO KEY UPDATE;
    PERFORM 1 FROM app.empresa e WHERE e.id = cv.empresa_id FOR NO KEY UPDATE;
    -- Trava consultiva do convidador, depois do escopo (mesma ordem de `app.convidar_por_cpf`, 0013): a substituição
    -- lê `envios` e `enviado_em` sem travar o convite, então o reenvio tem de esperá-la, senão os dois gravam e enviam
    -- juntos (cinco envios, dois dentro de 60 s).
    PERFORM pg_advisory_xact_lock(5301, quem::integer);
    -- Relê o convite travado: as checagens e a gravação usam esta linha.
    SELECT x.* INTO cv FROM app.convite x WHERE x.id = convite_id AND x.convidado_por_id = quem FOR UPDATE;
    -- Relógio depois das travas, não o início da transação (`now()`): o convite pode vencer ou o intervalo de 60 s
    -- passar enquanto o reenvio espera a trava. Vale para as checagens, `enviado_em` e o novo `expira_em`.
    agora := clock_timestamp();
    expira := agora + interval '7 days';
    IF NOT FOUND OR NOT app.convida_no_lugar(quem, cv.empresa_id, cv.fazenda_id, cv.sub_area_id) THEN
        RAISE EXCEPTION 'convite_nao_encontrado' USING ERRCODE = 'no_data_found';
    END IF;
    IF app.escopo_arquivado_de(cv.empresa_id, cv.fazenda_id, cv.sub_area_id) THEN
        RAISE EXCEPTION 'convite_nao_encontrado' USING ERRCODE = 'no_data_found';
    END IF;
    IF cv.aceito_em IS NOT NULL OR cv.recusado_em IS NOT NULL OR cv.cancelado_em IS NOT NULL THEN
        RAISE EXCEPTION 'convite_encerrado' USING ERRCODE = 'check_violation';
    END IF;
    IF cv.fim IS NOT NULL AND cv.fim <= agora THEN
        RAISE EXCEPTION 'convite_vencido' USING ERRCODE = 'check_violation';
    END IF;
    IF cv.envios >= 4 THEN
        RAISE EXCEPTION 'reenvio_esgotado' USING ERRCODE = 'check_violation';
    END IF;
    IF agora - cv.enviado_em < interval '60 seconds' THEN
        RAISE EXCEPTION 'reenvio_cedo' USING ERRCODE = 'check_violation';
    END IF;
    UPDATE app.convite x SET expira_em = expira, enviado_em = agora, envios = (cv.envios + 1)::smallint WHERE x.id = cv.id;
    RETURN QUERY
        -- Nome nulo (`app.pessoa.nome` aceita NULL) vira vazio, como na criação do convite (`de_linha`, `unwrap_or_default`).
        SELECT cv.empresa_id, cv.pessoa_id, COALESCE(p.nome, ''), p.email, cv.empresa_nome, cv.cargo_nome,
               to_char(expira AT TIME ZONE 'America/Sao_Paulo', 'DD/MM/YYYY')
          FROM app.pessoa p
         WHERE p.id = cv.pessoa_id;
END
$$;
ALTER FUNCTION app.reenviar_convite(bigint) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.reenviar_convite(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.reenviar_convite(bigint) TO app;
