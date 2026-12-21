-- bluegreen: incompativel-por-design. Motivo: `ALTER COLUMN fazenda_id DROP NOT NULL` em `app.concessao` (concessão de empresa inteira,
-- 14 de 19 medidas no Django em 2026-12-20). Exceção autorizada pelo mantenedor (AskUserQuestion, 2026-12-20), só para esta migração.
-- A 0003 é nova e não foi implantada; o banco Rust é de teste. Afrouxa a regra (nulo), não remove dado.
-- Migração aditiva de paridade com o banco Django (spec 020 R33; plan.md §"Decisão: paridade de dados Django → Rust").
-- Regra: aditiva, sem remoção, sem renomeação, sem troca de tipo e sem estreitamento. Colunas novas são nulas ou têm DEFAULT.
-- `cargo.base` (medido no Django em 2026-12-20: administrador 8, curador 8, tecnico 10, usuario 8; nenhum nulo) já existe em 0002.
-- `falhas_consecutivas` e `bloqueada_ate` do Django mapeiam para `falhas_login` e `bloqueado_ate` já existentes
-- em 0001 (mesmo significado); não são duplicadas aqui.

-- Pessoa: colunas do cadastro Django (nome, e-mail, último acesso, troca de senha, administrador de plataforma).
ALTER TABLE app.pessoa
    ADD COLUMN nome text,
    ADD COLUMN email text,
    ADD COLUMN ultimo_acesso timestamptz,
    ADD COLUMN deve_trocar_senha boolean NOT NULL DEFAULT false,
    ADD COLUMN senha_temporaria_ate timestamptz,
    ADD COLUMN administrador_plataforma boolean NOT NULL DEFAULT false,
    ADD COLUMN empresa_origem_id bigint REFERENCES app.empresa(id);

ALTER TABLE app.empresa
    ADD COLUMN criada_em timestamptz NOT NULL DEFAULT now(),
    ADD COLUMN titular_id bigint REFERENCES app.pessoa(id),
    ADD COLUMN arquivada_em timestamptz,
    ADD COLUMN arquivada_por_id bigint REFERENCES app.pessoa(id),
    ADD COLUMN arquivamento uuid,
    ADD CONSTRAINT empresa_arquivamento_coerente CHECK (
        (arquivada_em IS NULL AND arquivada_por_id IS NULL AND arquivamento IS NULL)
        OR (arquivada_em IS NOT NULL AND arquivada_por_id IS NOT NULL AND arquivamento IS NOT NULL));

-- `municipio` já existe desde 0002, nullable (não duplicado aqui; o Django usa default ''; o importador converte).
ALTER TABLE app.fazenda
    ADD COLUMN criada_em timestamptz NOT NULL DEFAULT now(),
    ADD COLUMN arquivada_em timestamptz,
    ADD COLUMN arquivada_por_id bigint REFERENCES app.pessoa(id),
    ADD COLUMN arquivamento uuid,
    ADD CONSTRAINT fazenda_arquivamento_coerente CHECK (
        (arquivada_em IS NULL AND arquivada_por_id IS NULL AND arquivamento IS NULL)
        OR (arquivada_em IS NOT NULL AND arquivada_por_id IS NOT NULL AND arquivamento IS NOT NULL));

ALTER TABLE app.sub_area
    ADD COLUMN arquivada_em timestamptz,
    ADD COLUMN arquivada_por_id bigint REFERENCES app.pessoa(id),
    ADD COLUMN arquivamento uuid,
    ADD CONSTRAINT sub_area_arquivamento_coerente CHECK (
        (arquivada_em IS NULL AND arquivada_por_id IS NULL AND arquivamento IS NULL)
        OR (arquivada_em IS NOT NULL AND arquivada_por_id IS NOT NULL AND arquivamento IS NOT NULL));

-- `cargo.base` já existe desde 0002 (NOT NULL, default 'usuario'); não duplicado aqui.
ALTER TABLE app.cargo
    ADD COLUMN versao integer NOT NULL DEFAULT 1 CHECK (versao >= 1),
    ADD COLUMN de_base boolean NOT NULL DEFAULT false;

-- Nível e caminho da sub-área do Django (`sub_area.nivel` 1..3 medido; `caminho` é o texto do ramo).
ALTER TABLE app.sub_area
    ADD COLUMN nivel integer NOT NULL DEFAULT 1 CHECK (nivel >= 1),
    ADD COLUMN caminho text NOT NULL DEFAULT '';

-- Alvo do evento de auditoria do Django (`alvo_tipo`, `alvo_id`, empresa, fazenda, sub-área). Sem FK: registro
-- de auditoria não se apaga em cascata e o alvo pode já estar arquivado (o Django também não tem FK aqui).
ALTER TABLE app.evento_auditoria
    ADD COLUMN alvo_tipo text NOT NULL DEFAULT '',
    ADD COLUMN alvo_id bigint,
    ADD COLUMN empresa_id bigint,
    ADD COLUMN fazenda_id bigint,
    ADD COLUMN sub_area_id bigint;

ALTER TABLE app.permissao
    ADD COLUMN descricao text NOT NULL DEFAULT '',
    ADD COLUMN delegavel boolean NOT NULL DEFAULT false;

-- Concessão de empresa inteira (Django `concessao.fazenda` nulo; 14 de 19 medidas em 2026-12-20): fazenda nula
-- cobre todas as fazendas da empresa. Sub-área exige fazenda. A FK composta com fazenda não é checada quando a
-- coluna é nula (MATCH SIMPLE), então a empresa ganha FK própria.
ALTER TABLE app.concessao
    ALTER COLUMN fazenda_id DROP NOT NULL,
    ADD CONSTRAINT concessao_sub_area_exige_fazenda CHECK (sub_area_id IS NULL OR fazenda_id IS NOT NULL),
    ADD CONSTRAINT concessao_empresa_fk FOREIGN KEY (empresa_id) REFERENCES app.empresa(id),
    ADD COLUMN concedida_por_id bigint REFERENCES app.pessoa(id),
    ADD COLUMN revogada_por_id bigint REFERENCES app.pessoa(id);

-- Categoria de dado: a chave de fábrica e o arquivamento. `arquivada_por_id` não tem FK, como no Django.
ALTER TABLE app.categoria_dado
    ADD COLUMN chave text,
    ADD COLUMN arquivada_em timestamptz,
    ADD COLUMN arquivada_por_id bigint,
    ADD COLUMN arquivamento uuid,
    ADD CONSTRAINT categoria_dado_arquivamento_coerente CHECK (
        (arquivada_em IS NULL AND arquivada_por_id IS NULL AND arquivamento IS NULL)
        OR (arquivada_em IS NOT NULL AND arquivada_por_id IS NOT NULL AND arquivamento IS NOT NULL));
CREATE UNIQUE INDEX categoria_dado_chave_unica_por_empresa ON app.categoria_dado (empresa_id, chave)
    WHERE chave IS NOT NULL;

-- Convite de CPF que já existe (Django `convite`). Escopo de empresa.
CREATE TABLE app.convite (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    pessoa_id bigint NOT NULL REFERENCES app.pessoa(id),
    convidado_por_id bigint NOT NULL REFERENCES app.pessoa(id),
    cargo_id bigint NOT NULL,
    empresa_id bigint NOT NULL REFERENCES app.empresa(id),
    fazenda_id bigint,
    sub_area_id bigint,
    inicio timestamptz,
    fim timestamptz,
    empresa_nome text NOT NULL,
    cargo_nome text NOT NULL,
    criado_em timestamptz NOT NULL DEFAULT now(),
    expira_em timestamptz NOT NULL,
    aceito_em timestamptz,
    recusado_em timestamptz,
    cancelado_em timestamptz,
    enviado_em timestamptz NOT NULL DEFAULT now(),
    envios smallint NOT NULL DEFAULT 1 CHECK (envios >= 1),
    FOREIGN KEY (empresa_id, cargo_id) REFERENCES app.cargo(empresa_id, id),
    FOREIGN KEY (empresa_id, fazenda_id) REFERENCES app.fazenda(empresa_id, id),
    FOREIGN KEY (empresa_id, fazenda_id, sub_area_id) REFERENCES app.sub_area(empresa_id, fazenda_id, id),
    CHECK (aceito_em IS NULL OR recusado_em IS NULL),
    CHECK (sub_area_id IS NULL OR fazenda_id IS NOT NULL)
);

-- Pedido de redefinição de senha (Django `pedido_redefinicao`). Guarda só o hash do segredo.
CREATE TABLE app.pedido_redefinicao (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    pessoa_id bigint NOT NULL REFERENCES app.pessoa(id) ON DELETE CASCADE,
    hash_segredo text NOT NULL UNIQUE CHECK (length(hash_segredo) = 64),
    solicitado_por_id bigint REFERENCES app.pessoa(id) ON DELETE SET NULL,
    expira_em timestamptz NOT NULL,
    usado_em timestamptz,
    tentativas smallint NOT NULL DEFAULT 0 CHECK (tentativas >= 0)
);

-- Contador de uso de atalho por pessoa (Django `uso_acao`).
CREATE TABLE app.uso_acao (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    pessoa_id bigint NOT NULL REFERENCES app.pessoa(id) ON DELETE CASCADE,
    acao text NOT NULL,
    contagem integer NOT NULL DEFAULT 0 CHECK (contagem >= 0),
    ultimo_uso timestamptz,
    fixado boolean NOT NULL DEFAULT false,
    oculto boolean NOT NULL DEFAULT false,
    UNIQUE (pessoa_id, acao),
    CHECK (contagem = 0 OR ultimo_uso IS NOT NULL)
);

-- Tipo de estudo (Django `catalogo_tema`).
CREATE TABLE app.tema (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    empresa_id bigint NOT NULL REFERENCES app.empresa(id),
    nome text NOT NULL CHECK (length(trim(nome)) > 0),
    descricao text NOT NULL DEFAULT '',
    arquivada_em timestamptz,
    arquivada_por_id bigint REFERENCES app.pessoa(id),
    arquivamento uuid,
    CONSTRAINT tema_arquivamento_coerente CHECK (
        (arquivada_em IS NULL AND arquivada_por_id IS NULL AND arquivamento IS NULL)
        OR (arquivada_em IS NOT NULL AND arquivada_por_id IS NOT NULL AND arquivamento IS NOT NULL)),
    UNIQUE (empresa_id, id)
);
CREATE UNIQUE INDEX tema_nome_ativo_unico ON app.tema (empresa_id, lower(nome)) WHERE arquivada_em IS NULL;

-- Estudo de uma fazenda (Django `catalogo_estudo`).
CREATE TABLE app.estudo (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    publico_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    empresa_id bigint NOT NULL REFERENCES app.empresa(id),
    fazenda_id bigint NOT NULL,
    tema_id bigint NOT NULL,
    nome text NOT NULL CHECK (length(trim(nome)) > 0),
    arquivada_em timestamptz,
    arquivada_por_id bigint REFERENCES app.pessoa(id),
    arquivamento uuid,
    CONSTRAINT estudo_arquivamento_coerente CHECK (
        (arquivada_em IS NULL AND arquivada_por_id IS NULL AND arquivamento IS NULL)
        OR (arquivada_em IS NOT NULL AND arquivada_por_id IS NOT NULL AND arquivamento IS NOT NULL)),
    FOREIGN KEY (empresa_id, fazenda_id) REFERENCES app.fazenda(empresa_id, id),
    FOREIGN KEY (empresa_id, tema_id) REFERENCES app.tema(empresa_id, id),
    UNIQUE (id, empresa_id, fazenda_id)
);

-- Camada que um tipo de estudo prevê (Django `catalogo_camada_esperada`).
CREATE TABLE app.camada_esperada (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    empresa_id bigint NOT NULL REFERENCES app.empresa(id),
    tema_id bigint NOT NULL,
    sigla text NOT NULL,
    nome text NOT NULL,
    descricao text NOT NULL DEFAULT '',
    geometrias text[] NOT NULL CHECK (cardinality(geometrias) >= 1),
    obrigatoriedade text NOT NULL,
    ordem_cadastro integer NOT NULL CHECK (ordem_cadastro >= 1),
    ordem_desenho integer NOT NULL CHECK (ordem_desenho >= 1),
    arquivada_em timestamptz,
    arquivada_por_id bigint REFERENCES app.pessoa(id),
    arquivamento uuid,
    CONSTRAINT camada_esperada_arquivamento_coerente CHECK (
        (arquivada_em IS NULL AND arquivada_por_id IS NULL AND arquivamento IS NULL)
        OR (arquivada_em IS NOT NULL AND arquivada_por_id IS NOT NULL AND arquivamento IS NOT NULL)),
    FOREIGN KEY (empresa_id, tema_id) REFERENCES app.tema(empresa_id, id),
    UNIQUE (id, empresa_id)
);
CREATE UNIQUE INDEX camada_esperada_sigla_ativa_unica ON app.camada_esperada (tema_id, lower(sigla))
    WHERE arquivada_em IS NULL;

-- Regra do catálogo (Django `catalogo_regra`). Sem FK para pessoa: a carga de fábrica não tem pessoa.
CREATE TABLE app.regra (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    empresa_id bigint NOT NULL REFERENCES app.empresa(id),
    codigo text NOT NULL,
    versao integer NOT NULL DEFAULT 1 CHECK (versao >= 1),
    tipo text NOT NULL,
    parametros jsonb NOT NULL DEFAULT '{}',
    severidade text,
    mensagem text NOT NULL DEFAULT '',
    criado_por_id bigint,
    criado_em timestamptz NOT NULL DEFAULT now(),
    arquivada_em timestamptz,
    UNIQUE (empresa_id, codigo, versao),
    UNIQUE (id, empresa_id)
);

-- Restrição e rótulo do mapa de um atributo (Django `catalogo_marca_atributo`).
CREATE TABLE app.marca_atributo (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    empresa_id bigint NOT NULL REFERENCES app.empresa(id),
    camada_esperada_id bigint NOT NULL,
    nome text NOT NULL,
    categoria_dado_id bigint REFERENCES app.categoria_dado(id),
    rotulo_do_mapa boolean NOT NULL DEFAULT false,
    definida_por_id bigint,
    definida_em timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (camada_esperada_id, empresa_id) REFERENCES app.camada_esperada(id, empresa_id),
    UNIQUE (camada_esperada_id, nome)
);
CREATE UNIQUE INDEX marca_rotulo_unico_por_camada ON app.marca_atributo (camada_esperada_id)
    WHERE rotulo_do_mapa;

-- Versão do esquema de uma camada esperada (Django `catalogo_esquema_camada`).
CREATE TABLE app.esquema_camada (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    empresa_id bigint NOT NULL REFERENCES app.empresa(id),
    camada_esperada_id bigint NOT NULL,
    versao integer NOT NULL CHECK (versao >= 1),
    criado_por_id bigint,
    criado_em timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (camada_esperada_id, empresa_id) REFERENCES app.camada_esperada(id, empresa_id),
    UNIQUE (camada_esperada_id, versao),
    UNIQUE (id, empresa_id)
);

-- Atributo de uma versão do esquema (Django `catalogo_atributo_esperado`).
CREATE TABLE app.atributo_esperado (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    esquema_id bigint NOT NULL,
    empresa_id bigint NOT NULL REFERENCES app.empresa(id),
    nome text NOT NULL,
    rotulo text NOT NULL,
    tipo text NOT NULL CHECK (tipo IN ('texto', 'numero', 'data', 'booleano', 'escolha')),
    unidade text NOT NULL DEFAULT '',
    obrigatoriedade text NOT NULL DEFAULT 'opcional',
    dominio jsonb,
    faixa_minima numeric(20, 6),
    faixa_maxima numeric(20, 6),
    formato text NOT NULL DEFAULT '',
    dependencias jsonb NOT NULL DEFAULT '[]',
    valor_padrao jsonb,
    somente_leitura boolean NOT NULL DEFAULT false,
    mensagem_erro text NOT NULL DEFAULT '',
    fonte text NOT NULL DEFAULT '',
    metodo text NOT NULL DEFAULT '',
    derivado boolean NOT NULL DEFAULT false,
    ordem integer NOT NULL DEFAULT 1 CHECK (ordem >= 1),
    arquivado_em timestamptz,
    FOREIGN KEY (esquema_id, empresa_id) REFERENCES app.esquema_camada(id, empresa_id),
    UNIQUE (esquema_id, nome),
    CHECK (faixa_minima IS NULL OR faixa_maxima IS NULL OR faixa_minima <= faixa_maxima),
    CHECK (faixa_minima IS NULL OR tipo = 'numero')
);

-- Categoria de documento da empresa (Django `catalogo_categoria_documento`).
CREATE TABLE app.categoria_documento (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    empresa_id bigint NOT NULL REFERENCES app.empresa(id),
    nome text NOT NULL CHECK (length(trim(nome)) > 0),
    validade_usual_dias integer CHECK (validade_usual_dias IS NULL OR validade_usual_dias >= 1),
    criada_em timestamptz NOT NULL DEFAULT now(),
    arquivada_em timestamptz,
    arquivada_por_id bigint REFERENCES app.pessoa(id),
    arquivamento uuid,
    CONSTRAINT categoria_documento_arquivamento_coerente CHECK (
        (arquivada_em IS NULL AND arquivada_por_id IS NULL AND arquivamento IS NULL)
        OR (arquivada_em IS NOT NULL AND arquivada_por_id IS NOT NULL AND arquivamento IS NOT NULL)),
    UNIQUE (id, empresa_id)
);

-- Anexo de fazenda, estudo ou revisão (Django `catalogo_documento`): só metadados e referências de
-- armazenamento (`cloud_public_id`, `link_url`). O download fica para a spec 026 (R33 i).
CREATE TABLE app.documento (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    publico_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    empresa_id bigint NOT NULL REFERENCES app.empresa(id),
    fazenda_id bigint NOT NULL,
    estudo_id bigint,
    categoria_documento_id bigint NOT NULL,
    categoria_dado_id bigint NOT NULL REFERENCES app.categoria_dado(id),
    origem text NOT NULL DEFAULT 'arquivo' CHECK (origem IN ('arquivo', 'link_drive')),
    link_url text NOT NULL DEFAULT '',
    nome_exibicao text NOT NULL DEFAULT '',
    extensao text NOT NULL DEFAULT '',
    mime text NOT NULL DEFAULT '',
    tamanho_bytes bigint,
    sha256 text NOT NULL DEFAULT '',
    cloud_public_id text UNIQUE,
    cloud_resource_type text NOT NULL DEFAULT '',
    cloud_type text NOT NULL DEFAULT '',
    cloud_format text NOT NULL DEFAULT '',
    cloud_tag text NOT NULL DEFAULT 'phati-anexo',
    validade_em date,
    estado text NOT NULL DEFAULT 'pendente' CHECK (estado IN ('pendente', 'ativo', 'arquivado', 'falhou', 'eliminado')),
    criado_por_id bigint NOT NULL REFERENCES app.pessoa(id),
    criado_em timestamptz NOT NULL DEFAULT now(),
    arquivado_por_id bigint REFERENCES app.pessoa(id),
    arquivado_em timestamptz,
    eliminado_por_id bigint REFERENCES app.pessoa(id),
    eliminado_em timestamptz,
    justificativa_eliminacao text NOT NULL DEFAULT '',
    chave_envio uuid,
    FOREIGN KEY (empresa_id, fazenda_id) REFERENCES app.fazenda(empresa_id, id),
    FOREIGN KEY (estudo_id, empresa_id, fazenda_id) REFERENCES app.estudo(id, empresa_id, fazenda_id),
    FOREIGN KEY (categoria_documento_id, empresa_id) REFERENCES app.categoria_documento(id, empresa_id),
    UNIQUE (empresa_id, id),
    -- Espelho dos CHECKs do Django (servidor/catalogo/migrations/0007): documento_link_coerente e documento_link_host.
    CONSTRAINT documento_link_coerente CHECK (
        (origem = 'link_drive' AND tamanho_bytes IS NULL
            AND (left(link_url, 8) = 'https://' OR (estado = 'eliminado' AND link_url = '')))
        OR (link_url = '' AND origem = 'arquivo')),
    CONSTRAINT documento_link_host CHECK (
        link_url = '' OR link_url ~ '^https://(docs\.google\.com|drive\.google\.com|forms\.gle)([/?#]|$)')
);

-- Envio em prévia (Django `catalogo_envio_camada`): metadado e caminho de referência do arquivo temporário.
CREATE TABLE app.envio_camada (
    id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    publico_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
    criado_por_id bigint NOT NULL REFERENCES app.pessoa(id),
    empresa_id bigint NOT NULL REFERENCES app.empresa(id),
    fazenda_id bigint NOT NULL,
    estudo_id bigint,
    camada_esperada_id bigint,
    camada_id bigint,
    arquivo_temporario text NOT NULL,
    hash_original text NOT NULL CHECK (hash_original ~ '^[0-9a-f]{64}$'),
    expira_em timestamptz NOT NULL,
    criado_em timestamptz NOT NULL DEFAULT now(),
    nome_original text CHECK (nome_original IS NULL OR length(trim(nome_original)) > 0),
    nome_camada text CHECK (nome_camada IS NULL OR length(trim(nome_camada)) > 0),
    tipo text,
    FOREIGN KEY (empresa_id, fazenda_id) REFERENCES app.fazenda(empresa_id, id),
    FOREIGN KEY (estudo_id, empresa_id, fazenda_id) REFERENCES app.estudo(id, empresa_id, fazenda_id),
    FOREIGN KEY (camada_esperada_id, empresa_id) REFERENCES app.camada_esperada(id, empresa_id),
    FOREIGN KEY (empresa_id, fazenda_id, camada_id) REFERENCES app.camada(empresa_id, fazenda_id, id)
);

-- Idempotência e remapa de chaves do importador (T5.13): uma linha por registro de origem Django.
CREATE TABLE app.importacao_origem (
    fonte_tabela text NOT NULL,
    fonte_id text NOT NULL,
    destino_tabela text NOT NULL,
    destino_id bigint NOT NULL,
    importado_em timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (fonte_tabela, fonte_id),
    UNIQUE (destino_tabela, destino_id)
);

CREATE INDEX convite_empresa_idx ON app.convite (empresa_id, pessoa_id);
CREATE INDEX estudo_escopo_idx ON app.estudo (empresa_id, fazenda_id);
CREATE INDEX documento_escopo_idx ON app.documento (empresa_id, fazenda_id);
CREATE INDEX envio_camada_escopo_idx ON app.envio_camada (empresa_id, fazenda_id);
CREATE INDEX pedido_redefinicao_pessoa_idx ON app.pedido_redefinicao (pessoa_id);
CREATE INDEX esquema_camada_escopo_idx ON app.esquema_camada (empresa_id, camada_esperada_id);
CREATE INDEX atributo_esperado_escopo_idx ON app.atributo_esperado (empresa_id, esquema_id);

-- Dono e RLS: toda tabela de escopo nova tem FORCE ROW LEVEL SECURITY e política; o papel app não tem BYPASSRLS.
ALTER TABLE app.convite OWNER TO phati_migracao;
ALTER TABLE app.pedido_redefinicao OWNER TO phati_migracao;
ALTER TABLE app.uso_acao OWNER TO phati_migracao;
ALTER TABLE app.tema OWNER TO phati_migracao;
ALTER TABLE app.estudo OWNER TO phati_migracao;
ALTER TABLE app.camada_esperada OWNER TO phati_migracao;
ALTER TABLE app.regra OWNER TO phati_migracao;
ALTER TABLE app.marca_atributo OWNER TO phati_migracao;
ALTER TABLE app.esquema_camada OWNER TO phati_migracao;
ALTER TABLE app.atributo_esperado OWNER TO phati_migracao;
ALTER TABLE app.categoria_documento OWNER TO phati_migracao;
ALTER TABLE app.documento OWNER TO phati_migracao;
ALTER TABLE app.envio_camada OWNER TO phati_migracao;
ALTER TABLE app.importacao_origem OWNER TO phati_migracao;

ALTER TABLE app.convite ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.tema ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.estudo ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.camada_esperada ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.regra ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.marca_atributo ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.esquema_camada ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.atributo_esperado ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.categoria_documento ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.documento ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.envio_camada ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.pedido_redefinicao ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.uso_acao ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.importacao_origem ENABLE ROW LEVEL SECURITY;

ALTER TABLE app.convite FORCE ROW LEVEL SECURITY;
ALTER TABLE app.tema FORCE ROW LEVEL SECURITY;
ALTER TABLE app.estudo FORCE ROW LEVEL SECURITY;
ALTER TABLE app.camada_esperada FORCE ROW LEVEL SECURITY;
ALTER TABLE app.regra FORCE ROW LEVEL SECURITY;
ALTER TABLE app.marca_atributo FORCE ROW LEVEL SECURITY;
ALTER TABLE app.esquema_camada FORCE ROW LEVEL SECURITY;
ALTER TABLE app.atributo_esperado FORCE ROW LEVEL SECURITY;
ALTER TABLE app.categoria_documento FORCE ROW LEVEL SECURITY;
ALTER TABLE app.documento FORCE ROW LEVEL SECURITY;
ALTER TABLE app.envio_camada FORCE ROW LEVEL SECURITY;
ALTER TABLE app.pedido_redefinicao FORCE ROW LEVEL SECURITY;
ALTER TABLE app.uso_acao FORCE ROW LEVEL SECURITY;
ALTER TABLE app.importacao_origem FORCE ROW LEVEL SECURITY;

CREATE POLICY convite_escopo ON app.convite USING (app.autorizado(empresa_id, NULL, NULL, 'ver'));
CREATE POLICY tema_escopo ON app.tema USING (app.autorizado(empresa_id, NULL, NULL, 'ver'));
CREATE POLICY estudo_escopo ON app.estudo USING (app.autorizado(empresa_id, fazenda_id, NULL, 'ver'));
CREATE POLICY camada_esperada_escopo ON app.camada_esperada USING (app.autorizado(empresa_id, NULL, NULL, 'ver'));
CREATE POLICY regra_escopo ON app.regra USING (app.autorizado(empresa_id, NULL, NULL, 'ver'));
CREATE POLICY marca_atributo_escopo ON app.marca_atributo USING (app.autorizado(empresa_id, NULL, NULL, 'ver'));
CREATE POLICY esquema_camada_escopo ON app.esquema_camada USING (app.autorizado(empresa_id, NULL, NULL, 'ver'));
CREATE POLICY atributo_esperado_escopo ON app.atributo_esperado USING (app.autorizado(empresa_id, NULL, NULL, 'ver'));
CREATE POLICY categoria_documento_escopo ON app.categoria_documento USING (app.autorizado(empresa_id, NULL, NULL, 'ver'));
CREATE POLICY documento_escopo ON app.documento USING (app.autorizado(empresa_id, fazenda_id, NULL, 'ver'));
CREATE POLICY envio_camada_escopo ON app.envio_camada USING (app.autorizado(empresa_id, fazenda_id, NULL, 'ver'));
-- Pessoa: só a própria, ou a plataforma (contexto de plataforma assinado); sem contexto, zero linhas.
CREATE POLICY pedido_redefinicao_escopo ON app.pedido_redefinicao USING (
    (SELECT de_plataforma FROM app.contexto()) OR pessoa_id = (SELECT pessoa_id FROM app.contexto()));
CREATE POLICY uso_acao_escopo ON app.uso_acao USING (
    (SELECT de_plataforma FROM app.contexto()) OR pessoa_id = (SELECT pessoa_id FROM app.contexto()));
CREATE POLICY importacao_origem_plataforma ON app.importacao_origem USING ((SELECT de_plataforma FROM app.contexto()));

REVOKE ALL ON app.convite, app.pedido_redefinicao, app.uso_acao, app.tema, app.estudo, app.camada_esperada,
    app.regra, app.marca_atributo, app.esquema_camada, app.atributo_esperado, app.categoria_documento,
    app.documento, app.envio_camada, app.importacao_origem FROM PUBLIC, app;
-- Nenhuma rota lê estas tabelas ainda: o papel app não recebe SELECT nelas (convite, documento, envio_camada,
-- e as demais novas). A leitura por cada spec consumidora entra com a política dela, registrada no plan.md da 020.
-- Pessoa: o app só lê as colunas do login (falhas e bloqueio incluídos). Nome, e-mail, flag de plataforma e
-- CPF legado ficam sem GRANT; a flag de plataforma é lida por `app.administrador_de_plataforma`.
REVOKE SELECT ON app.pessoa FROM app;
-- `deve_trocar_senha`: o login Rust não tem tela de troca; quem deve trocar é recusado (falha fechada, login.rs).
GRANT SELECT (id, cpf_busca, senha_hash, ativo, falhas_login, bloqueado_ate, deve_trocar_senha) ON app.pessoa TO app;

-- Administrador de plataforma (Django `pode`: `pessoa.administrador_plataforma` passa todo catálogo, sem vínculo;
-- `servidor/permissao/pode.py:197`). Mesmo mecanismo de RLS: a cláusula entra em `app.autorizado` (única regra de
-- acesso do banco), e não em política paralela. Exige os dois: contexto de plataforma assinado E a flag da pessoa
-- ativa no banco. Sem contexto, a flag sozinha não dá acesso; com contexto, flag falsa ou pessoa inativa não ganham nada.
-- Ação fora do catálogo (`app.permissao`) continua negada, como no Django (`acao not in memoria.catalogo`).
-- Substitui a função da 0001 por CREATE OR REPLACE (a 0003 não está em nenhum SHA implantado; a assinatura não muda).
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
ALTER FUNCTION app.autorizado(bigint,bigint,bigint,text,text,integer) OWNER TO phati_migracao;

-- Administrador de plataforma da pessoa ativa, lido pela função (a coluna não tem GRANT para o papel app).
-- O contexto de escopo deriva `app.plataforma = '1'` daqui; flag falsa ou pessoa inativa devolve falso.
CREATE OR REPLACE FUNCTION app.administrador_de_plataforma(alvo_pessoa bigint)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    SELECT app.identidade_valida(alvo_pessoa) AND EXISTS (
        SELECT 1 FROM app.pessoa p
        WHERE p.id = alvo_pessoa AND p.administrador_plataforma AND p.ativo
    )
$$;
ALTER FUNCTION app.administrador_de_plataforma(bigint) OWNER TO phati_migracao;

-- Fazendas que a pessoa alcança por vínculo: a fazenda do vínculo, ou todas as fazendas da empresa quando
-- o vínculo é de empresa inteira (fazenda nula). O contexto assinado precisa da lista expandida.
CREATE OR REPLACE FUNCTION app.fazendas_vinculadas(pessoa bigint, agora timestamptz)
RETURNS TABLE (empresa_id bigint, fazenda_id bigint)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    SELECT v.empresa_id, v.fazenda_id
    FROM app.vinculos_com_base(pessoa, agora) v
    WHERE v.fazenda_id IS NOT NULL
    UNION
    SELECT v.empresa_id, f.id
    FROM app.vinculos_com_base(pessoa, agora) v
    JOIN app.fazenda f ON f.empresa_id = v.empresa_id
    WHERE v.fazenda_id IS NULL
$$;
ALTER FUNCTION app.fazendas_vinculadas(bigint, timestamptz) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.administrador_de_plataforma(bigint), app.fazendas_vinculadas(bigint, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.administrador_de_plataforma(bigint), app.fazendas_vinculadas(bigint, timestamptz) TO app;
