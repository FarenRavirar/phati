-- Spec 021 Fase 2, F1 (T2.1): criar empresa com o Administrador titular por CPF (Django `territorio.cadastro.criar_empresa`).
-- Migração aditiva (AGENTS §Código; spec 009 R4 e R5): nada é removido, renomeado ou estreitado. Não edita 0001 a 0011.

-- ===== Catálogo: ações que o Django dá aos cargos de base (`servidor/permissao/migrations/0001..0017`) =====
-- São 44 ações novas que o Django dá a algum cargo de base. O Administrador leva o catálogo inteiro menos as de
-- plataforma (`ACOES_DA_PLATAFORMA`: criar_empresa, ver_monitor_google, ver_armazenamento_plataforma), que ficam de fora.
-- 'ver' (id 1, texto do Django `0001_initial.py:9`) entra junto: a composição de todo cargo precisa dela. A semente
-- (seed/sintetico.sql) grava a mesma linha com ON CONFLICT (chave) DO UPDATE. Ids fixos a partir de 901 (como a 0011).
-- ON CONFLICT (chave): chave que já existe mantém o id que tem e recebe a descrição e o delegável desta linha (banco semeado
-- antes trazia 'ver' com delegavel=false, o default da 0003, e DO NOTHING deixava o Curador sem poder convidar).
INSERT INTO app.permissao (id, chave, descricao, delegavel) VALUES
    (1, 'ver', 'Ver o território e seus dados', true),
    (901, 'baixar_pacote_offline', 'Baixar o pacote offline', true),
    (902, 'baixar_documento', 'Baixar documento', true),
    (903, 'criar_registro_campo', 'Criar registro de campo', true),
    (904, 'propor_alteracao_atributo', 'Propor alteração de atributo', true),
    (905, 'revisar_trabalho_de_outro', 'Revisar trabalho de outra pessoa', true),
    (906, 'validar_registro', 'Validar registro de campo', true),
    (907, 'validar_atributo', 'Validar atributo', true),
    (908, 'conferir_revisao_enviada', 'Conferir revisão enviada', true),
    (909, 'enviar_revisao_camada', 'Enviar revisão de camada', true),
    (910, 'aprovar_atributo', 'Aprovar atributo', true),
    (911, 'aprovar_geometria', 'Aprovar geometria', false),
    (912, 'tornar_revisao_vigente', 'Tornar revisão vigente', false),
    (913, 'publicar_camada', 'Publicar camada', true),
    (914, 'subir_documento', 'Subir documento', true),
    (915, 'definir_validade_documento', 'Definir validade de documento', true),
    (916, 'convidar_pessoa', 'Convidar pessoa', true),
    (917, 'revogar_acesso', 'Revogar acesso', true),
    (918, 'redefinir_senha', 'Iniciar redefinição de senha de outra pessoa', true),
    (919, 'configurar_prazos_escalada', 'Configurar prazos de escalada', true),
    (920, 'configurar_categorias_campos', 'Configurar categorias e campos', true),
    (921, 'configurar_niveis_divisao', 'Configurar níveis da divisão da fazenda', true),
    (922, 'ajustar_expiracao_pacote', 'Ajustar expiração do pacote offline', true),
    (923, 'criar_fazenda', 'Criar fazenda', true),
    (924, 'criar_sub_area', 'Criar sub-área', true),
    (925, 'gerenciar_cargo', 'Criar e alterar cargo', true),
    (926, 'renomear', 'Renomear empresa, fazenda ou sub-área', false),
    (927, 'arquivar', 'Arquivar empresa, fazenda ou sub-área', false),
    (928, 'desarquivar', 'Desarquivar empresa, fazenda ou sub-área', false),
    (929, 'ver_atividade', 'Ver a atividade recente do painel Início (só o Administrador e o Curador de base)', false),
    (930, 'criar_estudo', 'Criar estudo na fazenda', true),
    (931, 'gerenciar_tipo_estudo', 'Gerenciar tipos de estudo e camadas esperadas da empresa', true),
    (932, 'ver_revisao_em_analise', 'Ver revisão em análise do estudo', true),
    (933, 'gerenciar_categoria_documento', 'Criar, editar e arquivar categoria de documento da empresa', true),
    (934, 'eliminar_documento', 'Eliminar documento definitivamente, com justificativa', false),
    (935, 'ajustar_cota_armazenamento', 'Ajustar a cota de armazenamento da fazenda (empresa inteira)', false),
    (936, 'gerenciar_categoria_dado', 'Criar, renomear e arquivar categoria de dado da empresa', true),
    (937, 'gerenciar_esquema_atributo', 'Gerenciar o esquema de atributos da camada esperada', false),
    (938, 'gerenciar_regras_acervo', 'Gerenciar os padrões pessoais de classificação do catálogo', false),
    (939, 'gerenciar_quadro_areas', 'Digitar e importar o quadro de áreas do estudo', false),
    (940, 'registrar_certificacao', 'Registrar certificação fundiária e cruzamento SIGEF ou CAR', false),
    (941, 'definir_restricao_atributo', 'Definir categoria de dado e rótulo do mapa de um atributo', false),
    (942, 'ver_resultado_conferencia', 'Ver o resultado de conferência de regras do estudo', false),
    (943, 'exportar_dados', 'Exportar a lista de fazendas em CSV (só o Administrador e o Curador de base)', false),
    (944, 'ver_auditoria', 'Ler a auditoria da empresa (só o Administrador)', false)
ON CONFLICT (chave) DO UPDATE SET descricao = EXCLUDED.descricao, delegavel = EXCLUDED.delegavel;
-- A sequência não viu os ids fixos acima: avança para o maior (nunca recua), para a próxima inserção sem id não colidir.
SELECT setval(pg_get_serial_sequence('app.permissao', 'id'),
              GREATEST(944, COALESCE(pg_sequence_last_value(pg_get_serial_sequence('app.permissao', 'id')), 0)));

-- ===== Autoridade de plataforma (uma só: a rota a consulta antes de ler o corpo, e a função de criação a repete) =====
-- Lê o contexto assinado (`app.contexto()`, zero linhas sem assinatura válida) e a flag da pessoa no banco.
CREATE OR REPLACE FUNCTION app.pode_criar_empresa()
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    SELECT EXISTS (
        SELECT 1 FROM app.contexto() c
         WHERE c.de_plataforma AND app.administrador_de_plataforma(c.pessoa_id)
    )
$$;
ALTER FUNCTION app.pode_criar_empresa() OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.pode_criar_empresa() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.pode_criar_empresa() TO app;

-- ===== Finalidade do pedido de senha (coluna nova, aditiva) =====
-- 'redefinicao': esqueci a senha, 10 min. 'criacao': link de criar a senha de pessoa nova (convite por CPF novo e titular de
-- empresa), 24 h. O intervalo e o teto de esqueci-senha contam só 'redefinicao': convite pendente não bloqueia o esqueci.
ALTER TABLE app.pedido_redefinicao ADD COLUMN finalidade text NOT NULL DEFAULT 'redefinicao'
    CHECK (finalidade IN ('redefinicao', 'criacao'));

-- ===== Criação de empresa (Django `criar_empresa`, `cadastro.py:66-106`) =====
-- SECURITY DEFINER com dono phati_migracao (BYPASSRLS), no molde da 0009: search_path fixo, REVOKE de PUBLIC, EXECUTE só
-- para app. O papel app não ganha INSERT em nenhuma tabela: a empresa nasce só por esta função. A autoridade é a de
-- `app.pode_criar_empresa()`, checada aqui dentro: sem ela, `insufficient_privilege` e nada é gravado.
-- Parâmetros de identidade chegam já como texto de busca e cifra (CPF nunca em claro). O titular não recebe senha: nasce
-- com senha_hash vazio (login recusa) e com um link de criar senha, 24 h, uso único; chega aqui só o SHA-256 do segredo.
-- Nomes das saídas com sufixo, porque RETURNS TABLE vira variável de PL/pgSQL e colidiria com as colunas das tabelas.
CREATE OR REPLACE FUNCTION app.criar_empresa_com_titular(
    nome_empresa text,
    nome_titular text,
    email_titular text,
    cpf_busca_titular text,
    cpf_cifrado_titular bytea,
    hash_segredo_titular text
)
RETURNS TABLE (id_empresa bigint, id_titular bigint, id_cargo_administrador bigint, id_concessao bigint)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
    quem bigint;
    nova_empresa bigint;
    novo_titular bigint;
    cargo_admin bigint;
    nova_concessao bigint;
    ausentes integer;
    -- Lista do Django (`servidor/permissao/cargos_base.py:12-34`). Administrador leva o catálogo inteiro menos as de plataforma.
    -- O Curador de fábrica também recebe `ver_tabela_atributos` (0011: `conceder_ver_tabela_atributos`).
    acoes_tecnico text[] := ARRAY['ver', 'baixar_pacote_offline', 'baixar_documento', 'criar_registro_campo',
                                  'propor_alteracao_atributo', 'revisar_trabalho_de_outro'];
    acoes_curador text[] := ARRAY['ver', 'baixar_pacote_offline', 'baixar_documento', 'criar_registro_campo',
                                  'propor_alteracao_atributo', 'revisar_trabalho_de_outro',
                                  'validar_registro', 'validar_atributo', 'conferir_revisao_enviada',
                                  'aprovar_atributo', 'subir_documento', 'definir_validade_documento',
                                  'convidar_pessoa', 'revogar_acesso', 'exportar_dados', 'ver_atividade',
                                  'ver_revisao_em_analise', 'gerenciar_categoria_documento',
                                  'ver_resultado_conferencia', 'ver_tabela_atributos'];
    acoes_usuario text[] := ARRAY['ver', 'baixar_pacote_offline'];
    acoes_de_plataforma text[] := ARRAY['criar_empresa', 'ver_monitor_google', 'ver_armazenamento_plataforma'];
BEGIN
    IF NOT app.pode_criar_empresa() THEN
        RAISE EXCEPTION 'criar_empresa: sem autoridade de plataforma' USING ERRCODE = 'insufficient_privilege';
    END IF;
    SELECT c.pessoa_id INTO quem FROM app.contexto() c WHERE c.de_plataforma LIMIT 1;

    -- Ação da composição fora do catálogo recusa a criação inteira: não some em silêncio no JOIN.
    SELECT count(*) INTO ausentes
      FROM unnest(acoes_tecnico || acoes_curador || acoes_usuario) AS a(chave)
     WHERE NOT EXISTS (SELECT 1 FROM app.permissao p WHERE p.chave = a.chave);
    IF ausentes > 0 THEN
        RAISE EXCEPTION 'criar_empresa: % ação(ões) da composição fora do catálogo app.permissao', ausentes
            USING ERRCODE = 'check_violation';
    END IF;

    -- Nome ativo único entre empresas, sem diferenciar maiúscula (Django `lower(nome)` entre ativas, `territorio/migrations/0006`,
    -- D093 item 2). A trava de transação serializa as criações com o mesmo nome: sem ela, duas transações viam o nome livre e gravavam as duas.
    -- Sem índice único: a base real não foi medida (só o banco de teste), e um índice falharia a migração inteira.
    PERFORM pg_advisory_xact_lock(hashtext('app.empresa.nome_ativo'), hashtext(lower(nome_empresa)));
    IF EXISTS (SELECT 1 FROM app.empresa e WHERE lower(e.nome) = lower(nome_empresa) AND e.arquivada_em IS NULL) THEN
        RAISE EXCEPTION 'nome_duplicado' USING ERRCODE = 'unique_violation';
    END IF;

    INSERT INTO app.empresa (nome) VALUES (nome_empresa) RETURNING id INTO nova_empresa;
    -- Níveis 1 e 2 com nome (Django `NOMES_PADRAO_DOS_NIVEIS`); o nível 3 nasce sem nome.
    INSERT INTO app.nivel_divisao (empresa_id, nivel, nome) VALUES (nova_empresa, 1, 'Gleba'), (nova_empresa, 2, 'Talhão');

    -- Quatro cargos de base, com o nível do Django (`NIVEL_DA_BASE`).
    INSERT INTO app.cargo (empresa_id, nome, nivel, base, de_base) VALUES
        (nova_empresa, 'Administrador', 4, 'administrador', true),
        (nova_empresa, 'Curador', 3, 'curador', true),
        (nova_empresa, 'Técnico', 2, 'tecnico', true),
        (nova_empresa, 'Usuário', 1, 'usuario', true);

    INSERT INTO app.cargo_permissao (cargo_id, permissao_id)
    SELECT c.id, p.id
      FROM app.cargo c
      JOIN app.permissao p ON p.chave <> ALL (acoes_de_plataforma)
     WHERE c.empresa_id = nova_empresa AND c.base = 'administrador';

    INSERT INTO app.cargo_permissao (cargo_id, permissao_id)
    SELECT c.id, p.id
      FROM app.cargo c
      JOIN app.permissao p ON p.chave = ANY (
            CASE c.base WHEN 'curador' THEN acoes_curador WHEN 'tecnico' THEN acoes_tecnico ELSE acoes_usuario END)
     WHERE c.empresa_id = nova_empresa AND c.base <> 'administrador';

    -- Categorias de fábrica (Django `CATEGORIAS_DE_FABRICA`).
    INSERT INTO app.categoria_dado (empresa_id, nome, chave) VALUES
        (nova_empresa, 'Geral', NULL),
        (nova_empresa, 'Dado pessoal', 'pessoal');

    -- Titular. O CPF legado recebe o mesmo texto de `banco::valor_legado` (sem CPF em claro).
    novo_titular := nextval(pg_get_serial_sequence('app.pessoa', 'id'));
    INSERT INTO app.pessoa (id, cpf, senha_hash, cpf_busca, cpf_cifrado, nome, email,
                            deve_trocar_senha, senha_temporaria_ate, empresa_origem_id)
    VALUES (novo_titular, 'removido:' || novo_titular, '', cpf_busca_titular, cpf_cifrado_titular,
            nome_titular, email_titular, true, NULL, nova_empresa);
    -- Link de criar senha: uso único, 24 h, preso à pessoa. Quem criou a empresa não recebe nada disto.
    INSERT INTO app.pedido_redefinicao (pessoa_id, hash_segredo, solicitado_por_id, expira_em, finalidade)
    VALUES (novo_titular, hash_segredo_titular, quem, now() + interval '24 hours', 'criacao');
    UPDATE app.empresa SET titular_id = novo_titular WHERE id = nova_empresa;

    -- Concessão do Administrador na empresa inteira (fazenda e sub-área nulas), concedida por quem criou.
    SELECT c.id INTO cargo_admin FROM app.cargo c WHERE c.empresa_id = nova_empresa AND c.base = 'administrador';
    INSERT INTO app.concessao (pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id, concedida_por_id)
    VALUES (novo_titular, nova_empresa, NULL, NULL, cargo_admin, quem)
    RETURNING id INTO nova_concessao;

    RETURN QUERY SELECT nova_empresa, novo_titular, cargo_admin, nova_concessao;
END
$$;
ALTER FUNCTION app.criar_empresa_com_titular(text, text, text, text, bytea, text) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.criar_empresa_com_titular(text, text, text, text, bytea, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.criar_empresa_com_titular(text, text, text, text, bytea, text) TO app;
