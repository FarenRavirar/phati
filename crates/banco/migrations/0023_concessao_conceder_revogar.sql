-- Spec 021 Fase 4, T4.2 e T4.3 (concessões e revogação; Django `permissao.delegacao.conceder`, `revogar_concessao` e
-- `pessoas_paginas.revogar`). Migração aditiva (AGENTS §Código; spec 009 R4 e R5): só cria índices e funções, nada é
-- removido ou estreitado. A pessoa que age vem do contexto assinado (`app.contexto()`), como em 0013 e 0021. Conceder usa
-- `app.pode_convidar_de` (Django `_concede`: convidar_pessoa, nível, delegável, escopo, categoria e prazo). Revogar usa
-- `app.pode_revogar_de` (Django `_pode_revogar`: revogar_acesso, escopo e nível; sem as regras de conceder). A auditoria (`concessao_criada`, `concessao_revogada`) é gravada pela camada Rust na mesma transação, com o
-- contrato da allowlist (`dominio::auditoria`).
--
-- Erros por mensagem (a camada Rust traduz): `concessao_nao_encontrada` (P0002) vale para inexistente e fora do escopo,
-- a mesma resposta; `titular_protegido`, `concessao_ja_revogada`, `periodo_invalido`, `categoria_incompativel` e
-- `categoria_arquivada` (23514 ou 42501 conforme o caso); `sem_autoridade` (42501) na concessão nova.

-- Índices das chaves estrangeiras de concessão que não tinham índice (a FK sem índice trava o DELETE/UPDATE da
-- pessoa e da empresa e faz varredura nas consultas por cargo e por quem concedeu ou revogou).
CREATE INDEX IF NOT EXISTS concessao_concedida_por_idx ON app.concessao (concedida_por_id);
CREATE INDEX IF NOT EXISTS concessao_revogada_por_idx ON app.concessao (revogada_por_id);
CREATE INDEX IF NOT EXISTS concessao_empresa_cargo_idx ON app.concessao (empresa_id, cargo_id);

-- Concede o cargo a uma pessoa, no escopo (empresa inteira, fazenda ou sub-área), com categorias e período opcionais.
-- Idempotente: se a mesma concessão já está vigente (`app.tem_concessao_igual`), devolve a existente com `criada` falso e
-- não grava nada. Quem concede precisa ter a autoridade completa do cargo proposto (`pode_convidar_de`).
CREATE OR REPLACE FUNCTION app.conceder_acesso(
    pessoa_alvo bigint, cargo_alvo bigint, empresa_alvo bigint, fazenda_alvo bigint, sub_area_alvo bigint,
    inicio_alvo timestamptz, fim_alvo timestamptz, categorias_alvo bigint[]
)
RETURNS TABLE (concessao_id bigint, criada boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    quem bigint;
    base_do_cargo text;
    ativas integer;
    existente bigint;
    nova bigint;
    inicio_efetivo timestamptz;
BEGIN
    SELECT c.pessoa_id INTO quem FROM app.contexto() c LIMIT 1;
    IF quem IS NULL THEN
        RAISE EXCEPTION 'conceder_acesso: sem contexto de pessoa' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF fim_alvo IS NOT NULL AND inicio_alvo IS NOT NULL AND fim_alvo <= inicio_alvo THEN
        RAISE EXCEPTION 'periodo_invalido' USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM app.pessoa p WHERE p.id = pessoa_alvo AND p.ativo) THEN
        RAISE EXCEPTION 'pessoa_nao_encontrada' USING ERRCODE = 'P0002';
    END IF;
    -- Alcance de quem concede = o `conceder` da lista de pessoas (`app.pessoas_concediveis`, o mesmo do GET /pessoas).
    -- Pessoa fora dele (outra empresa, ou sem concessão coberta nem origem na empresa de quem concede) é a mesma
    -- resposta de inexistente: nada é gravado e nada é auditado.
    IF NOT EXISTS (SELECT 1 FROM app.pessoas_concediveis(empresa_alvo, ARRAY[pessoa_alvo])) THEN
        RAISE EXCEPTION 'pessoa_nao_encontrada' USING ERRCODE = 'P0002';
    END IF;
    -- Pessoa, depois escopo, depois cargo, com FOR NO KEY UPDATE: a mesma ordem de `convidar_por_cpf` (0013, linhas
    -- 292-299). Sem essa trava, dois conceder iguais simultâneos passam por `tem_concessao_igual` e gravam duas linhas.
    PERFORM 1 FROM app.pessoa p WHERE p.id = pessoa_alvo FOR NO KEY UPDATE;
    IF sub_area_alvo IS NOT NULL THEN
        PERFORM 1 FROM app.sub_area s WHERE s.id = sub_area_alvo FOR NO KEY UPDATE;
    ELSIF fazenda_alvo IS NOT NULL THEN
        PERFORM 1 FROM app.fazenda f WHERE f.id = fazenda_alvo FOR NO KEY UPDATE;
    ELSE
        PERFORM 1 FROM app.empresa e WHERE e.id = empresa_alvo FOR NO KEY UPDATE;
    END IF;
    PERFORM 1 FROM app.cargo ca WHERE ca.id = cargo_alvo AND ca.empresa_id = empresa_alvo FOR NO KEY UPDATE;
    -- Trava compartilhada por cargo, a mesma de `convidar_por_cpf`: arquivar o cargo espera a gravação.
    PERFORM pg_advisory_xact_lock_shared((49344::bigint << 32) | (cargo_alvo & 4294967295::bigint));
    IF NOT app.pode_convidar_de(quem, cargo_alvo, empresa_alvo, fazenda_alvo, sub_area_alvo, fim_alvo, categorias_alvo) THEN
        RAISE EXCEPTION 'sem_autoridade' USING ERRCODE = 'insufficient_privilege';
    END IF;
    SELECT ca.base INTO base_do_cargo FROM app.cargo ca WHERE ca.id = cargo_alvo AND ca.empresa_id = empresa_alvo;
    IF cardinality(COALESCE(categorias_alvo, '{}')) > 0 AND base_do_cargo NOT IN ('tecnico', 'usuario') THEN
        RAISE EXCEPTION 'categoria_incompativel' USING ERRCODE = 'check_violation';
    END IF;
    SELECT count(*) INTO ativas FROM (
        SELECT 1 FROM app.categoria_dado cd
         WHERE cd.id = ANY (COALESCE(categorias_alvo, '{}')) AND cd.empresa_id = empresa_alvo AND cd.arquivada_em IS NULL
         FOR SHARE) AS travadas;
    IF ativas <> cardinality(COALESCE(categorias_alvo, '{}')) THEN
        RAISE EXCEPTION 'categoria_arquivada' USING ERRCODE = 'check_violation';
    END IF;

    inicio_efetivo := COALESCE(inicio_alvo, now());
    existente := app.tem_concessao_igual(pessoa_alvo, cargo_alvo, empresa_alvo, fazenda_alvo, sub_area_alvo,
                                         inicio_efetivo, fim_alvo, COALESCE(categorias_alvo, '{}'));
    IF existente IS NOT NULL THEN
        RETURN QUERY SELECT existente, false;
        RETURN;
    END IF;

    INSERT INTO app.concessao (pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id, inicio, fim, concedida_por_id)
    VALUES (pessoa_alvo, empresa_alvo, fazenda_alvo, sub_area_alvo, cargo_alvo, inicio_efetivo, fim_alvo, quem)
    RETURNING id INTO nova;
    INSERT INTO app.concessao_categoria (concessao_id, categoria)
    SELECT nova, COALESCE(cd.chave, 'id:' || cd.id)
      FROM app.categoria_dado cd WHERE cd.id = ANY (COALESCE(categorias_alvo, '{}'));
    RETURN QUERY SELECT nova, true;
END
$$;

-- Autoridade de revogar (Django `delegacao._pode_revogar`, mantenedor 2026-10-29). Plataforma sempre; senão, uma concessão
-- vigente de quem que (a) tem `revogar_acesso` (Administrador e Curador por delegação, D073; os demais pela permissão do
-- cargo), (b) cobre a concessão alvo (empresa; fazenda; sub-área pelo ramo) e (c) tem nível acima do cargo alvo, ou é
-- Administrador. Não pede `convidar_pessoa`, permissão delegável, categoria nem prazo: são regras de conceder.
-- Auxiliar, sem EXECUTE para app (só a revogação e a leitura chamam).
CREATE OR REPLACE FUNCTION app.pode_revogar_de(quem bigint, cargo_alvo bigint, empresa_alvo bigint,
                                               fazenda_alvo bigint, sub_area_alvo bigint)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    ativo_quem boolean;
    admin_quem boolean;
    base_do_cargo text;
BEGIN
    IF quem IS NULL THEN
        RETURN false;
    END IF;
    SELECT p.ativo, p.administrador_plataforma INTO ativo_quem, admin_quem FROM app.pessoa p WHERE p.id = quem;
    IF NOT COALESCE(ativo_quem, false) THEN
        RETURN false;
    END IF;
    IF COALESCE(admin_quem, false) THEN
        RETURN true;
    END IF;
    SELECT ca.base INTO base_do_cargo FROM app.cargo ca WHERE ca.id = cargo_alvo AND ca.empresa_id = empresa_alvo;
    IF base_do_cargo IS NULL THEN
        RETURN false;
    END IF;
    RETURN EXISTS (
        SELECT 1
          FROM app.concessao c
          JOIN app.cargo ca ON ca.id = c.cargo_id AND ca.empresa_id = c.empresa_id
         WHERE c.pessoa_id = quem AND c.empresa_id = empresa_alvo
           AND c.revogada_em IS NULL AND c.inicio <= now() AND (c.fim IS NULL OR c.fim > now())
           AND (ca.base IN ('administrador', 'curador') OR EXISTS (
                SELECT 1 FROM app.cargo_permissao cp JOIN app.permissao pm ON pm.id = cp.permissao_id
                 WHERE cp.cargo_id = ca.id AND cp.revogada_em IS NULL AND pm.chave = 'revogar_acesso'))
           AND (c.fazenda_id IS NULL OR c.fazenda_id = fazenda_alvo)
           AND (c.sub_area_id IS NULL OR (sub_area_alvo IS NOT NULL AND app.sub_area_no_ramo(sub_area_alvo, c.sub_area_id)))
           AND (ca.base = 'administrador' OR app.nivel_da_base(ca.base) > app.nivel_da_base(base_do_cargo)));
END
$$;

-- Revoga a concessão: grava `revogada_em` e `revogada_por_id`, sem apagar a linha. Quem revoga precisa de
-- `app.pode_revogar_de`; sem ela, a resposta é a de concessão inexistente. O Administrador titular da empresa inteira é
-- protegido. Devolve a pessoa e a empresa para a auditoria da camada Rust (o motivo, sanitizado, entra lá).
CREATE OR REPLACE FUNCTION app.revogar_concessao_acesso(concessao_alvo bigint)
RETURNS TABLE (pessoa_id bigint, empresa_id bigint)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    quem bigint;
    alvo record;
    base_do_cargo text;
    titular bigint;
BEGIN
    SELECT c.pessoa_id INTO quem FROM app.contexto() c LIMIT 1;
    IF quem IS NULL THEN
        RAISE EXCEPTION 'revogar_concessao_acesso: sem contexto de pessoa' USING ERRCODE = 'insufficient_privilege';
    END IF;
    SELECT * INTO alvo FROM app.concessao c WHERE c.id = concessao_alvo FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'concessao_nao_encontrada' USING ERRCODE = 'P0002';
    END IF;
    SELECT ca.base INTO base_do_cargo FROM app.cargo ca WHERE ca.id = alvo.cargo_id;
    IF NOT app.pode_revogar_de(quem, alvo.cargo_id, alvo.empresa_id, alvo.fazenda_id, alvo.sub_area_id) THEN
        RAISE EXCEPTION 'concessao_nao_encontrada' USING ERRCODE = 'P0002';
    END IF;
    SELECT e.titular_id INTO titular FROM app.empresa e WHERE e.id = alvo.empresa_id;
    IF alvo.fazenda_id IS NULL AND base_do_cargo = 'administrador' AND alvo.pessoa_id = titular THEN
        RAISE EXCEPTION 'titular_protegido' USING ERRCODE = 'check_violation';
    END IF;
    IF alvo.revogada_em IS NOT NULL THEN
        RAISE EXCEPTION 'concessao_ja_revogada' USING ERRCODE = 'check_violation';
    END IF;
    UPDATE app.concessao c SET revogada_em = now(), revogada_por_id = quem WHERE c.id = alvo.id;
    RETURN QUERY SELECT alvo.pessoa_id, alvo.empresa_id;
END
$$;

-- Leitura da confirmação de revogação: o que sai com a revogação (cargo, escopo e se é o titular protegido). Quem não
-- pode revogar, ou a concessão não existe, recebe a mesma resposta de inexistente. Nada de dado de pessoa.
CREATE OR REPLACE FUNCTION app.descreve_revogacao(concessao_alvo bigint)
RETURNS TABLE (pessoa_id bigint, cargo_nome text, cargo_base text, fazenda_id bigint, sub_area_id bigint,
               titular_protegido boolean, revogada boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    quem bigint;
    alvo record;
    titular bigint;
BEGIN
    SELECT c.pessoa_id INTO quem FROM app.contexto() c LIMIT 1;
    IF quem IS NULL THEN
        RAISE EXCEPTION 'descreve_revogacao: sem contexto de pessoa' USING ERRCODE = 'insufficient_privilege';
    END IF;
    SELECT * INTO alvo FROM app.concessao c WHERE c.id = concessao_alvo;
    IF NOT FOUND OR NOT app.pode_revogar_de(quem, alvo.cargo_id, alvo.empresa_id, alvo.fazenda_id, alvo.sub_area_id) THEN
        RAISE EXCEPTION 'concessao_nao_encontrada' USING ERRCODE = 'P0002';
    END IF;
    SELECT e.titular_id INTO titular FROM app.empresa e WHERE e.id = alvo.empresa_id;
    RETURN QUERY SELECT alvo.pessoa_id, ca.nome, ca.base, alvo.fazenda_id, alvo.sub_area_id,
                        (alvo.fazenda_id IS NULL AND ca.base = 'administrador' AND alvo.pessoa_id = titular),
                        (alvo.revogada_em IS NOT NULL)
                   FROM app.cargo ca WHERE ca.id = alvo.cargo_id;
END
$$;

ALTER FUNCTION app.conceder_acesso(bigint, bigint, bigint, bigint, bigint, timestamptz, timestamptz, bigint[])
    OWNER TO phati_migracao;
ALTER FUNCTION app.revogar_concessao_acesso(bigint) OWNER TO phati_migracao;
ALTER FUNCTION app.pode_revogar_de(bigint, bigint, bigint, bigint, bigint) OWNER TO phati_migracao;
ALTER FUNCTION app.descreve_revogacao(bigint) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.pode_revogar_de(bigint, bigint, bigint, bigint, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.descreve_revogacao(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.descreve_revogacao(bigint) TO app;
REVOKE ALL ON FUNCTION app.conceder_acesso(bigint, bigint, bigint, bigint, bigint, timestamptz, timestamptz, bigint[])
    FROM PUBLIC;
REVOKE ALL ON FUNCTION app.revogar_concessao_acesso(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.conceder_acesso(bigint, bigint, bigint, bigint, bigint, timestamptz, timestamptz, bigint[])
    TO app;
GRANT EXECUTE ON FUNCTION app.revogar_concessao_acesso(bigint) TO app;
