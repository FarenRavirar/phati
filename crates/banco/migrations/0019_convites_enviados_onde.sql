-- Spec 021 Fase 4, fatia 1 (paridade Django): lista de convites enviados com `empresa_id` e `onde` (Django
-- `permissao.convite.convites_enviados` e `_onde`, `servidor/projeto/pessoas_paginas.py:109-119`). Migração aditiva (AGENTS
-- §Código; spec 009 R4 e R5): cria função nova e não mexe em `app.convites_enviados()` (0015), que segue como está.
--
-- Mesmo filtro da 0015 (só os convites de quem chama, sem resposta, prazo de 30 dias, fim no futuro ou aberto, e só onde
-- ainda convida por `app.convida_no_lugar`). Não restringe por empresa: a API Django também lista de todas (`api.py:349`,
-- sem `empresa_id`), e a camada web entrega o `empresa_id` de cada item para o cliente agrupar.
--
-- `onde`: "Empresa inteira" sem fazenda; "<Fazenda>" com fazenda; "<Fazenda> › <Sub-área>" com sub-área. Nome que não
-- chega ao join cai nos rótulos de fallback do Django ("Fazenda", "Sub-área"). Dono phati_migracao (BYPASSRLS), por isso o join com
-- `app.fazenda` e `app.sub_area` lê os nomes mesmo com FORCE RLS; o papel app só executa a função.
CREATE OR REPLACE FUNCTION app.convites_enviados_com_onde()
RETURNS TABLE (id bigint, cargo_nome text, empresa_nome text, criado_em text, expira_em text, vencido boolean,
               empresa_id bigint, onde text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    SELECT cv.id, cv.cargo_nome, cv.empresa_nome,
           to_char(cv.criado_em AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
           to_char(cv.expira_em AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
           cv.expira_em <= now(),
           cv.empresa_id,
           CASE
               WHEN cv.fazenda_id IS NULL THEN 'Empresa inteira'
               WHEN cv.sub_area_id IS NULL THEN COALESCE(f.nome, 'Fazenda')
               ELSE COALESCE(f.nome, 'Fazenda') || ' › ' || COALESCE(sa.nome, 'Sub-área')
           END
      FROM app.convite cv
      LEFT JOIN app.fazenda f ON f.empresa_id = cv.empresa_id AND f.id = cv.fazenda_id
      LEFT JOIN app.sub_area sa ON sa.empresa_id = cv.empresa_id AND sa.fazenda_id = cv.fazenda_id AND sa.id = cv.sub_area_id
     WHERE cv.convidado_por_id = (SELECT c.pessoa_id FROM app.contexto() c LIMIT 1)
       AND cv.aceito_em IS NULL AND cv.recusado_em IS NULL AND cv.cancelado_em IS NULL
       AND cv.expira_em > now() - interval '30 days'
       AND (cv.fim IS NULL OR cv.fim > now())
       AND app.convida_no_lugar(cv.convidado_por_id, cv.empresa_id, cv.fazenda_id, cv.sub_area_id)
     ORDER BY cv.id
$$;
ALTER FUNCTION app.convites_enviados_com_onde() OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.convites_enviados_com_onde() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.convites_enviados_com_onde() TO app;

-- Spec 021 Fase 4, fatia 2 (T4.x, paridade Django `servidor/projeto/pessoas_paginas.py`: `pessoas`, `_da_empresa`,
-- `_concessoes_visiveis`, `_itens_da_pagina`, e `permissao/pode.py` `escopos_da_acao`/`tem`). Migração aditiva: só cria
-- funções novas. A RLS de `app.concessao` mostra só a própria pessoa, por isso a lista da empresa lê por função
-- SECURITY DEFINER com dono phati_migracao (BYPASSRLS). Quem chama é o contexto assinado (`app.contexto()`); sem contexto
-- válido, as funções devolvem zero linhas e o alcance dá falso.
--
-- Ações da lista de pessoas (`ACOES_DE_PESSOAS` do Django): convidar, revogar e redefinir. Convidar e revogar valem pelo
-- nível do cargo (Administrador tem o catálogo; Curador convida e revoga sempre, D043 e D073); redefinir vale só pela
-- permissão do cargo (como `tem` e `escopos_da_acao` no Django).

-- Plataforma de quem chama (Administrador da plataforma): vê tudo, como `escopos_da_acao` com `plataforma=True`.
CREATE OR REPLACE FUNCTION app.plataforma_de_quem()
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    SELECT COALESCE((SELECT ctx.de_plataforma FROM app.contexto() ctx), false)
$$;
ALTER FUNCTION app.plataforma_de_quem() OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.plataforma_de_quem() FROM PUBLIC;

-- Lugares (empresa, fazenda, sub-área; fazenda e sub-área nulas = empresa inteira ou fazenda inteira) em que quem chama
-- tem alguma das `acoes` numa concessão vigente (já começou, não revogada, fim aberto ou no futuro não chegou). Auxiliar:
-- quem chama é a função de entrada, com o dono; sem EXECUTE para app.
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
                            WHERE cp.cargo_id = ca.id AND pm.chave = a.chave))
$$;
ALTER FUNCTION app.lugares_de_quem(text[]) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.lugares_de_quem(text[]) FROM PUBLIC;

-- Concessão (empresa, fazenda, sub-área) coberta por algum lugar de quem chama com `acoes`: a empresa inteira cobre tudo
-- dela; a fazenda cobre a concessão da fazenda e das sub-áreas dela; a sub-área cobre os descendentes pelo ramo (Django
-- `filtro_do_escopo` e `Escopo.cobre`). Plataforma cobre tudo. Auxiliar, sem EXECUTE para app.
CREATE OR REPLACE FUNCTION app.concessao_coberta(acoes text[], c_empresa bigint, c_fazenda bigint, c_sub bigint)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    SELECT app.plataforma_de_quem() OR EXISTS (
        SELECT 1 FROM app.lugares_de_quem(acoes) l
         WHERE l.empresa_id = c_empresa
           AND (l.fazenda_id IS NULL OR l.fazenda_id = c_fazenda)
           AND (l.sub_area_id IS NULL OR (c_sub IS NOT NULL AND app.sub_area_no_ramo(c_sub, l.sub_area_id))))
$$;
ALTER FUNCTION app.concessao_coberta(text[], bigint, bigint, bigint) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.concessao_coberta(text[], bigint, bigint, bigint) FROM PUBLIC;

-- Alcance na empresa (Django `alcance_na_empresa`): quem chama tem alguma das três ações em algum lugar dela (ou é da
-- plataforma). Sem alcance, a lista responde 403 (`_com_alcance`).
CREATE OR REPLACE FUNCTION app.alcance_pessoas(empresa_alvo bigint)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    SELECT app.plataforma_de_quem() OR EXISTS (
        SELECT 1 FROM app.lugares_de_quem(ARRAY['convidar_pessoa', 'revogar_acesso', 'redefinir_senha']::text[]) l
         WHERE l.empresa_id = empresa_alvo)
$$;
ALTER FUNCTION app.alcance_pessoas(bigint) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.alcance_pessoas(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.alcance_pessoas(bigint) TO app;

-- Último acesso só para Administrador da plataforma ou da empresa (Django `ver_ultimo`, Q19): o Administrador da empresa é
-- o cargo base administrador, na empresa inteira (sem fazenda), com `redefinir_senha` (`administrador_da_empresa`).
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
          JOIN app.cargo_permissao cp ON cp.cargo_id = ca.id
          JOIN app.permissao pm ON pm.id = cp.permissao_id AND pm.chave = 'redefinir_senha'
         WHERE c.empresa_id = empresa_alvo AND c.fazenda_id IS NULL AND ca.base = 'administrador'
           AND c.revogada_em IS NULL AND c.inicio <= now() AND (c.fim IS NULL OR c.fim > now()))
$$;
ALTER FUNCTION app.ve_ultimo_acesso(bigint) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.ve_ultimo_acesso(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.ve_ultimo_acesso(bigint) TO app;

-- Pessoas da lista da empresa (Django `_da_empresa`, sem paginar): as que têm concessão vigente ou futura na empresa,
-- cobertas pelo alcance de quem chama; ou nasceram nela, quando quem chama alcança a empresa inteira ou alguma concessão
-- dela. `pessoa_pedida` (NULL = todas) é o `?pessoa=` da busca do topo. Ordem por id. O último acesso sai NULL quando quem
-- chama não pode vê-lo. Quem chama pagina com LIMIT/OFFSET e conta com `count(*)` sobre esta mesma função.
CREATE OR REPLACE FUNCTION app.pessoas_da_empresa(empresa_alvo bigint, pessoa_pedida bigint)
RETURNS TABLE (id bigint, nome text, email text, deve_trocar_senha boolean, ultimo_acesso text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    SELECT p.id, p.nome, p.email, p.deve_trocar_senha,
           CASE WHEN app.ve_ultimo_acesso(empresa_alvo)
                THEN to_char(p.ultimo_acesso AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
           END
      FROM app.pessoa p
     WHERE (pessoa_pedida IS NULL OR p.id = pessoa_pedida)
       -- Alcance de quem chama dentro da própria função (a função é SECURITY DEFINER): sem nenhuma ação de pessoas na
       -- empresa, lista vazia, mesmo chamada direto pelo papel app. Plataforma passa sempre.
       AND (app.plataforma_de_quem() OR EXISTS (
                SELECT 1 FROM app.lugares_de_quem(ARRAY['convidar_pessoa', 'revogar_acesso', 'redefinir_senha']::text[]) l
                 WHERE l.empresa_id = empresa_alvo))
       AND (
            EXISTS (
                SELECT 1 FROM app.concessao c
                 WHERE c.pessoa_id = p.id AND c.empresa_id = empresa_alvo
                   AND c.revogada_em IS NULL AND (c.fim IS NULL OR c.fim > now())
                   AND app.concessao_coberta(ARRAY['convidar_pessoa', 'revogar_acesso', 'redefinir_senha']::text[],
                                             c.empresa_id, c.fazenda_id, c.sub_area_id))
            OR (p.empresa_origem_id = empresa_alvo AND (
                    app.plataforma_de_quem()
                    OR EXISTS (SELECT 1 FROM app.lugares_de_quem(ARRAY['convidar_pessoa', 'revogar_acesso', 'redefinir_senha']::text[]) l
                                WHERE l.empresa_id = empresa_alvo AND l.fazenda_id IS NULL AND l.sub_area_id IS NULL)
                    OR EXISTS (
                        SELECT 1 FROM app.concessao c2
                         WHERE c2.pessoa_id = p.id AND c2.revogada_em IS NULL AND (c2.fim IS NULL OR c2.fim > now())
                           AND app.concessao_coberta(ARRAY['convidar_pessoa', 'revogar_acesso', 'redefinir_senha']::text[],
                                                     c2.empresa_id, c2.fazenda_id, c2.sub_area_id))))
           )
     ORDER BY p.id
$$;
ALTER FUNCTION app.pessoas_da_empresa(bigint, bigint) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.pessoas_da_empresa(bigint, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.pessoas_da_empresa(bigint, bigint) TO app;

-- Quais pessoas da página quem chama pode conceder (Django `concediveis`, sobre `pessoas_do_escopo(convidar_pessoa)`):
-- só se convida em algum lugar da empresa (`pode_convidar`), e a pessoa tem concessão que quem chama alcança em convidar,
-- ou nasceu numa empresa inteira que quem chama convida.
CREATE OR REPLACE FUNCTION app.pessoas_concediveis(empresa_alvo bigint, pessoas bigint[])
RETURNS SETOF bigint
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    SELECT p.id
      FROM app.pessoa p
     WHERE p.id = ANY(pessoas)
       AND (app.plataforma_de_quem() OR EXISTS (
            SELECT 1 FROM app.lugares_de_quem(ARRAY['convidar_pessoa']::text[]) l WHERE l.empresa_id = empresa_alvo))
       AND (app.plataforma_de_quem()
            OR EXISTS (
                SELECT 1 FROM app.concessao c
                 WHERE c.pessoa_id = p.id AND c.revogada_em IS NULL AND (c.fim IS NULL OR c.fim > now())
                   AND app.concessao_coberta(ARRAY['convidar_pessoa']::text[], c.empresa_id, c.fazenda_id, c.sub_area_id))
            OR (p.empresa_origem_id IN (
                    SELECT l.empresa_id FROM app.lugares_de_quem(ARRAY['convidar_pessoa']::text[]) l
                     WHERE l.fazenda_id IS NULL AND l.sub_area_id IS NULL)))
     ORDER BY p.id
$$;
ALTER FUNCTION app.pessoas_concediveis(bigint, bigint[]) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.pessoas_concediveis(bigint, bigint[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.pessoas_concediveis(bigint, bigint[]) TO app;

-- Concessões visíveis das pessoas da página (Django `_concessoes_visiveis`): vigentes ou futuras na empresa, cobertas
-- pelo alcance de quem chama em qualquer das três ações. `onde` como em `convites_enviados_com_onde`; `comeca` é "já
-- começou não" (`inicio > agora`); `fim_utc` é o último dia (o fim gravado é exclusivo, como na tela do Django).
-- Ordem: empresa inteira primeiro, depois fazenda, depois sub-área, depois id.
CREATE OR REPLACE FUNCTION app.concessoes_da_pagina(empresa_alvo bigint, pessoas bigint[])
RETURNS TABLE (pessoa_id bigint, cargo_nome text, cargo_base text, onde text, inicio_utc text, inicio_local text,
               comeca boolean, fim_utc text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    SELECT c.pessoa_id, ca.nome, ca.base,
           CASE
               WHEN c.fazenda_id IS NULL THEN 'Empresa inteira'
               WHEN c.sub_area_id IS NULL THEN COALESCE(f.nome, 'Fazenda')
               ELSE COALESCE(f.nome, 'Fazenda') || ' › ' || COALESCE(sa.nome, 'Sub-área')
           END,
           to_char(c.inicio AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
           to_char(c.inicio AT TIME ZONE 'America/Sao_Paulo', 'DD/MM/YYYY'),
           c.inicio > now(),
           CASE WHEN c.fim IS NULL THEN NULL
                ELSE to_char((c.fim - interval '1 microsecond') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
           END
      FROM app.concessao c
      JOIN app.cargo ca ON ca.id = c.cargo_id AND ca.empresa_id = c.empresa_id
      LEFT JOIN app.fazenda f ON f.id = c.fazenda_id AND f.empresa_id = c.empresa_id
      LEFT JOIN app.sub_area sa ON sa.id = c.sub_area_id AND sa.empresa_id = c.empresa_id
     WHERE c.empresa_id = empresa_alvo AND c.pessoa_id = ANY(pessoas)
       AND c.revogada_em IS NULL AND (c.fim IS NULL OR c.fim > now())
       AND app.concessao_coberta(ARRAY['convidar_pessoa', 'revogar_acesso', 'redefinir_senha']::text[],
                                 c.empresa_id, c.fazenda_id, c.sub_area_id)
     ORDER BY c.fazenda_id ASC NULLS FIRST, c.sub_area_id ASC NULLS FIRST, c.id
$$;
ALTER FUNCTION app.concessoes_da_pagina(bigint, bigint[]) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.concessoes_da_pagina(bigint, bigint[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.concessoes_da_pagina(bigint, bigint[]) TO app;
