-- Spec 021 Fase 2, F2 (T2.2 e T2.3): convite por CPF (Django `convidar_por_cpf`, `servidor/permissao/convite.py:118-184`,
-- e `criar_pessoa_e_conceder`, `servidor/permissao/delegacao.py:218-226`). Migração aditiva (AGENTS §Código; spec 009 R4 e
-- R5): nada é removido, renomeado ou estreitado. Não edita 0001 a 0012.
--
-- O papel app não ganha INSERT em nenhuma tabela: pessoa, concessão e convite nascem só pelas funções abaixo. A autoridade
-- é conferida dentro delas com o contexto assinado (`app.contexto()`), e não pela aplicação, como na 0012.

-- ===== Níveis das bases (Django `NIVEL_DA_BASE`, `servidor/permissao/models.py`) =====
CREATE OR REPLACE FUNCTION app.nivel_da_base(base_alvo text)
RETURNS integer
LANGUAGE sql IMMUTABLE
AS $$
    SELECT CASE base_alvo WHEN 'usuario' THEN 1 WHEN 'tecnico' THEN 2 WHEN 'curador' THEN 3 WHEN 'administrador' THEN 4 ELSE 0 END
$$;
ALTER FUNCTION app.nivel_da_base(text) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.nivel_da_base(text) FROM PUBLIC;

-- ===== Árvore da sub-área e arquivamento (Django `alvo_de` e `escopo_arquivado`, `pode.py:168`) =====
-- Sub-área `sub` está em `raiz` ou abaixo dela (a própria, ou um descendente pelo pai).
CREATE OR REPLACE FUNCTION app.sub_area_no_ramo(sub bigint, raiz bigint)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    WITH RECURSIVE ramo AS (
        SELECT s.id, s.pai_id FROM app.sub_area s WHERE s.id = sub
        UNION ALL
        SELECT p.id, p.pai_id FROM app.sub_area p JOIN ramo r ON p.id = r.pai_id
    )
    SELECT EXISTS (SELECT 1 FROM ramo WHERE id = raiz)
$$;
ALTER FUNCTION app.sub_area_no_ramo(bigint, bigint) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.sub_area_no_ramo(bigint, bigint) FROM PUBLIC;

-- Escopo arquivado: a empresa, a fazenda ou a sub-área, ou algum ancestral da sub-área, está arquivado.
CREATE OR REPLACE FUNCTION app.escopo_arquivado_de(empresa_alvo bigint, fazenda_alvo bigint, sub_area_alvo bigint)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    SELECT EXISTS (SELECT 1 FROM app.empresa e WHERE e.id = empresa_alvo AND e.arquivada_em IS NOT NULL)
        OR EXISTS (SELECT 1 FROM app.fazenda f WHERE f.id = fazenda_alvo AND f.arquivada_em IS NOT NULL)
        OR EXISTS (
            WITH RECURSIVE ramo AS (
                SELECT s.id, s.pai_id, s.arquivada_em FROM app.sub_area s WHERE s.id = sub_area_alvo
                UNION ALL
                SELECT p.id, p.pai_id, p.arquivada_em FROM app.sub_area p JOIN ramo r ON p.id = r.pai_id
            )
            SELECT 1 FROM ramo WHERE arquivada_em IS NOT NULL
        )
$$;
ALTER FUNCTION app.escopo_arquivado_de(bigint, bigint, bigint) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.escopo_arquivado_de(bigint, bigint, bigint) FROM PUBLIC;

-- ===== Autoridade de convidar (Django `pode_conceder`, `delegacao.py:83-105`) =====
-- Lê o contexto assinado (zero linhas sem assinatura válida, então nega). Basta uma concessão da própria pessoa que cubra
-- o escopo e satisfaça todas as regras; as regras não se somam entre concessões. Administrador de plataforma passa depois
-- da checagem de cargo, escopo e arquivamento, como no Django.
-- Categoria: só Técnico e Usuário precisam ter o que concedem (D035); Administrador e Curador concedem sem ter.
-- Categoria de texto: `chave` de fábrica ou `id:<id>` (mesmo texto que `importar.rs:texto_da_categoria` grava).
-- Miolo da autoridade com a pessoa como parâmetro: `app.pode_convidar` (contexto) e o aceite do convite (0014, com o
-- convidador) chamam o mesmo código. Sem EXECUTE para app: quem chama é a função de entrada, com o dono.
CREATE OR REPLACE FUNCTION app.pode_convidar_de(
    quem bigint,
    cargo_alvo bigint, empresa_alvo bigint, fazenda_alvo bigint, sub_area_alvo bigint,
    fim_alvo timestamptz, categorias_alvo bigint[]
)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    ativo_quem boolean;
    admin_quem boolean;
    base_do_cargo text;
    concedidas text[];
    pedidas text[];
    tem_nao_delegavel boolean;
    vinculo record;
BEGIN
    IF quem IS NULL THEN
        RETURN false;
    END IF;
    -- Convidante inativo não convida nem aceita por ninguém; administrador de plataforma lido da própria pessoa.
    SELECT p.ativo, p.administrador_plataforma INTO ativo_quem, admin_quem FROM app.pessoa p WHERE p.id = quem;
    IF NOT COALESCE(ativo_quem, false) THEN
        RETURN false;
    END IF;
    admin_quem := COALESCE(admin_quem, false);
    -- Cargo da própria empresa (cargo de outra empresa não entra em concessão, `pode_conceder`:94).
    SELECT ca.base INTO base_do_cargo FROM app.cargo ca WHERE ca.id = cargo_alvo AND ca.empresa_id = empresa_alvo;
    IF base_do_cargo IS NULL THEN
        RETURN false;
    END IF;
    -- O escopo existe e é da empresa (chave composta do banco, `convite.sql` 0003:113-115).
    IF fazenda_alvo IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM app.fazenda f WHERE f.id = fazenda_alvo AND f.empresa_id = empresa_alvo) THEN
        RETURN false;
    END IF;
    IF sub_area_alvo IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM app.sub_area s
         WHERE s.id = sub_area_alvo AND s.empresa_id = empresa_alvo AND s.fazenda_id = fazenda_alvo) THEN
        RETURN false;
    END IF;
    IF app.escopo_arquivado_de(empresa_alvo, fazenda_alvo, sub_area_alvo) THEN
        RETURN false;
    END IF;
    IF admin_quem THEN
        RETURN true;
    END IF;

    concedidas := ARRAY(
        SELECT p.chave FROM app.cargo_permissao cp JOIN app.permissao p ON p.id = cp.permissao_id
         WHERE cp.cargo_id = cargo_alvo);
    -- Delegável: toda permissão do cargo proposto precisa ser delegável (`memoria.catalogo[codigo]`).
    tem_nao_delegavel := EXISTS (SELECT 1 FROM app.permissao p WHERE p.chave = ANY (concedidas) AND NOT p.delegavel);
    categorias_alvo := COALESCE(categorias_alvo, '{}');
    pedidas := ARRAY(
        SELECT COALESCE(cd.chave, 'id:' || cd.id) FROM app.categoria_dado cd
         WHERE cd.id = ANY (categorias_alvo) AND cd.empresa_id = empresa_alvo);
    -- Categoria de outra empresa, ou id inexistente, não se pede: nega.
    IF cardinality(pedidas) <> (SELECT count(DISTINCT x) FROM unnest(categorias_alvo) AS x) THEN
        RETURN false;
    END IF;

    FOR vinculo IN
        SELECT c.empresa_id AS empresa, c.fazenda_id AS fazenda, c.sub_area_id AS sub_area, c.fim AS fim,
               ca.base AS base,
               ARRAY(SELECT p.chave FROM app.cargo_permissao cp JOIN app.permissao p ON p.id = cp.permissao_id
                      WHERE cp.cargo_id = c.cargo_id) AS permissoes,
               ARRAY(SELECT cc.categoria FROM app.concessao_categoria cc WHERE cc.concessao_id = c.id) AS categorias
          FROM app.concessao c
          JOIN app.cargo ca ON ca.id = c.cargo_id AND ca.empresa_id = c.empresa_id
         WHERE c.pessoa_id = quem AND c.empresa_id = empresa_alvo AND c.revogada_em IS NULL
           AND c.inicio <= now() AND (c.fim IS NULL OR c.fim > now())
    LOOP
        -- `vinculo.tem('convidar_pessoa')`: Administrador conta como todo o catálogo (D043); Curador convida sempre (D073).
        CONTINUE WHEN NOT (vinculo.base IN ('administrador', 'curador') OR 'convidar_pessoa' = ANY (vinculo.permissoes));
        -- `vinculo.cobre(alvo)`.
        CONTINUE WHEN vinculo.fazenda IS NOT NULL AND vinculo.fazenda IS DISTINCT FROM fazenda_alvo;
        CONTINUE WHEN vinculo.sub_area IS NOT NULL
                  AND (sub_area_alvo IS NULL OR NOT app.sub_area_no_ramo(sub_area_alvo, vinculo.sub_area));
        -- `_nivel_permite`: Administrador convida Administrador; os demais, só nível estritamente abaixo (R10).
        CONTINUE WHEN NOT (vinculo.base = 'administrador'
                           OR app.nivel_da_base(vinculo.base) > app.nivel_da_base(base_do_cargo));
        -- `_fim_cabe`: o acesso concedido não passa do prazo de quem concede.
        CONTINUE WHEN vinculo.fim IS NOT NULL AND (fim_alvo IS NULL OR fim_alvo > vinculo.fim);
        -- `concedidas.issubset(vinculo.permissoes)` e delegável; o Administrador fica de fora (`_concede`:68-71).
        CONTINUE WHEN vinculo.base <> 'administrador' AND (
            tem_nao_delegavel
            OR EXISTS (SELECT 1 FROM unnest(concedidas) AS x WHERE NOT x = ANY (vinculo.permissoes)));
        -- `pedidas <= vinculo.categorias`, só para Técnico e Usuário (`_concede`:73).
        CONTINUE WHEN vinculo.base IN ('tecnico', 'usuario') AND NOT (pedidas <@ vinculo.categorias);
        RETURN true;
    END LOOP;
    RETURN false;
END
$$;
ALTER FUNCTION app.pode_convidar_de(bigint, bigint, bigint, bigint, bigint, timestamptz, bigint[])
    OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.pode_convidar_de(bigint, bigint, bigint, bigint, bigint, timestamptz, bigint[])
    FROM PUBLIC;

-- Entrada do app: a pessoa vem do contexto assinado. Sem contexto, nega.
CREATE OR REPLACE FUNCTION app.pode_convidar(
    cargo_alvo bigint, empresa_alvo bigint, fazenda_alvo bigint, sub_area_alvo bigint,
    fim_alvo timestamptz, categorias_alvo bigint[]
)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    quem bigint;
BEGIN
    SELECT c.pessoa_id INTO quem FROM app.contexto() c LIMIT 1;
    RETURN app.pode_convidar_de(quem, cargo_alvo, empresa_alvo, fazenda_alvo,
                                sub_area_alvo, fim_alvo, categorias_alvo);
END
$$;
ALTER FUNCTION app.pode_convidar(bigint, bigint, bigint, bigint, timestamptz, bigint[]) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.pode_convidar(bigint, bigint, bigint, bigint, timestamptz, bigint[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.pode_convidar(bigint, bigint, bigint, bigint, timestamptz, bigint[]) TO app;

-- ===== Concessão igual (Django `concessao_igual`, `delegacao.py:120-131`) =====
-- Id de uma concessão não revogada, sem fim passado, já começada em `inicio_alvo`, com o mesmo cargo, lugar, fim e
-- categorias (ids). Nulo se não há. Usada pelo convite por CPF (abaixo) e pelo aceite (0014): uma regra só.
CREATE OR REPLACE FUNCTION app.tem_concessao_igual(
    pessoa_alvo bigint, cargo_alvo bigint, empresa_alvo bigint, fazenda_alvo bigint, sub_area_alvo bigint,
    inicio_alvo timestamptz, fim_alvo timestamptz, categorias_ids bigint[]
)
RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    SELECT c.id FROM app.concessao c
     WHERE c.pessoa_id = pessoa_alvo AND c.cargo_id = cargo_alvo AND c.empresa_id = empresa_alvo
       AND c.fazenda_id IS NOT DISTINCT FROM fazenda_alvo AND c.sub_area_id IS NOT DISTINCT FROM sub_area_alvo
       AND c.fim IS NOT DISTINCT FROM fim_alvo AND c.revogada_em IS NULL
       AND c.inicio <= inicio_alvo AND (c.fim IS NULL OR c.fim > now())
       AND (SELECT array_agg(cc.categoria ORDER BY cc.categoria) FROM app.concessao_categoria cc
             WHERE cc.concessao_id = c.id)
           IS NOT DISTINCT FROM
           (SELECT array_agg(t ORDER BY t) FROM (
                SELECT COALESCE(cd.chave, 'id:' || cd.id) AS t FROM app.categoria_dado cd
                 WHERE cd.id = ANY (categorias_ids)) AS textos)
     LIMIT 1
$$;
ALTER FUNCTION app.tem_concessao_igual(bigint, bigint, bigint, bigint, bigint, timestamptz, timestamptz, bigint[])
    OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.tem_concessao_igual(bigint, bigint, bigint, bigint, bigint, timestamptz, timestamptz, bigint[])
    FROM PUBLIC;

-- ===== Cota de convites de quem convida (Django `convite.py:70-81`) =====
-- 50 convites ou pessoas criadas na última hora. Lê a pessoa do contexto assinado, sem id de parâmetro. Sem contexto,
-- recusa (42501). A rota web chama antes do hash (para não gastar vaga do semáforo); a gravação chama de novo, sob trava.
CREATE OR REPLACE FUNCTION app.cota_convites_esgotada()
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
    quem bigint;
BEGIN
    SELECT c.pessoa_id INTO quem FROM app.contexto() c LIMIT 1;
    IF quem IS NULL THEN
        RAISE EXCEPTION 'cota_convites_esgotada: sem contexto de pessoa' USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN (SELECT count(*) FROM app.convite cv WHERE cv.convidado_por_id = quem AND cv.criado_em > now() - interval '1 hour')
         + (SELECT count(*) FROM app.evento_auditoria ea
             WHERE ea.acao = 'pessoa_criada' AND ea.pessoa_id = quem AND ea.criado_em > now() - interval '1 hour') >= 50;
END
$$;
ALTER FUNCTION app.cota_convites_esgotada() OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.cota_convites_esgotada() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.cota_convites_esgotada() TO app;

-- ===== Convidar por CPF (Django `_convidar_numa_transacao`, `_registrar` e `criar_pessoa_e_conceder`) =====
-- Ordem de travas do Django: pessoa existente, escopo, cargo (compartilhada), autoridade de novo, categoria, cota.
-- Limites (`convite.py:34-41`): validade 7 dias; reenvio com 60 s e no máximo 4 e-mails; 50 convites por hora por quem convida,
-- contando convite e pessoa criada na última hora. A auditoria não entra aqui: a camada Rust grava na mesma transação,
-- com o contrato da allowlist (`dominio::auditoria`). A exceção é `pessoa_criada`, gravada aqui: a cota conta por ela e
-- não pode depender de a camada Rust auditar. Devolve `substituidos` para a auditoria de cancelamento.
-- Situações: 'nova' (CPF novo: pessoa, concessão e link de criar senha, 24 h), 'convite' (CPF já existe: convite pendente),
-- 'repetido' (mesmo convite pendente: nada muda) e 'ja_tem' (a pessoa já tem o acesso: nada a enviar).
CREATE OR REPLACE FUNCTION app.convidar_por_cpf(
    cargo_alvo bigint, empresa_alvo bigint, fazenda_alvo bigint, sub_area_alvo bigint,
    inicio_alvo timestamptz, fim_alvo timestamptz, categorias_alvo bigint[],
    nome_destino text, email_destino text, cpf_busca_destino text, cpf_cifrado_destino bytea,
    hash_segredo_destino text
)
RETURNS TABLE (
    situacao text, id_pessoa bigint, id_convite bigint, id_concessao bigint, substituidos bigint[],
    destino_nome text, destino_email text, empresa_nome text, cargo_nome text, validade text
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    quem bigint;
    base_do_cargo text;
    nome_do_cargo text;
    nome_da_empresa text;
    pessoa_existente bigint;
    pessoa_nova bigint;
    concessao_nova bigint;
    convite_novo bigint;
    expira timestamptz;
    ja_tem boolean := false;
    repetido boolean := false;
    envios_anteriores integer := 0;
    cancelados bigint[] := '{}';
    pendente record;
    ativas integer;
    categorias_ordenadas bigint[];
BEGIN
    SELECT c.pessoa_id INTO quem FROM app.contexto() c LIMIT 1;
    IF quem IS NULL THEN
        RAISE EXCEPTION 'convidar_por_cpf: sem contexto de pessoa' USING ERRCODE = 'insufficient_privilege';
    END IF;
    -- Fim depois do início, e o início nunca antes de agora: GREATEST ignora NULL, então sem início o começo é agora
    -- (Django `api.py:46-51`). A mesma regra da rota (`web/src/convidar.rs:periodos`).
    IF fim_alvo IS NOT NULL AND fim_alvo <= GREATEST(inicio_alvo, now()) THEN
        RAISE EXCEPTION 'periodo_invalido' USING ERRCODE = 'check_violation';
    END IF;
    categorias_alvo := COALESCE(categorias_alvo, '{}');
    categorias_ordenadas := ARRAY(SELECT DISTINCT x FROM unnest(categorias_alvo) AS x ORDER BY x);

    -- Pessoa existente, depois o escopo, depois o cargo: a mesma ordem de `conceder` (`delegacao.py:139-152`).
    SELECT p.id INTO pessoa_existente FROM app.pessoa p WHERE p.cpf_busca = cpf_busca_destino FOR NO KEY UPDATE;
    IF sub_area_alvo IS NOT NULL THEN
        PERFORM 1 FROM app.sub_area s WHERE s.id = sub_area_alvo FOR NO KEY UPDATE;
    ELSIF fazenda_alvo IS NOT NULL THEN
        PERFORM 1 FROM app.fazenda f WHERE f.id = fazenda_alvo FOR NO KEY UPDATE;
    ELSE
        PERFORM 1 FROM app.empresa e WHERE e.id = empresa_alvo FOR NO KEY UPDATE;
    END IF;
    PERFORM pg_advisory_xact_lock_shared((49344::bigint << 32) | (cargo_alvo & 4294967295::bigint));

    IF NOT app.pode_convidar(cargo_alvo, empresa_alvo, fazenda_alvo, sub_area_alvo, fim_alvo, categorias_alvo) THEN
        RAISE EXCEPTION 'convidar_por_cpf: sem autoridade' USING ERRCODE = 'insufficient_privilege';
    END IF;

    SELECT ca.base, ca.nome INTO base_do_cargo, nome_do_cargo
      FROM app.cargo ca WHERE ca.id = cargo_alvo AND ca.empresa_id = empresa_alvo;
    SELECT e.nome INTO nome_da_empresa FROM app.empresa e WHERE e.id = empresa_alvo;
    IF cardinality(categorias_ordenadas) > 0 AND base_do_cargo NOT IN ('tecnico', 'usuario') THEN
        RAISE EXCEPTION 'categoria_incompativel' USING ERRCODE = 'check_violation';
    END IF;
    -- Categoria ativa da empresa, sob trava de leitura: arquivar espera a gravação (`delegacao.py:166-176`).
    SELECT count(*) INTO ativas FROM (
        SELECT 1 FROM app.categoria_dado cd
         WHERE cd.id = ANY (categorias_ordenadas) AND cd.empresa_id = empresa_alvo AND cd.arquivada_em IS NULL
         FOR SHARE) AS travadas;
    IF ativas <> cardinality(categorias_ordenadas) THEN
        RAISE EXCEPTION 'categoria_arquivada' USING ERRCODE = 'check_violation';
    END IF;

    -- Cota por quem convida (`convite.py:70-81`): trava consultiva por remetente, depois a contagem.
    PERFORM pg_advisory_xact_lock(5301, quem::integer);
    IF app.cota_convites_esgotada() THEN
        RAISE EXCEPTION 'convites_demais' USING ERRCODE = 'check_violation';
    END IF;

    -- CPF novo: pessoa sem senha com link de criar senha, auditoria `pessoa_criada` (conta na cota de quem convida, `convite.py:70-81`)
    -- e concessão do cargo (aceite implícito, `delegacao.py:179-191`). Colisão de CPF (outra transação criou a pessoa):
    -- o unique_violation sai sem tratar aqui. A transação aborta, solta escopo e cargo, e a camada Rust refaz uma vez com
    -- a pessoa travada primeiro (`convite.py:149-156`, Sourcery PR #32). Tratar aqui segurava escopo e cargo enquanto
    -- esperava a pessoa, o ciclo que o Django evitou.
    IF pessoa_existente IS NULL THEN
        pessoa_nova := nextval(pg_get_serial_sequence('app.pessoa', 'id'));
        -- Sem senha: senha_hash vazio (login recusa), e o link de criar senha (24 h, uso único) vai por e-mail.
        INSERT INTO app.pessoa (id, cpf, senha_hash, cpf_busca, cpf_cifrado, nome, email,
                                deve_trocar_senha, senha_temporaria_ate, empresa_origem_id)
        VALUES (pessoa_nova, 'removido:' || pessoa_nova, '', cpf_busca_destino, cpf_cifrado_destino,
                nome_destino, email_destino, true, NULL, empresa_alvo);
        INSERT INTO app.pedido_redefinicao (pessoa_id, hash_segredo, solicitado_por_id, expira_em, finalidade)
        VALUES (pessoa_nova, hash_segredo_destino, quem, now() + interval '24 hours', 'criacao');
        INSERT INTO app.evento_auditoria (pessoa_id, acao, detalhe, alvo_tipo, alvo_id, empresa_id)
        VALUES (quem, 'pessoa_criada', '{}'::jsonb, 'Pessoa', pessoa_nova, empresa_alvo);
        INSERT INTO app.concessao (pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id, inicio, fim, concedida_por_id)
        VALUES (pessoa_nova, empresa_alvo, fazenda_alvo, sub_area_alvo, cargo_alvo,
                COALESCE(inicio_alvo, now()), fim_alvo, quem)
        RETURNING id INTO concessao_nova;
        INSERT INTO app.concessao_categoria (concessao_id, categoria)
        SELECT concessao_nova, COALESCE(cd.chave, 'id:' || cd.id)
          FROM app.categoria_dado cd WHERE cd.id = ANY (categorias_ordenadas);
        RETURN QUERY SELECT 'nova'::text, pessoa_nova, NULL::bigint, concessao_nova, '{}'::bigint[],
                            nome_destino, email_destino, nome_da_empresa, nome_do_cargo, NULL::text;
        RETURN;
    END IF;

    -- CPF já cadastrado: sem concessão, grava convite pendente (`convite.py:84-115`).
    ja_tem := app.tem_concessao_igual(pessoa_existente, cargo_alvo, empresa_alvo, fazenda_alvo, sub_area_alvo,
                                      COALESCE(inicio_alvo, now()), fim_alvo, categorias_ordenadas) IS NOT NULL;

    FOR pendente IN
        SELECT cv.id, cv.inicio, cv.fim, cv.envios, cv.enviado_em,
               ARRAY(SELECT x.categoria_id FROM app.convite_categoria x WHERE x.convite_id = cv.id
                      ORDER BY x.categoria_id) AS categorias
          FROM app.convite cv
         WHERE cv.pessoa_id = pessoa_existente AND cv.convidado_por_id = quem AND cv.cargo_id = cargo_alvo
           AND cv.empresa_id = empresa_alvo AND cv.fazenda_id IS NOT DISTINCT FROM fazenda_alvo
           AND cv.sub_area_id IS NOT DISTINCT FROM sub_area_alvo
           AND cv.aceito_em IS NULL AND cv.recusado_em IS NULL AND cv.cancelado_em IS NULL
           AND cv.expira_em > now() AND (cv.fim IS NULL OR cv.fim > now())
         ORDER BY cv.id
    LOOP
        -- Mesmo convite repetido não empilha linha nem renova a validade.
        IF pendente.inicio IS NOT DISTINCT FROM inicio_alvo AND pendente.fim IS NOT DISTINCT FROM fim_alvo
           AND pendente.categorias = categorias_ordenadas THEN
            repetido := true;
            EXIT;
        END IF;
        -- Substituir manda outro e-mail: herda o intervalo e o teto de envios do reenvio (`_exigir_pode_enviar`).
        IF NOT ja_tem THEN
            IF pendente.envios >= 4 THEN
                RAISE EXCEPTION 'reenvio_esgotado' USING ERRCODE = 'check_violation';
            END IF;
            IF now() - pendente.enviado_em < interval '60 seconds' THEN
                RAISE EXCEPTION 'reenvio_cedo' USING ERRCODE = 'check_violation';
            END IF;
            envios_anteriores := pendente.envios;
        END IF;
        UPDATE app.convite SET cancelado_em = now() WHERE id = pendente.id;
        cancelados := cancelados || pendente.id;
    END LOOP;

    IF repetido OR ja_tem THEN
        RETURN QUERY SELECT CASE WHEN repetido THEN 'repetido' ELSE 'ja_tem' END::text, pessoa_existente,
                            NULL::bigint, NULL::bigint, cancelados,
                            NULL::text, NULL::text, NULL::text, NULL::text, NULL::text;
        RETURN;
    END IF;

    INSERT INTO app.convite (pessoa_id, convidado_por_id, cargo_id, empresa_id, fazenda_id, sub_area_id, inicio, fim,
                             empresa_nome, cargo_nome, expira_em, enviado_em, envios)
    VALUES (pessoa_existente, quem, cargo_alvo, empresa_alvo, fazenda_alvo, sub_area_alvo, inicio_alvo, fim_alvo,
            nome_da_empresa, nome_do_cargo, now() + interval '7 days', now(), (envios_anteriores + 1)::smallint)
    RETURNING id, expira_em INTO convite_novo, expira;
    INSERT INTO app.convite_categoria (empresa_id, convite_id, categoria_id)
    SELECT empresa_alvo, convite_novo, x FROM unnest(categorias_ordenadas) AS x;

    RETURN QUERY SELECT 'convite'::text, pessoa_existente, convite_novo, NULL::bigint, cancelados,
                        (SELECT p.nome FROM app.pessoa p WHERE p.id = pessoa_existente),
                        (SELECT p.email FROM app.pessoa p WHERE p.id = pessoa_existente),
                        nome_da_empresa, nome_do_cargo,
                        to_char(expira AT TIME ZONE 'America/Sao_Paulo', 'DD/MM/YYYY');
END
$$;
ALTER FUNCTION app.convidar_por_cpf(bigint, bigint, bigint, bigint, timestamptz, timestamptz, bigint[],
                                    text, text, text, bytea, text) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.convidar_por_cpf(bigint, bigint, bigint, bigint, timestamptz, timestamptz, bigint[],
                                            text, text, text, bytea, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.convidar_por_cpf(bigint, bigint, bigint, bigint, timestamptz, timestamptz, bigint[],
                                               text, text, text, bytea, text) TO app;
