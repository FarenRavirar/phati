-- Spec 021 Fase 4, T4.1 (escrita): criar e alterar cargo, criar e renomear categoria de dado (Django
-- `permissao.cargo.gerenciar_cargo` e `permissao.categorias_dado`). Migração aditiva (AGENTS §Código; spec 009 R4 e R5): só
-- cria funções, nada é removido ou estreitado. Pessoa vem do contexto assinado (`app.contexto()`), como em 0014. A
-- auditoria (`cargo_alterado`, `categoria_dado_criada`, `categoria_dado_alterada`) é gravada pela camada Rust na mesma
-- transação, com o contrato da allowlist.
--
-- Erros por mensagem (a camada Rust traduz): sem_acesso (404), sem_alcance (403), cargo_nao_encontrado e
-- categoria_nao_encontrada (404), nome_invalido, nome_repetido, permissao_invalida, base_invalida, cargo_fixo,
-- cargo_alterado_por_outra_pessoa e categoria_desatualizada (409). `sem_acesso` e `sem_alcance` levantam 42501
-- (insufficient_privilege), para que a chamada sem contexto caia no caso aceito de `funcoes_definer_0012_0017.rs`.

-- Permissão retirada de um cargo (troca em `app.alterar_cargo`) fica com `revogada_em`, sem DELETE (AGENTS §Código: migração
-- aditiva). Aditivo: coluna nula, sem default; quem não tem valor continua concedido. Toda leitura de `cargo_permissao`
-- abaixo filtra `revogada_em IS NULL`, por CREATE OR REPLACE com a mesma assinatura, corpo e atributos (dono, search_path,
-- SECURITY DEFINER e grants ficam como estavam).
ALTER TABLE app.cargo_permissao ADD COLUMN revogada_em timestamptz NULL;

CREATE OR REPLACE FUNCTION app.vinculos_da_pessoa(pessoa bigint, agora timestamptz)
RETURNS TABLE (
    concessao_id bigint, empresa_id bigint, fazenda_id bigint, sub_area_id bigint, fim timestamptz,
    permissoes text[], categorias text[]
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    SELECT c.id, c.empresa_id, c.fazenda_id, c.sub_area_id, c.fim,
        ARRAY(
            SELECT p.chave
            FROM app.cargo_permissao cp
            JOIN app.permissao p ON p.id = cp.permissao_id
            WHERE cp.cargo_id = c.cargo_id AND cp.revogada_em IS NULL
        ),
        ARRAY(
            SELECT cc.categoria
            FROM app.concessao_categoria cc
            WHERE cc.concessao_id = c.id
        )
    FROM app.concessao c
    WHERE CASE WHEN app.identidade_valida(pessoa)
          THEN current_setting('app.pessoa', true)::bigint = pessoa END
      AND c.pessoa_id = pessoa
      AND c.revogada_em IS NULL
      AND c.inicio <= agora
      AND (c.fim IS NULL OR c.fim > agora)
$$;

CREATE OR REPLACE FUNCTION app.vinculos_com_base(pessoa bigint, agora timestamptz)
RETURNS TABLE (
    concessao_id bigint, empresa_id bigint, fazenda_id bigint, sub_area_id bigint, base text,
    permissoes text[], categorias text[]
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    SELECT c.id, c.empresa_id, c.fazenda_id, c.sub_area_id, ca.base,
        ARRAY(
            SELECT p.chave
            FROM app.cargo_permissao cp
            JOIN app.permissao p ON p.id = cp.permissao_id
            WHERE cp.cargo_id = c.cargo_id AND cp.revogada_em IS NULL
        ),
        ARRAY(
            SELECT cc.categoria
            FROM app.concessao_categoria cc
            WHERE cc.concessao_id = c.id
        )
    FROM app.concessao c
    JOIN app.cargo ca ON ca.id = c.cargo_id AND ca.empresa_id = c.empresa_id
    WHERE CASE WHEN app.identidade_valida(pessoa)
          THEN current_setting('app.pessoa', true)::bigint = pessoa END
      AND c.pessoa_id = pessoa
      AND EXISTS (
          SELECT 1 FROM app.pessoa p
          WHERE p.id = c.pessoa_id AND p.ativo
      )
      AND c.revogada_em IS NULL
      AND c.inicio <= agora
      AND (c.fim IS NULL OR c.fim > agora)
$$;

CREATE OR REPLACE FUNCTION app.autorizado(
    alvo_empresa bigint, alvo_fazenda bigint, alvo_sub_area bigint, acao text, categoria text DEFAULT NULL, nivel_requerido integer DEFAULT 0
)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    -- Fazenda do alvo tem de ser da empresa do alvo: sem isso, o ramo de plataforma aceitava fazenda de outra empresa.
    SELECT (alvo_fazenda IS NULL OR EXISTS (
        SELECT 1 FROM app.fazenda f WHERE f.id = alvo_fazenda AND f.empresa_id = alvo_empresa
    )) AND (EXISTS (
        SELECT 1
        FROM app.concessao c
        JOIN app.cargo ca ON ca.id = c.cargo_id
        JOIN app.cargo_permissao cp ON cp.cargo_id = ca.id
        JOIN app.permissao p ON p.id = cp.permissao_id AND p.chave = acao
        CROSS JOIN LATERAL app.contexto() contexto
        WHERE c.pessoa_id = contexto.pessoa_id
          AND cp.revogada_em IS NULL
          AND (contexto.de_plataforma OR (
              alvo_empresa = ANY(COALESCE(contexto.das_empresas, ARRAY[]::bigint[]))
              AND (alvo_fazenda IS NULL OR alvo_fazenda = ANY(COALESCE(contexto.das_fazendas, ARRAY[]::bigint[])))
          ))
          AND c.empresa_id = alvo_empresa
          AND (alvo_fazenda IS NULL OR c.fazenda_id IS NULL OR c.fazenda_id = alvo_fazenda)
          AND ((alvo_fazenda IS NULL AND c.sub_area_id IS NULL)
               OR (alvo_fazenda IS NOT NULL AND (
                   c.sub_area_id IS NULL OR (
                       alvo_sub_area IS NOT NULL
                       AND (c.sub_area_id = alvo_sub_area
                            OR EXISTS (
                       WITH RECURSIVE descendentes(id, caminho) AS (
                           SELECT s.id, ARRAY[s.id]::bigint[]
                           FROM app.sub_area s
                           WHERE s.empresa_id = c.empresa_id
                             AND s.fazenda_id = c.fazenda_id
                             AND s.pai_id = c.sub_area_id
                           UNION ALL
                           SELECT s.id, d.caminho || s.id
                           FROM app.sub_area s
                           JOIN descendentes d
                             ON s.empresa_id = c.empresa_id
                            AND s.fazenda_id = c.fazenda_id
                            AND s.pai_id = d.id
                           WHERE NOT s.id = ANY(d.caminho)
                       )
                       SELECT 1 FROM descendentes WHERE id = alvo_sub_area
                   )
               )))))
          AND c.revogada_em IS NULL AND c.inicio <= statement_timestamp() AND (c.fim IS NULL OR c.fim > statement_timestamp())
          AND ca.nivel >= nivel_requerido
          AND (categoria IS NULL OR EXISTS (SELECT 1 FROM app.concessao_categoria cc WHERE cc.concessao_id = c.id AND cc.categoria = autorizado.categoria))
    )
    OR EXISTS (
        SELECT 1
        FROM app.contexto() contexto
        JOIN app.pessoa pe ON pe.id = contexto.pessoa_id
        WHERE contexto.de_plataforma
          AND pe.administrador_plataforma
          AND pe.ativo
          AND EXISTS (SELECT 1 FROM app.permissao pm WHERE pm.chave = acao)
    ))
$$;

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
         WHERE cp.cargo_id = cargo_alvo AND cp.revogada_em IS NULL);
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
                      WHERE cp.cargo_id = c.cargo_id AND cp.revogada_em IS NULL) AS permissoes,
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
                                WHERE cp.cargo_id = c.cargo_id AND pm.chave = 'convidar_pessoa' AND cp.revogada_em IS NULL))
               AND (c.fazenda_id IS NULL OR c.fazenda_id = fazenda_alvo)
               AND (c.sub_area_id IS NULL
                    OR (sub_area_alvo IS NOT NULL AND app.sub_area_no_ramo(sub_area_alvo, c.sub_area_id))))
$$;

CREATE OR REPLACE FUNCTION app.lugares_de_quem(acoes text[])
RETURNS TABLE (empresa_id bigint, fazenda_id bigint, sub_area_id bigint)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    SELECT c.empresa_id, c.fazenda_id, c.sub_area_id
      FROM app.contexto() ctx
      JOIN app.concessao c ON c.pessoa_id = ctx.pessoa_id
      JOIN app.cargo ca ON ca.id = c.cargo_id AND ca.empresa_id = c.empresa_id
     WHERE c.revogada_em IS NULL AND c.inicio <= now() AND (c.fim IS NULL OR c.fim > now())
       AND EXISTS (
            SELECT 1 FROM unnest(acoes) AS a(chave)
             WHERE (a.chave IN ('convidar_pessoa', 'revogar_acesso') AND ca.base IN ('administrador', 'curador'))
                OR EXISTS (SELECT 1 FROM app.cargo_permissao cp
                             JOIN app.permissao pm ON pm.id = cp.permissao_id
                            WHERE cp.cargo_id = ca.id AND pm.chave = a.chave AND cp.revogada_em IS NULL))
$$;

CREATE OR REPLACE FUNCTION app.ve_ultimo_acesso(empresa_alvo bigint)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    SELECT app.plataforma_de_quem() OR EXISTS (
        SELECT 1
          FROM app.contexto() ctx
          JOIN app.concessao c ON c.pessoa_id = ctx.pessoa_id
          JOIN app.cargo ca ON ca.id = c.cargo_id AND ca.empresa_id = c.empresa_id
          JOIN app.cargo_permissao cp ON cp.cargo_id = ca.id AND cp.revogada_em IS NULL
          JOIN app.permissao pm ON pm.id = cp.permissao_id AND pm.chave = 'redefinir_senha'
         WHERE c.empresa_id = empresa_alvo AND c.fazenda_id IS NULL AND ca.base = 'administrador'
           AND c.revogada_em IS NULL AND c.inicio <= now() AND (c.fim IS NULL OR c.fim > now()))
$$;

-- Ação na empresa inteira: mesma regra de `app.autorizado` (contexto, permissão da ação, vigência), mas só vale a
-- concessão da empresa inteira (fazenda e sub-área nulas). `app.autorizado` com alvo fazenda nulo aceita concessão de
-- uma fazenda como se fosse da empresa; cargo e categoria de dado são da empresa, então não podem usar aquela regra.
CREATE OR REPLACE FUNCTION app.autorizado_empresa_inteira(empresa_ref bigint, acao_ref text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM app.concessao c
        JOIN app.cargo ca ON ca.id = c.cargo_id
        JOIN app.cargo_permissao cp ON cp.cargo_id = ca.id
        JOIN app.permissao p ON p.id = cp.permissao_id AND p.chave = acao_ref
        CROSS JOIN LATERAL app.contexto() contexto
        WHERE c.pessoa_id = contexto.pessoa_id
          AND cp.revogada_em IS NULL
          AND (contexto.de_plataforma OR (
              empresa_ref = ANY(COALESCE(contexto.das_empresas, ARRAY[]::bigint[]))
          ))
          AND c.empresa_id = empresa_ref
          AND c.fazenda_id IS NULL
          AND c.sub_area_id IS NULL
          AND c.revogada_em IS NULL AND c.inicio <= statement_timestamp() AND (c.fim IS NULL OR c.fim > statement_timestamp())
    ) OR EXISTS (
        -- Administrador de plataforma ativo passa sem concessão (Django `pode`: `administrador_plataforma` passa o catálogo).
        SELECT 1
        FROM app.contexto() contexto
        JOIN app.pessoa pe ON pe.id = contexto.pessoa_id
        WHERE contexto.de_plataforma AND pe.administrador_plataforma AND pe.ativo
          AND EXISTS (SELECT 1 FROM app.permissao pm WHERE pm.chave = acao_ref)
          -- Empresa inexistente não passa (id ausente vira 404 na web, não 200 com lista vazia).
          AND EXISTS (SELECT 1 FROM app.empresa em WHERE em.id = empresa_ref)
    )
$$;

ALTER FUNCTION app.autorizado_empresa_inteira(bigint, text) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.autorizado_empresa_inteira(bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.autorizado_empresa_inteira(bigint, text) TO app;

-- Autoridade da empresa: `app.autorizado_empresa_inteira` e, sem ela, 404 para quem não tem concessão na empresa e 403 para
-- quem tem concessão mas não a ação (de uma fazenda, por exemplo). Mesma regra de `crates/banco/src/cargos.rs::recusa`.
CREATE OR REPLACE FUNCTION app.exigir_acao_empresa(empresa_ref bigint, acao_ref text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
    quem bigint;
BEGIN
    SELECT c.pessoa_id INTO quem FROM app.contexto() c LIMIT 1;
    IF quem IS NULL THEN
        RAISE EXCEPTION 'sem_acesso' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF app.autorizado_empresa_inteira(empresa_ref, acao_ref) THEN
        RETURN;
    END IF;
    IF EXISTS (
        SELECT 1 FROM app.concessao c
         WHERE c.pessoa_id = quem AND c.empresa_id = empresa_ref
           AND c.revogada_em IS NULL AND (c.fim IS NULL OR c.fim > now())
    ) THEN
        RAISE EXCEPTION 'sem_alcance' USING ERRCODE = 'insufficient_privilege';
    END IF;
    RAISE EXCEPTION 'sem_acesso' USING ERRCODE = 'insufficient_privilege';
END $$;

REVOKE ALL ON FUNCTION app.exigir_acao_empresa(bigint, text) FROM PUBLIC;

-- Empresa arquivada nega toda escrita de cargo e categoria (Django `pode`, `escopo_arquivado`, para ação que não é de
-- leitura; `pode_gerenciar_categoria_dado`, pode.py:412). Leitura não passa por aqui: lista de arquivada segue como está.
CREATE OR REPLACE FUNCTION app.exigir_escrita_empresa(empresa_ref bigint)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
BEGIN
    IF app.escopo_arquivado_de(empresa_ref, NULL, NULL) THEN
        RAISE EXCEPTION 'sem_alcance' USING ERRCODE = 'insufficient_privilege';
    END IF;
END $$;

REVOKE ALL ON FUNCTION app.exigir_escrita_empresa(bigint) FROM PUBLIC;

-- Permissões de um cargo: só ações delegáveis do catálogo, e quem grava só concede o que tem (`ninguém concede o que não
-- tem`, Django `_pode_gerenciar`). Quem não tem a ação de um código recebe `sem_alcance`.
CREATE OR REPLACE FUNCTION app.exigir_permissoes_delegaveis(empresa_ref bigint, codigos text[], nivel_novo integer)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
    quem bigint;
BEGIN
    -- Inexistente ou exclusiva da plataforma (Django `_codigos_validos`): recusa para qualquer quem, Administrador incluído.
    IF EXISTS (
        SELECT 1 FROM unnest(codigos) AS u(chave)
          LEFT JOIN app.permissao p ON p.chave = u.chave
         WHERE p.id IS NULL OR u.chave IN ('criar_empresa', 'ver_monitor_google', 'ver_armazenamento_plataforma')
    ) THEN
        RAISE EXCEPTION 'permissao_invalida';
    END IF;
    SELECT c.pessoa_id INTO quem FROM app.contexto() c LIMIT 1;
    -- Administrador de plataforma ativo passa sem concessão (Django `_pode_gerenciar`: `administrador_plataforma` vem antes da hierarquia).
    IF app.plataforma_de_quem() AND EXISTS (
        SELECT 1 FROM app.pessoa p WHERE p.id = quem AND p.ativo AND p.administrador_plataforma
    ) THEN
        RETURN;
    END IF;
    -- Uma só concessão vigente, da empresa inteira, que tenha `gerenciar_cargo` e: nível estritamente acima do novo cargo
    -- (`_nivel_permite`) e todas as ações pedidas no próprio cargo e delegáveis (`memoria.catalogo`). Administrador de
    -- empresa conta como o catálogo inteiro e nível máximo (`vinculo.base == 'administrador'`), então não é checado.
    -- Regras de concessões diferentes não se somam: cada concessão decide sozinha.
    IF NOT EXISTS (
        SELECT 1
          FROM app.concessao c
          JOIN app.cargo k ON k.id = c.cargo_id AND k.empresa_id = c.empresa_id
         WHERE c.pessoa_id = quem AND c.empresa_id = empresa_ref
           AND c.fazenda_id IS NULL AND c.sub_area_id IS NULL
           AND c.revogada_em IS NULL AND c.inicio <= now() AND (c.fim IS NULL OR c.fim > now())
           AND EXISTS (
                SELECT 1 FROM app.cargo_permissao cp JOIN app.permissao p ON p.id = cp.permissao_id
                 WHERE cp.cargo_id = k.id AND cp.revogada_em IS NULL AND p.chave = 'gerenciar_cargo')
           AND (k.base = 'administrador' OR (
                app.nivel_da_base(k.base) > nivel_novo
                AND NOT EXISTS (
                    SELECT 1 FROM unnest(codigos) AS u(chave)
                     WHERE NOT EXISTS (
                        SELECT 1 FROM app.cargo_permissao cp JOIN app.permissao p ON p.id = cp.permissao_id
                         WHERE cp.cargo_id = k.id AND cp.revogada_em IS NULL
                           AND p.chave = u.chave AND p.delegavel)))
           )
    ) THEN
        RAISE EXCEPTION 'sem_alcance' USING ERRCODE = 'insufficient_privilege';
    END IF;
END $$;

REVOKE ALL ON FUNCTION app.exigir_permissoes_delegaveis(bigint, text[], integer) FROM PUBLIC;

CREATE OR REPLACE FUNCTION app.criar_cargo(empresa_ref bigint, nome_novo text, base_nova text, permissoes_novas text[])
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
    nome_limpo text := btrim(nome_novo);
    nivel_novo integer;
    novo_id bigint;
BEGIN
    PERFORM app.exigir_acao_empresa(empresa_ref, 'gerenciar_cargo');
    PERFORM app.exigir_escrita_empresa(empresa_ref);
    IF nome_limpo IS NULL OR nome_limpo = '' OR length(nome_limpo) > 100 THEN
        RAISE EXCEPTION 'nome_invalido';
    END IF;
    IF base_nova = 'administrador' THEN
        RAISE EXCEPTION 'cargo_fixo';
    END IF;
    nivel_novo := CASE base_nova WHEN 'curador' THEN 3 WHEN 'tecnico' THEN 2 WHEN 'usuario' THEN 1 END;
    IF nivel_novo IS NULL THEN
        RAISE EXCEPTION 'base_invalida';
    END IF;
    -- Ação de revisão exige `ver_revisao_em_analise` junto (Django `CARGO_COM_REVISAO`, cargo.py:102-103), e entra no conjunto gravado.
    IF permissoes_novas && ARRAY['publicar_camada', 'conferir_revisao_enviada', 'tornar_revisao_vigente']::text[] THEN
        permissoes_novas := permissoes_novas || ARRAY['ver_revisao_em_analise']::text[];
    END IF;
    -- Hierarquia pela base (Django `NIVEL_DA_BASE`): o `nivel` gravado fica 0 em cargo importado do Django.
    PERFORM app.exigir_permissoes_delegaveis(empresa_ref, permissoes_novas, app.nivel_da_base(base_nova));
    -- Trava por empresa: o nome é conferido e gravado sem corrida com outro cadastro da mesma empresa.
    PERFORM pg_advisory_xact_lock(empresa_ref);
    IF EXISTS (SELECT 1 FROM app.cargo WHERE empresa_id = empresa_ref AND nome = nome_limpo) THEN
        RAISE EXCEPTION 'nome_repetido';
    END IF;
    INSERT INTO app.cargo (empresa_id, nome, nivel, base, de_base)
    VALUES (empresa_ref, nome_limpo, nivel_novo, base_nova, false)
    RETURNING id INTO novo_id;
    INSERT INTO app.cargo_permissao (cargo_id, permissao_id)
    SELECT DISTINCT novo_id, p.id FROM app.permissao p WHERE p.chave = ANY (permissoes_novas);
    RETURN novo_id;
END $$;

REVOKE ALL ON FUNCTION app.criar_cargo(bigint, text, text, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.criar_cargo(bigint, text, text, text[]) TO app;

-- Altera nome e permissões do cargo. Nível, base e empresa não mudam. Versão velha recusa com 409, sem gravar.
CREATE OR REPLACE FUNCTION app.alterar_cargo(empresa_ref bigint, cargo_ref bigint, nome_novo text,
                                             permissoes_novas text[], versao_lida integer)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
    nome_limpo text := btrim(nome_novo);
    cv record;
BEGIN
    PERFORM app.exigir_acao_empresa(empresa_ref, 'gerenciar_cargo');
    PERFORM app.exigir_escrita_empresa(empresa_ref);
    -- Trava de linha: quem grava espera a edição em curso e lê a versão gravada.
    SELECT c.id, c.base, c.nivel, c.versao INTO cv
      FROM app.cargo c WHERE c.id = cargo_ref AND c.empresa_id = empresa_ref FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'cargo_nao_encontrado';
    END IF;
    IF cv.base = 'administrador' THEN
        RAISE EXCEPTION 'cargo_fixo';
    END IF;
    -- Mesma regra de `criar_cargo`: ação de revisão leva `ver_revisao_em_analise` junto (cargo.py:102-103).
    IF permissoes_novas && ARRAY['publicar_camada', 'conferir_revisao_enviada', 'tornar_revisao_vigente']::text[] THEN
        permissoes_novas := permissoes_novas || ARRAY['ver_revisao_em_analise']::text[];
    END IF;
    PERFORM app.exigir_permissoes_delegaveis(empresa_ref, permissoes_novas, app.nivel_da_base(cv.base));
    IF versao_lida IS DISTINCT FROM cv.versao THEN
        RAISE EXCEPTION 'cargo_alterado_por_outra_pessoa';
    END IF;
    IF nome_limpo IS NULL OR nome_limpo = '' OR length(nome_limpo) > 100 THEN
        RAISE EXCEPTION 'nome_invalido';
    END IF;
    PERFORM pg_advisory_xact_lock(empresa_ref);
    IF EXISTS (SELECT 1 FROM app.cargo WHERE empresa_id = empresa_ref AND nome = nome_limpo AND id <> cargo_ref) THEN
        RAISE EXCEPTION 'nome_repetido';
    END IF;
    UPDATE app.cargo SET nome = nome_limpo, versao = versao + 1 WHERE id = cargo_ref;
    -- Retira o que saiu (fica com `revogada_em`) e regrava o conjunto novo; o que volta reativa a linha existente.
    UPDATE app.cargo_permissao SET revogada_em = now() WHERE cargo_id = cargo_ref AND revogada_em IS NULL;
    INSERT INTO app.cargo_permissao (cargo_id, permissao_id)
    SELECT DISTINCT cargo_ref, p.id FROM app.permissao p WHERE p.chave = ANY (permissoes_novas)
    ON CONFLICT (cargo_id, permissao_id) DO UPDATE SET revogada_em = NULL;
    RETURN versao_lida + 1;
END $$;

REVOKE ALL ON FUNCTION app.alterar_cargo(bigint, bigint, text, text[], integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.alterar_cargo(bigint, bigint, text, text[], integer) TO app;

CREATE OR REPLACE FUNCTION app.criar_categoria_dado(empresa_ref bigint, nome_novo text)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
    nome_limpo text := btrim(nome_novo);
    novo_id bigint;
BEGIN
    PERFORM app.exigir_acao_empresa(empresa_ref, 'gerenciar_categoria_dado');
    PERFORM app.exigir_escrita_empresa(empresa_ref);
    IF nome_limpo IS NULL OR nome_limpo = '' OR length(nome_limpo) > 100 THEN
        RAISE EXCEPTION 'nome_invalido';
    END IF;
    BEGIN
        INSERT INTO app.categoria_dado (empresa_id, nome) VALUES (empresa_ref, nome_limpo) RETURNING id INTO novo_id;
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'nome_repetido';
    END;
    RETURN novo_id;
END $$;

REVOKE ALL ON FUNCTION app.criar_categoria_dado(bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.criar_categoria_dado(bigint, text) TO app;

-- `nome_visto` é o nome que quem edita leu (Django `renomear_categoria_dado`, categorias_dado.py:119-129): linha travada, e se
-- o nome gravado já não é esse, `categoria_desatualizada` (409) sem gravar. Edição concorrente vira 409, não sobrescrita.
CREATE OR REPLACE FUNCTION app.renomear_categoria_dado(empresa_ref bigint, categoria_ref bigint, nome_novo text, nome_visto text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
    nome_limpo text := btrim(nome_novo);
    nome_atual text;
BEGIN
    PERFORM app.exigir_acao_empresa(empresa_ref, 'gerenciar_categoria_dado');
    PERFORM app.exigir_escrita_empresa(empresa_ref);
    IF nome_limpo IS NULL OR nome_limpo = '' OR length(nome_limpo) > 100 THEN
        RAISE EXCEPTION 'nome_invalido';
    END IF;
    SELECT d.nome INTO nome_atual FROM app.categoria_dado d
     WHERE d.id = categoria_ref AND d.empresa_id = empresa_ref FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'categoria_nao_encontrada';
    END IF;
    IF nome_atual IS DISTINCT FROM nome_visto THEN
        RAISE EXCEPTION 'categoria_desatualizada';
    END IF;
    BEGIN
        UPDATE app.categoria_dado SET nome = nome_limpo WHERE id = categoria_ref;
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'nome_repetido';
    END;
END $$;

REVOKE ALL ON FUNCTION app.renomear_categoria_dado(bigint, bigint, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.renomear_categoria_dado(bigint, bigint, text, text) TO app;

-- Cargos da empresa com as permissões vigentes (sem `revogada_em`), em ordem de código. O papel app não lê
-- `cargo_permissao` (0001), então a leitura é por função com o dono; a autoridade é a mesma de `alterar_cargo`.
CREATE OR REPLACE FUNCTION app.cargos_com_permissoes(empresa_ref bigint)
RETURNS TABLE (id bigint, nome text, nivel integer, de_base boolean, versao integer, permissoes text[])
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
BEGIN
    PERFORM app.exigir_acao_empresa(empresa_ref, 'gerenciar_cargo');
    RETURN QUERY
    SELECT c.id, c.nome, c.nivel, c.de_base, c.versao,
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

-- Dono phati_migracao (BYPASSRLS) em todas as funções novas desta migração, como as das 0003 a 0020. Sem isso a função
-- ficava com o dono de quem rodou a migração, e a chamada de dentro de outra SECURITY DEFINER dava 42501 em
-- `exigir_acao_empresa` (rodada anterior). As auxiliares ganham EXECUTE explícito do dono: a função de entrada as chama.
ALTER FUNCTION app.exigir_escrita_empresa(bigint) OWNER TO phati_migracao;
ALTER FUNCTION app.exigir_acao_empresa(bigint, text) OWNER TO phati_migracao;
ALTER FUNCTION app.exigir_permissoes_delegaveis(bigint, text[], integer) OWNER TO phati_migracao;
ALTER FUNCTION app.criar_cargo(bigint, text, text, text[]) OWNER TO phati_migracao;
ALTER FUNCTION app.alterar_cargo(bigint, bigint, text, text[], integer) OWNER TO phati_migracao;
ALTER FUNCTION app.criar_categoria_dado(bigint, text) OWNER TO phati_migracao;
ALTER FUNCTION app.renomear_categoria_dado(bigint, bigint, text, text) OWNER TO phati_migracao;
ALTER FUNCTION app.cargos_com_permissoes(bigint) OWNER TO phati_migracao;
GRANT EXECUTE ON FUNCTION app.exigir_escrita_empresa(bigint), app.exigir_acao_empresa(bigint, text),
    app.exigir_permissoes_delegaveis(bigint, text[], integer) TO phati_migracao;

-- Funções de entrada para o Rust (spec 021 Fase 4). O papel app não tem EXECUTE nas auxiliares da 0019 (`plataforma_de_quem`
-- e `lugares_de_quem` ficaram revogadas de PUBLIC, sem GRANT): chamá-las direto dá 42501 em produção. Estas são o único
-- caminho: dono phati_migracao, REVOKE de PUBLIC, GRANT só para app. As internas continuam sem GRANT para app.
CREATE OR REPLACE FUNCTION app.de_plataforma_de_quem()
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    SELECT app.plataforma_de_quem()
$$;

-- Quem chama convida em algum lugar da empresa, ou é Administrador de plataforma (mesma regra de `pessoas.rs`).
CREATE OR REPLACE FUNCTION app.convida_na_empresa(empresa_alvo bigint)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    SELECT app.plataforma_de_quem() OR EXISTS (
        SELECT 1 FROM app.lugares_de_quem(ARRAY['convidar_pessoa']::text[]) l
         WHERE l.empresa_id = empresa_alvo)
$$;

ALTER FUNCTION app.de_plataforma_de_quem() OWNER TO phati_migracao;
ALTER FUNCTION app.convida_na_empresa(bigint) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.de_plataforma_de_quem() FROM PUBLIC;
REVOKE ALL ON FUNCTION app.convida_na_empresa(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.de_plataforma_de_quem(), app.convida_na_empresa(bigint) TO app;

-- Redefinição de senha iniciada por quem administra (correção da 0018): a permissão `redefinir_senha` do cargo só vale
-- enquanto vigente; linha retirada em `alterar_cargo` tem `revogada_em` e não pode continuar autorizando. Assinatura,
-- corpo e atributos são os da 0018, mais o filtro `revogada_em IS NULL` no `cargo_permissao`. Auxiliar, sem EXECUTE para
-- app (só `app.pode_redefinir_senha`, 0018, chama, com o dono).
CREATE OR REPLACE FUNCTION app.pode_redefinir_senha_de(quem bigint, empresa_alvo bigint, pessoa_alvo bigint)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    ativo_quem boolean;
    admin_quem boolean;
BEGIN
    IF quem IS NULL OR empresa_alvo IS NULL OR pessoa_alvo IS NULL THEN
        RETURN false;
    END IF;
    SELECT p.ativo, p.administrador_plataforma INTO ativo_quem, admin_quem FROM app.pessoa p WHERE p.id = quem;
    IF NOT COALESCE(ativo_quem, false) THEN
        RETURN false;
    END IF;
    -- Como `pode_iniciar_redefinicao` (servidor/identidade/redefinicao.py, R5): a própria pessoa inicia a sua.
    IF quem = pessoa_alvo THEN
        RETURN true;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM app.pessoa a
         WHERE a.id = pessoa_alvo
           AND (a.empresa_origem_id = empresa_alvo OR EXISTS (
                SELECT 1 FROM app.concessao c
                 WHERE c.pessoa_id = a.id AND c.empresa_id = empresa_alvo AND c.revogada_em IS NULL
                   AND c.inicio <= now() AND (c.fim IS NULL OR c.fim > now())))) THEN
        RETURN false;
    END IF;
    IF COALESCE(admin_quem, false) THEN
        RETURN true;
    END IF;
    RETURN EXISTS (
        SELECT 1 FROM app.concessao c
          JOIN app.cargo ca ON ca.id = c.cargo_id AND ca.empresa_id = c.empresa_id
         WHERE c.pessoa_id = quem AND c.empresa_id = empresa_alvo
           AND c.fazenda_id IS NULL AND c.sub_area_id IS NULL AND ca.base = 'administrador'
           AND c.revogada_em IS NULL AND c.inicio <= now() AND (c.fim IS NULL OR c.fim > now())
           -- Como `administrador_da_empresa` (servidor/permissao/pode.py:212-219): o cargo precisa de `redefinir_senha`.
           AND EXISTS (SELECT 1 FROM app.cargo_permissao cp
                         JOIN app.permissao p ON p.id = cp.permissao_id
                        WHERE cp.cargo_id = ca.id AND cp.revogada_em IS NULL AND p.chave = 'redefinir_senha'));
END
$$;
ALTER FUNCTION app.pode_redefinir_senha_de(bigint, bigint, bigint) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.pode_redefinir_senha_de(bigint, bigint, bigint) FROM PUBLIC;

-- Leitura do nome da empresa junto do alcance de pessoas: a RLS de `app.empresa` pede `ver` no escopo, mas quem tem só
-- sub-área ou `convidar_pessoa` sem `ver` ainda tem alcance de pessoas (`app.alcance_pessoas`, 0019). Função SECURITY
-- DEFINER com o dono: devolve o alcance e o nome da empresa; sem alcance o nome sai nulo, mas a linha continua voltando
-- para distinguir 403 de 404; empresa inexistente não devolve linha (a web responde 404).
CREATE OR REPLACE FUNCTION app.alcance_pessoas_com_empresa(empresa_alvo bigint)
RETURNS TABLE (alcance boolean, empresa_nome text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    WITH alvo AS (
        SELECT e.nome AS nome,
               app.plataforma_de_quem() OR EXISTS (
                   SELECT 1 FROM app.lugares_de_quem(ARRAY['convidar_pessoa', 'revogar_acesso', 'redefinir_senha']::text[]) l
                    WHERE l.empresa_id = empresa_alvo) AS alcance
          FROM app.empresa e
         WHERE e.id = empresa_alvo
    )
    SELECT alcance, CASE WHEN alcance THEN nome END AS empresa_nome
      FROM alvo
$$;
ALTER FUNCTION app.alcance_pessoas_com_empresa(bigint) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.alcance_pessoas_com_empresa(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.alcance_pessoas_com_empresa(bigint) TO app;

-- Candidatos das opções de convite (spec 021 Fase 4): a RLS de `cargo`, `categoria_dado`, `fazenda` e `sub_area` pede
-- `ver` na empresa inteira, e o convidante sem `ver` (só sub-área ou `convidar_pessoa`) lia zero linha e recebia 403.
-- A leitura aqui é coerente com `app.pode_convidar`: só devolve linhas de quem convida em algum lugar da empresa
-- (`app.convida_na_empresa`), e a decisão por cargo e lugar continua sendo `app.pode_convidar`, no Rust. Categoria
-- arquivada fica fora das opções novas (ativa_para_nova_opcao).
CREATE OR REPLACE FUNCTION app.cargos_para_convite(empresa_alvo bigint)
RETURNS TABLE (id bigint, nome text, base text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    SELECT ca.id, ca.nome, ca.base
      FROM app.cargo ca
     WHERE ca.empresa_id = empresa_alvo
       AND app.convida_na_empresa(empresa_alvo)
     ORDER BY ca.id
$$;

CREATE OR REPLACE FUNCTION app.categorias_para_convite(empresa_alvo bigint)
RETURNS TABLE (id bigint, nome text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    SELECT cd.id, cd.nome
      FROM app.categoria_dado cd
     WHERE cd.empresa_id = empresa_alvo
       AND cd.arquivada_em IS NULL
       AND app.convida_na_empresa(empresa_alvo)
     ORDER BY cd.id
$$;

CREATE OR REPLACE FUNCTION app.fazendas_para_convite(empresa_alvo bigint)
RETURNS TABLE (id bigint, nome text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    SELECT f.id, f.nome
      FROM app.fazenda f
     WHERE f.empresa_id = empresa_alvo
       AND f.arquivada_em IS NULL
       AND app.convida_na_empresa(empresa_alvo)
     ORDER BY f.id
$$;

CREATE OR REPLACE FUNCTION app.sub_areas_para_convite(empresa_alvo bigint)
RETURNS TABLE (id bigint, fazenda_id bigint, nome text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    SELECT s.id, s.fazenda_id, s.nome
      FROM app.sub_area s
     WHERE s.empresa_id = empresa_alvo
       AND app.convida_na_empresa(empresa_alvo)
     ORDER BY s.id
$$;

ALTER FUNCTION app.cargos_para_convite(bigint) OWNER TO phati_migracao;
ALTER FUNCTION app.categorias_para_convite(bigint) OWNER TO phati_migracao;
ALTER FUNCTION app.fazendas_para_convite(bigint) OWNER TO phati_migracao;
ALTER FUNCTION app.sub_areas_para_convite(bigint) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.cargos_para_convite(bigint), app.categorias_para_convite(bigint),
    app.fazendas_para_convite(bigint), app.sub_areas_para_convite(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.cargos_para_convite(bigint), app.categorias_para_convite(bigint),
    app.fazendas_para_convite(bigint), app.sub_areas_para_convite(bigint) TO app;

-- Listagem de categorias para quem gerencia categoria de dado na empresa inteira: a RLS `categoria_escopo` só cobre
-- `ver`, e quem tem `gerenciar_categoria_dado` sem `ver` recebia lista vazia. Soma por OR, com a mesma autoridade da
-- escrita (empresa inteira, plataforma ou Administrador; concessão só de fazenda não vale).
CREATE POLICY categoria_gestao ON app.categoria_dado FOR SELECT
    USING (app.autorizado_empresa_inteira(empresa_id, 'gerenciar_categoria_dado'));

-- Seletor de escopo (`/escopo`): a RLS `empresa_escopo` só cobre `ver`, e quem gerencia cargo ou categoria na empresa
-- inteira sem `ver` não via a empresa no menu nem chegava ao link da tela de gestão. Soma por OR, sem ampliar fazendas.
CREATE POLICY empresa_gestao ON app.empresa FOR SELECT
    USING (app.autorizado_empresa_inteira(id, 'gerenciar_cargo')
        OR app.autorizado_empresa_inteira(id, 'gerenciar_categoria_dado'));

-- Combinações permitidas de convite (cargo, lugar, fim máximo e grupo de categorias) numa consulta só. Espelha
-- `app.pode_convidar_de`: cada linha é uma concessão vigente do contexto que cobre o cargo e o lugar, com o `fim`
-- da concessão como limite (NULL = convite aberto) e o grupo de categorias que essa concessão permite pedir (vazio
-- para cargo que não aceita categoria). Para o Administrador de plataforma, todas as combinações, sem limite.
CREATE OR REPLACE FUNCTION app.combinacoes_de_convite(empresa_alvo bigint)
RETURNS TABLE (
    cargo_id bigint,
    fazenda_id bigint,
    sub_area_id bigint,
    fim_limite timestamptz,
    categorias bigint[]
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
WITH ctx AS (
    SELECT p.id AS pessoa_id, COALESCE(p.ativo, false) AS ativo,
           COALESCE(p.administrador_plataforma, false) AS admin
      FROM app.contexto() c
      JOIN app.pessoa p ON p.id = c.pessoa_id
     LIMIT 1
),
cargos AS (
    SELECT ca.id, ca.base,
           ARRAY(
               SELECT p.chave
                 FROM app.cargo_permissao cp
                 JOIN app.permissao p ON p.id = cp.permissao_id
                WHERE cp.cargo_id = ca.id AND cp.revogada_em IS NULL
                ORDER BY p.chave) AS permissoes
      FROM app.cargo ca
     WHERE ca.empresa_id = empresa_alvo
),
lugares AS (
    SELECT NULL::bigint AS fazenda_id, NULL::bigint AS sub_area_id
    UNION ALL
    SELECT f.id, NULL::bigint
      FROM app.fazenda f
     WHERE f.empresa_id = empresa_alvo AND f.arquivada_em IS NULL
    UNION ALL
    SELECT s.fazenda_id, s.id
      FROM app.sub_area s
      JOIN app.fazenda f ON f.id = s.fazenda_id AND f.empresa_id = empresa_alvo
     WHERE s.empresa_id = empresa_alvo AND s.arquivada_em IS NULL AND f.arquivada_em IS NULL
),
ativos AS (
    SELECT cd.id, COALESCE(cd.chave, 'id:' || cd.id) AS texto
      FROM app.categoria_dado cd
     WHERE cd.empresa_id = empresa_alvo AND cd.arquivada_em IS NULL
),
categorias_todas AS (
    SELECT COALESCE(array_agg(id ORDER BY id), '{}'::bigint[]) AS ids FROM ativos
),
concessoes AS (
    SELECT c.id, c.fazenda_id, c.sub_area_id, c.fim,
           ca.base AS base_quem,
           (ca.base IN ('administrador', 'curador') OR EXISTS (
               SELECT 1
                 FROM app.cargo_permissao cp
                 JOIN app.permissao p ON p.id = cp.permissao_id
                WHERE cp.cargo_id = c.cargo_id AND cp.revogada_em IS NULL
                  AND p.chave = 'convidar_pessoa')) AS convida,
           ARRAY(
               SELECT p.chave
                 FROM app.cargo_permissao cp
                 JOIN app.permissao p ON p.id = cp.permissao_id
                WHERE cp.cargo_id = c.cargo_id AND cp.revogada_em IS NULL
                ORDER BY p.chave) AS permissoes,
           ARRAY(
               SELECT cc.categoria
                 FROM app.concessao_categoria cc
                WHERE cc.concessao_id = c.id) AS cats_texto
      FROM app.concessao c
      JOIN app.cargo ca ON ca.id = c.cargo_id AND ca.empresa_id = c.empresa_id
     WHERE c.pessoa_id = (SELECT pessoa_id FROM ctx)
       AND c.empresa_id = empresa_alvo
       AND c.revogada_em IS NULL
       AND c.inicio <= now()
       AND (c.fim IS NULL OR c.fim > now())
)
SELECT k.id AS cargo_id,
       l.fazenda_id,
       l.sub_area_id,
       NULL::timestamptz AS fim_limite,
       CASE
           WHEN k.base IN ('tecnico', 'usuario') THEN ct.ids
           ELSE '{}'::bigint[]
       END AS categorias
  FROM ctx
  CROSS JOIN cargos k
  CROSS JOIN lugares l
  CROSS JOIN categorias_todas ct
 WHERE ctx.ativo AND ctx.admin
   AND NOT app.escopo_arquivado_de(empresa_alvo, l.fazenda_id, l.sub_area_id)
UNION ALL
SELECT k.id AS cargo_id,
       l.fazenda_id,
       l.sub_area_id,
       v.fim AS fim_limite,
       CASE
           WHEN k.base NOT IN ('tecnico', 'usuario') THEN '{}'::bigint[]
           WHEN v.base_quem IN ('tecnico', 'usuario') THEN ARRAY(
               SELECT a.id
                 FROM ativos a
                WHERE a.texto = ANY (v.cats_texto)
                ORDER BY a.id)
           ELSE (SELECT ids FROM categorias_todas)
       END AS categorias
  FROM ctx
  JOIN concessoes v ON v.convida
  JOIN cargos k ON (
       v.base_quem = 'administrador'
       OR app.nivel_da_base(v.base_quem) > app.nivel_da_base(k.base))
  JOIN lugares l ON (
       (v.fazenda_id IS NULL OR v.fazenda_id = l.fazenda_id)
       AND (v.sub_area_id IS NULL
            OR (l.sub_area_id IS NOT NULL
                AND app.sub_area_no_ramo(l.sub_area_id, v.sub_area_id))))
 WHERE ctx.ativo AND NOT ctx.admin
   AND NOT app.escopo_arquivado_de(empresa_alvo, l.fazenda_id, l.sub_area_id)
   AND (v.base_quem = 'administrador'
        OR (NOT EXISTS (
                SELECT 1 FROM app.permissao p
                 WHERE p.chave = ANY (k.permissoes) AND NOT p.delegavel)
            AND k.permissoes <@ v.permissoes))
$$;
ALTER FUNCTION app.combinacoes_de_convite(bigint) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.combinacoes_de_convite(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.combinacoes_de_convite(bigint) TO app;
