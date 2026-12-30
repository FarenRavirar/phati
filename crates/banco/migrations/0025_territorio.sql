-- Spec 022 (Fases 1 e 2, frente J): cadastro de empresa, fazenda e sub-área pelo papel app, com a mesma regra
-- de acesso do Django (servidor/territorio/cadastro.py). Migração aditiva (spec 009 R4 e R5): só índice, restrição,
-- GRANT e política novos. As tabelas empresa, fazenda, sub_area e nivel_divisao vêm de 0001, 0003 e 0009 e não são recriadas.
-- Sem DELETE e sem INSERT em empresa (ela nasce por app.criar_empresa_com_titular, 0012). Arquivar é a fase 3.

-- Nome ativo único, sem diferenciar maiúscula. Arquivado sai do índice e libera o nome.
CREATE UNIQUE INDEX empresa_nome_ativo_unico ON app.empresa (lower(nome)) WHERE arquivada_em IS NULL;
CREATE UNIQUE INDEX fazenda_nome_ativo_unico ON app.fazenda (empresa_id, lower(nome)) WHERE arquivada_em IS NULL;
-- Raiz tem pai_id nulo: NULLS NOT DISTINCT faz duas raízes com o mesmo nome na fazenda colidirem.
CREATE UNIQUE INDEX sub_area_nome_ativo_unico ON app.sub_area (fazenda_id, pai_id, lower(nome)) NULLS NOT DISTINCT
    WHERE arquivada_em IS NULL;

-- Limites do cadastro: nome até 200 (domínio: nome_valido); nível de 1 a 3 (Django NIVEL_MAXIMO).
ALTER TABLE app.empresa ADD CONSTRAINT empresa_nome_ate_200 CHECK (char_length(nome) <= 200);
ALTER TABLE app.fazenda ADD CONSTRAINT fazenda_nome_ate_200 CHECK (char_length(nome) <= 200);
ALTER TABLE app.sub_area ADD CONSTRAINT sub_area_nome_ate_200 CHECK (char_length(nome) <= 200);
ALTER TABLE app.sub_area ADD CONSTRAINT sub_area_nivel_de_1_a_3 CHECK (nivel BETWEEN 1 AND 3);
ALTER TABLE app.nivel_divisao ADD CONSTRAINT nivel_divisao_de_1_a_3 CHECK (nivel BETWEEN 1 AND 3);

-- Listagem de fazendas da empresa (ativas primeiro, por nome).
CREATE INDEX fazenda_listagem_idx ON app.fazenda (empresa_id, arquivada_em, nome);

-- GRANT mínimo por coluna. Colunas de arquivamento ficam fora: quem grava arquivada_em é a fase 3.
GRANT INSERT (empresa_id, nome, municipio) ON app.fazenda TO app;
GRANT UPDATE (nome, municipio) ON app.fazenda TO app;
GRANT INSERT (empresa_id, fazenda_id, pai_id, nome, nivel, caminho) ON app.sub_area TO app;
GRANT UPDATE (nome) ON app.sub_area TO app;
GRANT UPDATE (nome) ON app.empresa TO app;
-- Identidade das novas linhas. Sem RETURNING: a linha recém-criada não passa na leitura da 0001 (ver abaixo).
GRANT USAGE ON SEQUENCE app.fazenda_id_seq, app.sub_area_id_seq TO app;

-- Permissiva só exige contexto assinado válido, para a linha nova não ser barrada pela política ALL de escopo da 0001
-- (ela checa `ver` sobre um id que ainda não existe). A decisão de criar é da restritiva abaixo: restritivas são somadas
-- por AND às permissivas.
CREATE POLICY fazenda_criacao_com_contexto ON app.fazenda AS PERMISSIVE FOR INSERT WITH CHECK (app.contexto_valido());
CREATE POLICY sub_area_criacao_com_contexto ON app.sub_area AS PERMISSIVE FOR INSERT WITH CHECK (app.contexto_valido());

-- Criar fazenda: permissão de criação na empresa (Django criar_fazenda, sem alvo de fazenda).
CREATE POLICY fazenda_criar_restritiva ON app.fazenda AS RESTRICTIVE FOR INSERT
    WITH CHECK (app.autorizado(empresa_id, NULL, NULL, 'criar_fazenda'));

-- Criar sub-área: permissão no pai (ou na fazenda, se raiz). pai_id nulo cai no nível da fazenda.
CREATE POLICY sub_area_criar_restritiva ON app.sub_area AS RESTRICTIVE FOR INSERT
    WITH CHECK (app.autorizado(empresa_id, fazenda_id, pai_id, 'criar_sub_area'));

-- Atualizar: o WITH CHECK exige `renomear` no alvo. O USING aceita também a ação de criar, porque a criação trava a
-- linha do pai (Django `_travar`: empresa para fazenda; fazenda ou pai para sub-área). Quem só cria trava, não renomeia.
CREATE POLICY empresa_renomear_restritiva ON app.empresa AS RESTRICTIVE FOR UPDATE
    USING (app.autorizado(id, NULL, NULL, 'renomear') OR app.autorizado(id, NULL, NULL, 'criar_fazenda'))
    WITH CHECK (app.autorizado(id, NULL, NULL, 'renomear'));

CREATE POLICY fazenda_renomear_restritiva ON app.fazenda AS RESTRICTIVE FOR UPDATE
    USING (app.autorizado(empresa_id, id, NULL, 'renomear')
        OR app.autorizado(empresa_id, id, NULL, 'criar_sub_area')
        OR EXISTS (
            SELECT 1 FROM app.sub_area s
             WHERE s.empresa_id = fazenda.empresa_id
               AND s.fazenda_id = fazenda.id
               AND app.autorizado(s.empresa_id, s.fazenda_id, s.id, 'criar_sub_area')
        ))
    WITH CHECK (app.autorizado(empresa_id, id, NULL, 'renomear'));

-- Quem tem criar_sub_area só numa sub-área também trava a fazenda (Django `_travar(fazenda)` antes de decidir no pai).
-- Sem esta permissiva, `fazenda_escopo` (0001) nega o `SELECT ... FOR NO KEY UPDATE` do cadastro; a restritiva acima
-- decide a trava, e o WITH CHECK de `fazenda_renomear_restritiva` continua exigindo `renomear` na fazenda.
CREATE POLICY fazenda_travar_por_sub_area ON app.fazenda AS PERMISSIVE FOR UPDATE
    USING (EXISTS (
        SELECT 1 FROM app.sub_area s
         WHERE s.empresa_id = fazenda.empresa_id
           AND s.fazenda_id = fazenda.id
           AND app.autorizado(s.empresa_id, s.fazenda_id, s.id, 'criar_sub_area')
    ))
    WITH CHECK (EXISTS (
        SELECT 1 FROM app.sub_area s
         WHERE s.empresa_id = fazenda.empresa_id
           AND s.fazenda_id = fazenda.id
           AND app.autorizado(s.empresa_id, s.fazenda_id, s.id, 'criar_sub_area')
    ));

CREATE POLICY sub_area_renomear_restritiva ON app.sub_area AS RESTRICTIVE FOR UPDATE
    USING (app.autorizado(empresa_id, fazenda_id, id, 'renomear') OR app.autorizado(empresa_id, fazenda_id, id, 'criar_sub_area'))
    WITH CHECK (app.autorizado(empresa_id, fazenda_id, id, 'renomear'));

-- A escrita e o `pode()` leem a cascata de arquivamento como papel `app`; a 0013 só tirou o EXECUTE de PUBLIC. Sem este
-- GRANT todo cadastro falha com 42501, que a API traduz em "não encontrado" (só aparece testando com o papel app).
GRANT EXECUTE ON FUNCTION app.escopo_arquivado_de(bigint, bigint, bigint) TO app;


-- Ação sobre a empresa exige concessão da empresa; concessão limitada a fazenda não é escopo empresarial.
-- Leitura mantém a expansão de acesso por fazenda.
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
          AND (alvo_fazenda IS NOT NULL OR acao = 'ver' OR c.fazenda_id IS NULL)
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
ALTER FUNCTION app.autorizado(bigint,bigint,bigint,text,text,integer) OWNER TO phati_migracao;
