-- Spec 021 Fase 2, F4 (T2.4): convites enviados, listar, cancelar e reenviar (Django `permissao.convite.convites_enviados`,
-- `cancelar` e `reenviar`, `servidor/permissao/convite.py`, e `api.py:343-364`). Migração aditiva (AGENTS §Código; spec 009
-- R4 e R5): só cria funções, nada é removido ou estreitado. Não edita 0001 a 0014.
--
-- Quem convida é o contexto assinado. Ele vê e mexe só nos próprios convites (`convidado_por_id`), e só nos lugares onde
-- ainda convida: `app.convida_no_lugar` (abaixo), que pede só a permissão `convidar_pessoa` (ou cargo Administrador ou
-- Curador) numa concessão vigente, no escopo do lugar. Sem nível, sem fim do acesso e sem categoria: quem foi rebaixado
-- ou cuja concessão acaba antes do convite segue com a lista, o cancelar e o reenvio, como no Django. Escopo arquivado
-- aparece na lista, mas cancelar e reenviar negam (`app.escopo_arquivado_de`). Convite de outra pessoa, inexistente e
-- sem autoridade dão `convite_nao_encontrado` (P0002). Pessoa inativa não lista nada e não muda nada. Convite de CPF
-- novo não existe aqui: ele não vira convite pendente. A auditoria (`convite_cancelado`, `convite_criado` com `reenvio`)
-- é gravada pela camada Rust na mesma transação, com o contrato da allowlist. O e-mail do reenvio sai depois do commit,
-- na camada web.

-- Pode convidar no lugar (Django `unir_escopos(quem, 'convidar_pessoa')`, `pode.py:82-91`): pessoa ativa que é
-- administrador de plataforma, ou que tem concessão vigente (não revogada, já começou, fim aberto ou no futuro) na empresa
-- com cargo Administrador ou Curador (D043, D073) ou com a permissão `convidar_pessoa`, e cujo escopo (fazenda e sub-área
-- nulas, ou que cobrem o alvo) alcança o lugar. Auxiliar: quem chama é a função de entrada, com o dono; sem EXECUTE para app.
CREATE OR REPLACE FUNCTION app.convida_no_lugar(quem bigint, empresa_alvo bigint, fazenda_alvo bigint, sub_area_alvo bigint)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    SELECT EXISTS (
            SELECT 1 FROM app.pessoa p
             WHERE p.id = quem AND COALESCE(p.ativo, false) AND COALESCE(p.administrador_plataforma, false))
        OR EXISTS (
            SELECT 1
              FROM app.pessoa p
              JOIN app.concessao c ON c.pessoa_id = p.id AND c.empresa_id = empresa_alvo
              JOIN app.cargo ca ON ca.id = c.cargo_id AND ca.empresa_id = c.empresa_id
             WHERE p.id = quem AND COALESCE(p.ativo, false)
               AND c.revogada_em IS NULL AND c.inicio <= now() AND (c.fim IS NULL OR c.fim > now())
               AND (ca.base IN ('administrador', 'curador')
                    OR EXISTS (SELECT 1 FROM app.cargo_permissao cp
                                 JOIN app.permissao pm ON pm.id = cp.permissao_id
                                WHERE cp.cargo_id = c.cargo_id AND pm.chave = 'convidar_pessoa'))
               AND (c.fazenda_id IS NULL OR c.fazenda_id = fazenda_alvo)
               AND (c.sub_area_id IS NULL
                    OR (sub_area_alvo IS NOT NULL AND app.sub_area_no_ramo(sub_area_alvo, c.sub_area_id))))
$$;
ALTER FUNCTION app.convida_no_lugar(bigint, bigint, bigint, bigint) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.convida_no_lugar(bigint, bigint, bigint, bigint) FROM PUBLIC;

-- Convites enviados de quem chama: sem resposta, com fim no futuro ou aberto, e vencidos há menos de 30 dias (Django
-- `RETENCAO_DE_VENCIDOS`). Datas em UTC. Não traz a pessoa convidada (R24). `vencido` é o prazo do convite já passado.
CREATE OR REPLACE FUNCTION app.convites_enviados()
RETURNS TABLE (id bigint, cargo_nome text, empresa_nome text, criado_em text, expira_em text, vencido boolean)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    SELECT cv.id, cv.cargo_nome, cv.empresa_nome,
           to_char(cv.criado_em AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
           to_char(cv.expira_em AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
           cv.expira_em <= now()
      FROM app.convite cv
     WHERE cv.convidado_por_id = (SELECT c.pessoa_id FROM app.contexto() c LIMIT 1)
       AND cv.aceito_em IS NULL AND cv.recusado_em IS NULL AND cv.cancelado_em IS NULL
       AND cv.expira_em > now() - interval '30 days'
       AND (cv.fim IS NULL OR cv.fim > now())
       AND app.convida_no_lugar(cv.convidado_por_id, cv.empresa_id, cv.fazenda_id, cv.sub_area_id)
     ORDER BY cv.id
$$;
ALTER FUNCTION app.convites_enviados() OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.convites_enviados() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.convites_enviados() TO app;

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
    SELECT x.* INTO cv FROM app.convite x WHERE x.id = convite_id AND x.convidado_por_id = quem FOR UPDATE;
    IF NOT FOUND OR NOT app.convida_no_lugar(quem, cv.empresa_id, cv.fazenda_id, cv.sub_area_id)
       OR app.escopo_arquivado_de(cv.empresa_id, cv.fazenda_id, cv.sub_area_id) THEN
        RAISE EXCEPTION 'convite_nao_encontrado' USING ERRCODE = 'no_data_found';
    END IF;
    IF cv.aceito_em IS NOT NULL OR cv.recusado_em IS NOT NULL OR cv.cancelado_em IS NOT NULL THEN
        RAISE EXCEPTION 'convite_encerrado' USING ERRCODE = 'check_violation';
    END IF;
    UPDATE app.convite x SET cancelado_em = now() WHERE x.id = cv.id;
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
    expira timestamptz := now() + interval '7 days';
BEGIN
    SELECT c.pessoa_id INTO quem FROM app.contexto() c LIMIT 1;
    IF quem IS NULL THEN
        RAISE EXCEPTION 'convite_nao_encontrado' USING ERRCODE = 'no_data_found';
    END IF;
    PERFORM 1 FROM app.pessoa p WHERE p.id = quem FOR NO KEY UPDATE;
    -- Mesma trava consultiva de `app.convidar_por_cpf` (0013): a substituição lê `envios` e `enviado_em` sem travar o convite,
    -- então o reenvio tem de esperá-la, senão os dois gravam e enviam juntos (cinco envios, dois dentro de 60 s).
    PERFORM pg_advisory_xact_lock(5301, quem::integer);
    SELECT x.* INTO cv FROM app.convite x WHERE x.id = convite_id AND x.convidado_por_id = quem FOR UPDATE;
    IF NOT FOUND OR NOT app.convida_no_lugar(quem, cv.empresa_id, cv.fazenda_id, cv.sub_area_id)
       OR app.escopo_arquivado_de(cv.empresa_id, cv.fazenda_id, cv.sub_area_id) THEN
        RAISE EXCEPTION 'convite_nao_encontrado' USING ERRCODE = 'no_data_found';
    END IF;
    IF cv.aceito_em IS NOT NULL OR cv.recusado_em IS NOT NULL OR cv.cancelado_em IS NOT NULL THEN
        RAISE EXCEPTION 'convite_encerrado' USING ERRCODE = 'check_violation';
    END IF;
    IF cv.fim IS NOT NULL AND cv.fim <= now() THEN
        RAISE EXCEPTION 'convite_vencido' USING ERRCODE = 'check_violation';
    END IF;
    IF cv.envios >= 4 THEN
        RAISE EXCEPTION 'reenvio_esgotado' USING ERRCODE = 'check_violation';
    END IF;
    IF now() - cv.enviado_em < interval '60 seconds' THEN
        RAISE EXCEPTION 'reenvio_cedo' USING ERRCODE = 'check_violation';
    END IF;
    UPDATE app.convite x SET expira_em = expira, enviado_em = now(), envios = (cv.envios + 1)::smallint WHERE x.id = cv.id;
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
