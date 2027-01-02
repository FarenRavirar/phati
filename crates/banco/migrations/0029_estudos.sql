-- Spec 024, T1.1 (migração aditiva): estende as tabelas tema, estudo, camada_esperada e envio_camada, criadas na 0003.
-- Sem CREATE TABLE, sem remoção, sem renomeação e sem estreitamento (AGENTS §Código; spec 009 R4 e R5). Não cria src_exigido
-- (é da 023 T1.5) nem publico_id nem as colunas da 0027 da 023.

-- (a) camada_esperada: configuração inicial de simbologia por tipo de camada (R2, D195; D227 para as cores). Valores
-- provisórios: as cores --camada-1..6 de servidor/projeto/static/projeto/agrion/tokens/colors.css, com --camada-1 como
-- padrão da coluna. Transparência não tem fonte no Django nem na decisão D227: a paleta definitiva da Tati (D195) segue
-- em aberto. Ausente não é zero: coluna nula e sem default; nenhum valor é inferido.
ALTER TABLE app.camada_esperada
    ADD COLUMN cor text NOT NULL DEFAULT '#2E7D6B' CHECK (cor ~ '^#[0-9A-Fa-f]{6}$'),
    ADD COLUMN preenchimento text NOT NULL DEFAULT '#2E7D6B' CHECK (preenchimento ~ '^#[0-9A-Fa-f]{6}$'),
    ADD COLUMN contorno text NOT NULL DEFAULT '#2E7D6B' CHECK (contorno ~ '^#[0-9A-Fa-f]{6}$'),
    ADD COLUMN transparencia smallint CHECK (transparencia BETWEEN 0 AND 100);

-- (a) camada_esperada: geometrias e obrigatoriedade já existem na tabela (0003); os valores fechados ficam no
-- servidor/domínio (dominio::catalogo::camada_esperada_valida), sem CHECK em coluna de tabela existente (spec 009 R4 e R5).

-- (b) estudo: nome único entre ativos da fazenda, sem diferenciar maiúscula (R5), fica no servidor/domínio
-- (dominio::catalogo::nome_de_estudo_disponivel), sem índice único novo em tabela existente (spec 009 R4 e R5).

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
