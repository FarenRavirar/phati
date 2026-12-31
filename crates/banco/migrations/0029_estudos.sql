-- Spec 024, T1.1 (migração aditiva): estende as tabelas tema, estudo, camada_esperada e envio_camada, criadas na 0003.
-- Sem CREATE TABLE, sem remoção, sem renomeação e sem estreitamento (AGENTS §Código; spec 009 R4 e R5). Não cria src_exigido
-- (é da 023 T1.5) nem publico_id nem as colunas da 0027 da 023.

-- (a) camada_esperada: configuração inicial de simbologia por tipo de camada (R2, D195). Valores provisórios: as cores
-- --camada-1..6 de servidor/projeto/static/projeto/agrion/tokens/colors.css, com --camada-1 como padrão da coluna.
-- Transparência não tem fonte no Django: 0 (opaco) é valor provisório, inferência a confirmar com a Tati (D195).
ALTER TABLE app.camada_esperada
    ADD COLUMN cor text NOT NULL DEFAULT '#2E7D6B' CHECK (cor ~ '^#[0-9A-Fa-f]{6}$'),
    ADD COLUMN preenchimento text NOT NULL DEFAULT '#2E7D6B' CHECK (preenchimento ~ '^#[0-9A-Fa-f]{6}$'),
    ADD COLUMN contorno text NOT NULL DEFAULT '#2E7D6B' CHECK (contorno ~ '^#[0-9A-Fa-f]{6}$'),
    ADD COLUMN transparencia smallint NOT NULL DEFAULT 0 CHECK (transparencia BETWEEN 0 AND 100);

-- (a) camada_esperada: valores fechados, os mesmos do Django (servidor/catalogo/models.py GEOMETRIAS e OBRIGATORIEDADES).
ALTER TABLE app.camada_esperada
    ADD CONSTRAINT camada_esperada_geometrias_conhecidas
        CHECK (geometrias <@ ARRAY['ponto', 'linha', 'poligono', 'raster']::text[]),
    ADD CONSTRAINT camada_esperada_obrigatoriedade_conhecida
        CHECK (obrigatoriedade IN ('obrigatoria', 'opcional', 'quando_aplicavel'));

-- (b) estudo: nome único entre os ativos da fazenda, sem diferenciar maiúscula (Django `_nome_ativo_unico('catalogo_estudo', 'fazenda')`, R5).
CREATE UNIQUE INDEX estudo_nome_ativo_unico ON app.estudo (empresa_id, fazenda_id, lower(nome))
    WHERE arquivada_em IS NULL;

-- (d) envio_camada: camada informada exige camada esperada (R7). A regra fica no servidor
-- (dominio::catalogo::camada_do_envio_valida), não em CHECK na tabela existente: migração aditiva não estreita
-- tabela existente (spec 009 R4 e R5).

-- Sem GRANT para o papel app nesta migração: o GRANT de tema, estudo e camada_esperada vai junto da primeira rota que
-- os lê ou grava (adiado de propósito; sem rota, app recebe 42501, medido em paridade_esquema.rs). Quando a rota vier,
-- ela concede SELECT, INSERT e UPDATE e USAGE nas sequências, sob as RLS já existentes (0003, FORCE ROW LEVEL SECURITY).

-- Escrita por ação, no mesmo mecanismo de app.autorizado (sem lista paralela). A política de escopo da 0003 usa 'ver'
-- para todos os comandos; estas restritivas exigem a ação de gravação (INSERT e UPDATE) e se somam a ela (AND).
-- Leitura não muda: continua só sob 'ver'.
CREATE POLICY tema_insercao_gerenciar ON app.tema AS RESTRICTIVE FOR INSERT
    WITH CHECK (app.autorizado(empresa_id, NULL, NULL, 'gerenciar_tipo_estudo'));
CREATE POLICY tema_alteracao_gerenciar ON app.tema AS RESTRICTIVE FOR UPDATE
    USING (app.autorizado(empresa_id, NULL, NULL, 'gerenciar_tipo_estudo'))
    WITH CHECK (app.autorizado(empresa_id, NULL, NULL, 'gerenciar_tipo_estudo'));
CREATE POLICY camada_esperada_insercao_gerenciar ON app.camada_esperada AS RESTRICTIVE FOR INSERT
    WITH CHECK (app.autorizado(empresa_id, NULL, NULL, 'gerenciar_tipo_estudo'));
CREATE POLICY camada_esperada_alteracao_gerenciar ON app.camada_esperada AS RESTRICTIVE FOR UPDATE
    USING (app.autorizado(empresa_id, NULL, NULL, 'gerenciar_tipo_estudo'))
    WITH CHECK (app.autorizado(empresa_id, NULL, NULL, 'gerenciar_tipo_estudo'));
CREATE POLICY estudo_insercao_criar ON app.estudo AS RESTRICTIVE FOR INSERT
    WITH CHECK (app.autorizado(empresa_id, fazenda_id, NULL, 'criar_estudo'));
CREATE POLICY estudo_alteracao_criar ON app.estudo AS RESTRICTIVE FOR UPDATE
    USING (app.autorizado(empresa_id, fazenda_id, NULL, 'criar_estudo'))
    WITH CHECK (app.autorizado(empresa_id, fazenda_id, NULL, 'criar_estudo'));

-- Ações de permissão criar_estudo (930) e gerenciar_tipo_estudo (931) já estão no catálogo (0012). Os cargos de base
-- Administrador já existentes ganham as duas; a função criar_empresa_com_titular (0012) já concede o catálogo inteiro
-- ao Administrador, então empresas criadas depois recebem as duas sem esta concessão.
-- app.cargo tem FORCE RLS: o dono sem contexto lê zero cargos e a concessão some em silêncio (medido em
-- migracao_0029_dono). Mesmo recurso da 0011 e da 0026: phati_migracao (BYPASSRLS) só neste bloco.
-- Função da concessão: a importação (`banco importar`, instalação nova) a chama de novo depois de gravar os cargos do
-- Django, que não trazem as ações (importar.rs, `conceder_permissoes_cargos_importados`).
SET LOCAL ROLE phati_migracao;
CREATE OR REPLACE FUNCTION app.conceder_criar_estudo_e_gerenciar_tipo_estudo() RETURNS void LANGUAGE sql AS $$
    INSERT INTO app.cargo_permissao (cargo_id, permissao_id)
    SELECT c.id, p.id
      FROM app.cargo c
      JOIN app.permissao p ON p.chave IN ('criar_estudo', 'gerenciar_tipo_estudo')
     WHERE c.base = 'administrador'
       AND c.de_base
    ON CONFLICT (cargo_id, permissao_id) DO NOTHING;
$$;
REVOKE EXECUTE ON FUNCTION app.conceder_criar_estudo_e_gerenciar_tipo_estudo() FROM PUBLIC;
SELECT app.conceder_criar_estudo_e_gerenciar_tipo_estudo();
RESET ROLE;
