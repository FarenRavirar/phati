-- Spec 021 Fase 2, T2.1 (fatia 1): acervo de fábrica na criação de empresa (Django `territorio.cadastro.criar_empresa`,
-- `cadastro.py:87-91`: `carregar_modelo_acervo`, `carregar_padroes_pessoais`, `carregar_esquema_rev06`,
-- `carregar_esquema_aef`). Migração aditiva (AGENTS §Código; spec 009 R4 e R5): só cria função, nada é removido ou
-- estreitado. Não edita 0001 a 0015 nem substitui `app.criar_empresa_com_titular`: `banco::empresa` chama esta função na
-- mesma transação, logo depois da criação da empresa.
--
-- Dados de fábrica copiados do Django, com a mesma forma: `servidor/catalogo/modelo_acervo.py` (TIPOS, ATRIBUTOS_MAT,
-- ATRIBUTOS_AEF), `servidor/catalogo/padroes_pessoais.py` (PADROES_DE_FABRICA, REGRAS_DE_FABRICA, REGRAS_DE_FABRICA_PRESENCA),
-- `servidor/catalogo/esquema.py` (criar_esquema: versão 1, obrigatoriedade 'opcional', demais campos no default da coluna).
-- Paridade conferida por oráculo (script fora do repositório): 0 diferenças contra o Django numa empresa nova.
--
-- Idempotente como o Django (`get_or_create` e "camada com esquema fica como está"): o que já existe na empresa não
-- muda e não duplica. Autoridade: a mesma de `app.pode_criar_empresa()`, checada na primeira instrução; sem ela,
-- `insufficient_privilege` e nada é gravado. Dono phati_migracao (BYPASSRLS), search_path fixo, EXECUTE só para app.

CREATE OR REPLACE FUNCTION app.carregar_acervo_de_fabrica(empresa bigint)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
    mat bigint;
    aef bigint;
    esquema_novo bigint;
    categoria_pessoal bigint;
BEGIN
    IF NOT app.pode_criar_empresa() THEN
        RAISE EXCEPTION 'sem autoridade de plataforma' USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- Tipos de estudo (Django `TIPOS`): nome sem caixa entre os ativos não se duplica.
    INSERT INTO app.tema (empresa_id, nome, descricao)
    SELECT empresa, t.nome, t.descricao
      FROM (VALUES
        ('Cadastro Documental e Fundiário', 'Limites da propriedade, divisões por matrícula e certificações fundiárias.'),
        ('Uso e Ocupação do Solo', 'Áreas de preservação, reserva legal, vegetação, autorização florestal e áreas úteis.'),
        ('Infraestrutura', 'Estrutura de campo, pontos de apoio, acessos e áreas de cascalho e de descarte.'),
        ('Caracterização Topográfica', 'Relevo e drenagem superficial, para planejamento operacional e prevenção de erosão.'),
        ('Estudos Geoestatísticos', 'Distribuição espacial do percentual de argila, com amostras, interpolação e resultado vetorizado.'),
        ('Prevenção e Combate a Incêndios', 'Zoneamento de risco e pontos de apoio para prevenção, monitoramento e combate a incêndios florestais.')
      ) AS t(nome, descricao)
     WHERE NOT EXISTS (
        SELECT 1 FROM app.tema x
         WHERE x.empresa_id = empresa AND lower(x.nome) = lower(t.nome) AND x.arquivada_em IS NULL);

    -- Camadas esperadas de cada tipo: posição = ordem_cadastro = ordem_desenho (Django `enumerate(camadas, start=1)`).
    INSERT INTO app.camada_esperada (empresa_id, tema_id, sigla, nome, descricao, geometrias, obrigatoriedade,
                                     ordem_cadastro, ordem_desenho)
    SELECT empresa, tm.id, c.sigla, c.nome, c.descricao, c.geometrias, c.obrigatoriedade, c.posicao, c.posicao
      FROM (VALUES
        ('Cadastro Documental e Fundiário', 1, 'APR', 'Perímetro Total', 'Limite integral da propriedade; referência de conferência.', '{poligono}'::text[], 'obrigatoria'),
        ('Cadastro Documental e Fundiário', 2, 'GP', 'Divisão de Grupos', 'Recortes internos de gestão, com matrículas vinculadas.', '{poligono}'::text[], 'opcional'),
        ('Cadastro Documental e Fundiário', 3, 'MAT', 'Divisão de Matrículas', 'Geometrias individualizadas por matrícula.', '{poligono}'::text[], 'obrigatoria'),
        ('Cadastro Documental e Fundiário', 4, 'SIGEF', 'Certificações SIGEF', 'Poligonais oficiais certificadas, com código e situação.', '{poligono}'::text[], 'quando_aplicavel'),
        ('Cadastro Documental e Fundiário', 5, 'SNCI', 'Certificações SNCI', 'Geometrias e dados do sistema anterior, quando existentes.', '{poligono}'::text[], 'quando_aplicavel'),
        ('Uso e Ocupação do Solo', 1, 'SERV', 'Servidão administrativa', 'Área sujeita a restrição por infraestrutura de utilidade pública.', '{poligono}'::text[], 'opcional'),
        ('Uso e Ocupação do Solo', 2, 'HID', 'Hidrografia', 'Corpos hídricos, sem buffer.', '{poligono}'::text[], 'quando_aplicavel'),
        ('Uso e Ocupação do Solo', 3, 'APP', 'Área de Preservação Permanente', 'Áreas classificadas como APP, de todos os tipos.', '{poligono}'::text[], 'quando_aplicavel'),
        ('Uso e Ocupação do Solo', 4, 'ARLR', 'Área de Reserva Legal Regular', 'Reserva Legal conforme os percentuais do bioma e da localização.', '{poligono}'::text[], 'quando_aplicavel'),
        ('Uso e Ocupação do Solo', 5, 'ARLS', 'Área de Reserva Legal Suplementar', 'Reserva Legal adicional por abertura após o marco temporal de 22/07/2008.', '{poligono}'::text[], 'quando_aplicavel'),
        ('Uso e Ocupação do Solo', 6, 'ARLC', 'Área de Reserva Legal Averbada', 'Reserva Legal destinada à compensação de obrigação ambiental.', '{poligono}'::text[], 'opcional'),
        ('Uso e Ocupação do Solo', 7, 'AVR', 'Área de Vegetação Remanescente', 'Vegetação nativa com potencial de incorporação à área útil, condicionada à viabilidade ambiental.', '{poligono}'::text[], 'quando_aplicavel'),
        ('Uso e Ocupação do Solo', 8, 'AEF', 'Autorização de Exploração Florestal', 'Poligonal integral da autorização, aberta ou não.', '{poligono}'::text[], 'quando_aplicavel'),
        ('Uso e Ocupação do Solo', 9, 'AEF Aberta', 'Autorização de Exploração Florestal Aberta', 'Parcela autorizada já aberta, que pode integrar talhões.', '{poligono}'::text[], 'quando_aplicavel'),
        ('Uso e Ocupação do Solo', 10, 'ARD', 'Área Requerida para Desmatamento', 'Saldo autorizado em AEF ainda fechada, com vegetação nativa.', '{poligono}'::text[], 'quando_aplicavel'),
        ('Uso e Ocupação do Solo', 11, 'AUA Consolidada', 'Área de Uso Alternativo Consolidada', 'Área útil com ocupação anterior ao marco temporal de 22/07/2008.', '{poligono}'::text[], 'obrigatoria'),
        ('Uso e Ocupação do Solo', 12, 'AUA Antropizada', 'Área de Uso Alternativo Antropizada', 'Área útil antropizada após o marco temporal.', '{poligono}'::text[], 'obrigatoria'),
        ('Uso e Ocupação do Solo', 13, 'TALH', 'Talhonamento', 'Áreas individualizadas de produção agrícola ou florestal.', '{poligono}'::text[], 'quando_aplicavel'),
        ('Uso e Ocupação do Solo', 14, 'AUA', 'Demais Áreas de Uso Alternativo', 'Acessos, sede, aceiros, pátios e demais usos úteis não talhonados.', '{poligono}'::text[], 'quando_aplicavel'),
        ('Infraestrutura', 1, 'SEDE', 'Localização da Sede', 'Estrutura administrativa principal.', '{ponto}'::text[], 'quando_aplicavel'),
        ('Infraestrutura', 2, 'APOI', 'Pontos de Apoio', 'Instalações secundárias de campo.', '{ponto}'::text[], 'quando_aplicavel'),
        ('Infraestrutura', 3, 'TORR', 'Torres de Radiocomunicação', 'Infraestrutura de comunicação.', '{ponto}'::text[], 'quando_aplicavel'),
        ('Infraestrutura', 4, 'PLUV', 'Pluviômetros', 'Monitoramento pluviométrico.', '{ponto}'::text[], 'quando_aplicavel'),
        ('Infraestrutura', 5, 'CASC', 'Cascalheiras Autorizadas', 'Limite autorizado; vincula o documento de autorização.', '{poligono}'::text[], 'quando_aplicavel'),
        ('Infraestrutura', 6, 'CALC', 'Disposição de Calcário e Manobra', 'Locais de descarga e manobra de veículos.', '{ponto}'::text[], 'quando_aplicavel'),
        ('Infraestrutura', 7, 'EROS', 'Ocorrências de Erosão', 'Registro de processos erosivos.', '{ponto}'::text[], 'quando_aplicavel'),
        ('Infraestrutura', 8, 'PEDR', 'Disposição de Pedras', 'Locais de concentração das pedras retiradas dos talhões.', '{ponto}'::text[], 'quando_aplicavel'),
        ('Infraestrutura', 9, 'ESTR', 'Rede de Estradas e Acessos Internos', 'Representação da rede viária interna.', '{linha}'::text[], 'quando_aplicavel'),
        ('Caracterização Topográfica', 1, 'CURV', 'Curvas de nível', 'Pontos de mesma altitude, com equidistância vertical definida.', '{linha}'::text[], 'quando_aplicavel'),
        ('Caracterização Topográfica', 2, 'HIPS', 'Hipsometria', 'Distribuição espacial das classes de altitude do terreno.', '{raster,poligono}'::text[], 'quando_aplicavel'),
        ('Caracterização Topográfica', 3, 'DECL', 'Declividade', 'Distribuição espacial das classes de inclinação do terreno.', '{raster,poligono}'::text[], 'quando_aplicavel'),
        ('Caracterização Topográfica', 4, 'MDE', 'Modelo Digital de Elevação', 'Representação matricial das elevações do terreno.', '{raster}'::text[], 'quando_aplicavel'),
        ('Caracterização Topográfica', 5, 'ESCO', 'Escoamento superficial', 'Caminhos preferenciais de escoamento e áreas de concentração do fluxo.', '{linha,raster}'::text[], 'quando_aplicavel'),
        ('Estudos Geoestatísticos', 1, 'PAMO', 'Pontos de coleta de amostras', 'Localização das amostras, com identificação e teor de argila.', '{ponto}'::text[], 'quando_aplicavel'),
        ('Estudos Geoestatísticos', 2, 'KRIG', 'Superfície interpolada por krigagem', 'Raster resultante da interpolação dos pontos.', '{raster}'::text[], 'quando_aplicavel'),
        ('Estudos Geoestatísticos', 3, 'ARGI', 'Distribuição espacial do percentual de argila', 'Resultado final vetorizado por classe de percentual.', '{poligono}'::text[], 'quando_aplicavel'),
        ('Prevenção e Combate a Incêndios', 1, 'ZRIN', 'Zoneamento de risco de incêndios', 'Classes de risco, conforme o produto do estudo.', '{poligono,raster}'::text[], 'quando_aplicavel'),
        ('Prevenção e Combate a Incêndios', 2, 'CAGU', 'Captação de água para combate a incêndios', 'Pontos de abastecimento dos equipamentos de combate.', '{ponto}'::text[], 'quando_aplicavel'),
        ('Prevenção e Combate a Incêndios', 3, 'SFVI', 'Localização das sedes de fazendas vizinhas', 'Sedes das propriedades vizinhas.', '{ponto}'::text[], 'quando_aplicavel')
      ) AS c(tema, posicao, sigla, nome, descricao, geometrias, obrigatoriedade)
      JOIN app.tema tm ON tm.empresa_id = empresa AND lower(tm.nome) = lower(c.tema) AND tm.arquivada_em IS NULL
     WHERE NOT EXISTS (
        SELECT 1 FROM app.camada_esperada x
         WHERE x.tema_id = tm.id AND lower(x.sigla) = lower(c.sigla) AND x.arquivada_em IS NULL);

    -- Regras de fábrica (Django `carregar_padroes_pessoais`): 9 padrões pessoais (`classificacao`, sem severidade),
    -- 2 fechamentos e 1 presença (severidade `alerta_de_regra`). Versão 1; o que já existe com o código fica.
    INSERT INTO app.regra (empresa_id, codigo, versao, tipo, parametros, severidade, mensagem)
    VALUES
        (empresa, 'pessoal_titular', 1, 'classificacao', '{"padrao":"titular"}', NULL, ''),
        (empresa, 'pessoal_proprietario', 1, 'classificacao', '{"padrao":"proprietario"}', NULL, ''),
        (empresa, 'pessoal_cpf', 1, 'classificacao', '{"padrao":"cpf"}', NULL, ''),
        (empresa, 'pessoal_cnpj', 1, 'classificacao', '{"padrao":"cnpj"}', NULL, ''),
        (empresa, 'pessoal_rg', 1, 'classificacao', '{"padrao":"rg"}', NULL, ''),
        (empresa, 'pessoal_telefone', 1, 'classificacao', '{"padrao":"telefone"}', NULL, ''),
        (empresa, 'pessoal_email', 1, 'classificacao', '{"padrao":"email"}', NULL, ''),
        (empresa, 'pessoal_e_mail', 1, 'classificacao', '{"padrao":"e mail"}', NULL, ''),
        (empresa, 'pessoal_endereco_pessoal', 1, 'classificacao', '{"padrao":"endereco pessoal"}', NULL, ''),
        (empresa, 'aef_fechamento', 1, 'fechamento',
         '{"alvo":"AEF","soma":["AEF Aberta","ARD"],"classes":["AEF Aberta","ARD"]}',
         'alerta_de_regra', 'AEF não fecha com AEF Aberta + ARD no perímetro'),
        (empresa, 'area_util_fechamento', 1, 'fechamento',
         '{"alvo":["AUA Consolidada","AUA Antropizada"],"soma":["TALH","AUA"],"classes":["AUA Consolidada","AUA Antropizada","TALH","AUA"]}',
         'alerta_de_regra', 'área útil não fecha: AUA Consolidada + AUA Antropizada diferente de Talhonamento + AUA'),
        (empresa, 'presenca_obrigatorias', 1, 'presenca', '{}',
         'alerta_de_regra', 'camada obrigatória do tema ausente da revisão')
    ON CONFLICT (empresa_id, codigo, versao) DO NOTHING;

    -- Esquema v1 da MAT (Django `carregar_esquema_rev06`): só se a MAT ativa ainda não tem esquema. Com ele, a marca
    -- `titularidade` aponta para a categoria de chave 'pessoal' (criada pela 0012 com a empresa). Restrição sem rótulo.
    SELECT c.id INTO mat FROM app.camada_esperada c
     WHERE c.empresa_id = empresa AND lower(c.sigla) = 'mat' AND c.arquivada_em IS NULL
     ORDER BY c.id LIMIT 1;
    IF mat IS NOT NULL AND NOT EXISTS (SELECT 1 FROM app.esquema_camada e WHERE e.camada_esperada_id = mat) THEN
        INSERT INTO app.esquema_camada (empresa_id, camada_esperada_id, versao)
        VALUES (empresa, mat, 1) RETURNING id INTO esquema_novo;
        INSERT INTO app.atributo_esperado (esquema_id, empresa_id, nome, rotulo, tipo, unidade, dominio, ordem)
        SELECT esquema_novo, empresa, a.nome, a.rotulo, a.tipo, a.unidade, a.dominio, a.ordem
          FROM (VALUES
            ('id_interno', 'ID interno permanente', 'texto', '', NULL::jsonb, 1),
            ('numero_matricula', 'Número da matrícula', 'texto', '', NULL::jsonb, 2),
            ('cartorio', 'Cartório', 'texto', '', NULL::jsonb, 3),
            ('cns', 'CNS', 'texto', '', NULL::jsonb, 4),
            ('municipio', 'Município', 'texto', '', NULL::jsonb, 5),
            ('uf', 'UF', 'texto', '', NULL::jsonb, 6),
            ('titularidade', 'Titularidade', 'texto', '', NULL::jsonb, 7),
            ('area_registral', 'Área registral', 'numero', 'ha', NULL::jsonb, 8),
            ('area_espacial', 'Área espacial', 'numero', 'ha', NULL::jsonb, 9),
            ('situacao_registral', 'Situação registral', 'texto', '', NULL::jsonb, 10),
            ('sistema', 'Sistema de certificação', 'escolha', '', '["SIGEF","SNCI"]'::jsonb, 11),
            ('codigo_parcela', 'Código da parcela', 'texto', '', NULL::jsonb, 12),
            ('area_certificada', 'Área certificada', 'numero', 'ha', NULL::jsonb, 13),
            ('situacao_certificacao', 'Situação da certificação', 'texto', '', NULL::jsonb, 14),
            ('data_consulta', 'Data da consulta', 'data', '', NULL::jsonb, 15),
            ('fonte', 'Fonte', 'texto', '', NULL::jsonb, 16),
            ('origem', 'Origem', 'texto', '', NULL::jsonb, 17),
            ('revisao_geometria', 'Revisão da geometria', 'texto', '', NULL::jsonb, 18),
            ('matricula_antecessora', 'Matrícula antecessora', 'texto', '', NULL::jsonb, 19),
            ('matricula_sucessora', 'Matrícula sucessora', 'texto', '', NULL::jsonb, 20),
            ('observacoes', 'Observações', 'texto', '', NULL::jsonb, 21)
          ) AS a(nome, rotulo, tipo, unidade, dominio, ordem);
        SELECT cd.id INTO categoria_pessoal FROM app.categoria_dado cd
         WHERE cd.empresa_id = empresa AND cd.chave = 'pessoal';
        IF categoria_pessoal IS NULL THEN
            RAISE EXCEPTION 'categoria de fábrica pessoal ausente' USING ERRCODE = 'no_data_found';
        END IF;
        INSERT INTO app.marca_atributo (empresa_id, camada_esperada_id, nome, categoria_dado_id, rotulo_do_mapa)
        VALUES (empresa, mat, 'titularidade', categoria_pessoal, false)
        ON CONFLICT (camada_esperada_id, nome) DO NOTHING;
    END IF;

    -- Esquema v1 de cada AEF ativa (Django `carregar_esquema_aef`): sem marca; camada com esquema fica como está.
    FOR aef IN
        SELECT c.id FROM app.camada_esperada c
         WHERE c.empresa_id = empresa AND lower(c.sigla) = 'aef' AND c.arquivada_em IS NULL
           AND NOT EXISTS (SELECT 1 FROM app.esquema_camada e WHERE e.camada_esperada_id = c.id)
    LOOP
        INSERT INTO app.esquema_camada (empresa_id, camada_esperada_id, versao)
        VALUES (empresa, aef, 1) RETURNING id INTO esquema_novo;
        INSERT INTO app.atributo_esperado (esquema_id, empresa_id, nome, rotulo, tipo, unidade, dominio, ordem)
        SELECT esquema_novo, empresa, a.nome, a.rotulo, a.tipo, a.unidade, NULL::jsonb, a.ordem
          FROM (VALUES
            ('processo', 'Processo', 'texto', '', 1),
            ('orgao_emissor', 'Órgão emissor', 'texto', '', 2),
            ('data_emissao', 'Data de emissão', 'data', '', 3),
            ('validade', 'Validade', 'data', '', 4),
            ('condicionantes', 'Condicionantes', 'texto', '', 5)
          ) AS a(nome, rotulo, tipo, unidade, ordem);
    END LOOP;
END
$$;
ALTER FUNCTION app.carregar_acervo_de_fabrica(bigint) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.carregar_acervo_de_fabrica(bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.carregar_acervo_de_fabrica(bigint) TO app;
