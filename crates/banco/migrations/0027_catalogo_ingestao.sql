-- Spec 023 T1.5: catálogo mínimo da ingestão, estendendo a 020 por migração aditiva (AGENTS §Código, spec 009 R4 e R5).
-- Nada é removido, renomeado ou estreitado; nenhuma tabela nova; nenhum GRANT novo (as colunas herdam o GRANT de tabela existente).
-- Medido antes (T1.5, 2026-12-27): tema, camada, versao_camada e feicao não têm publico_id; estudo e envio_camada já têm
-- publico_id (estudo) ou não têm tema_id; versao_camada não tinha restrição única em numero (0009 criou a coluna sem UNIQUE).

-- ===== Identificador público (R1): UUID aleatório, único, para as tabelas que a URL e a API expõem =====
-- Em tabela existente, ADD COLUMN com DEFAULT gen_random_uuid() reescreve a tabela inteira sob bloqueio (app.feicao sob
-- lock). Por isso: coluna nula, preenche as linhas antigas, define o default para linhas novas e garante NOT NULL com
-- constraint nomeada NOT VALID + VALIDATE (PostgreSQL 18), sem reescrita da tabela.
-- As tabelas têm FORCE RLS: o UPDATE como dono (NOBYPASSRLS) alcança 0 linhas e o VALIDATE seguinte falha em banco com
-- dados. Mesmo recurso da 0011 e da 0029: phati_migracao (BYPASSRLS) só no preenchimento (medido em
-- migracao_0027_publico_id).
ALTER TABLE app.tema ADD COLUMN publico_id uuid;
SET LOCAL ROLE phati_migracao;
UPDATE app.tema SET publico_id = gen_random_uuid() WHERE publico_id IS NULL;
RESET ROLE;
ALTER TABLE app.tema ALTER COLUMN publico_id SET DEFAULT gen_random_uuid();
ALTER TABLE app.tema ADD CONSTRAINT tema_publico_id_not_null NOT NULL publico_id NOT VALID;
ALTER TABLE app.tema VALIDATE CONSTRAINT tema_publico_id_not_null;
CREATE UNIQUE INDEX tema_publico_id_idx ON app.tema (publico_id);

ALTER TABLE app.camada ADD COLUMN publico_id uuid;
SET LOCAL ROLE phati_migracao;
UPDATE app.camada SET publico_id = gen_random_uuid() WHERE publico_id IS NULL;
RESET ROLE;
ALTER TABLE app.camada ALTER COLUMN publico_id SET DEFAULT gen_random_uuid();
ALTER TABLE app.camada ADD CONSTRAINT camada_publico_id_not_null NOT NULL publico_id NOT VALID;
ALTER TABLE app.camada VALIDATE CONSTRAINT camada_publico_id_not_null;
CREATE UNIQUE INDEX camada_publico_id_idx ON app.camada (publico_id);

ALTER TABLE app.versao_camada ADD COLUMN publico_id uuid;
SET LOCAL ROLE phati_migracao;
UPDATE app.versao_camada SET publico_id = gen_random_uuid() WHERE publico_id IS NULL;
RESET ROLE;
ALTER TABLE app.versao_camada ALTER COLUMN publico_id SET DEFAULT gen_random_uuid();
ALTER TABLE app.versao_camada ADD CONSTRAINT versao_camada_publico_id_not_null NOT NULL publico_id NOT VALID;
ALTER TABLE app.versao_camada VALIDATE CONSTRAINT versao_camada_publico_id_not_null;
CREATE UNIQUE INDEX versao_camada_publico_id_idx ON app.versao_camada (publico_id);

ALTER TABLE app.feicao ADD COLUMN publico_id uuid;
SET LOCAL ROLE phati_migracao;
UPDATE app.feicao SET publico_id = gen_random_uuid() WHERE publico_id IS NULL;
RESET ROLE;
ALTER TABLE app.feicao ALTER COLUMN publico_id SET DEFAULT gen_random_uuid();
ALTER TABLE app.feicao ADD CONSTRAINT feicao_publico_id_not_null NOT NULL publico_id NOT VALID;
ALTER TABLE app.feicao VALIDATE CONSTRAINT feicao_publico_id_not_null;
CREATE UNIQUE INDEX feicao_publico_id_idx ON app.feicao (publico_id);

-- ===== Sistema de referência exigido pelo estudo (R2, D202): padrão SIRGAS 2000 (EPSG 4674) =====
ALTER TABLE app.estudo
    ADD COLUMN src_exigido integer NOT NULL DEFAULT 4674,
    ADD CONSTRAINT estudo_src_exigido_positivo CHECK (src_exigido > 0);

-- ===== Origem da camada (R1, R5): texto nulo quando não informado; vazio não é origem =====
-- `trim()` do PostgreSQL só tira espaço: tabulação e quebra de linha passariam. Por isso a regra é "tem algum caractere que não é espaço em branco".
ALTER TABLE app.camada
    ADD COLUMN origem text,
    ADD CONSTRAINT camada_origem_nao_vazia CHECK (origem IS NULL OR origem ~ '[^[:space:]]');

-- ===== Composição de área da versão (R5): nulo = não informado, diferente de false (não compõe) =====
ALTER TABLE app.versao_camada
    ADD COLUMN compoe_area boolean;

-- ===== Número de versão único por camada (R6): regra do servidor/domínio, sem índice único novo em tabela existente =====
-- Migração aditiva não estreita esquema existente (spec 009 R4 e R5): a unicidade fica em
-- dominio::catalogo::numero_de_versao_disponivel (None nunca conflita; dois Some iguais na mesma camada são recusados).

-- ===== Envio de camada: tema, sistema original, SRID detectado e publicação (R2, R5, R9) =====
-- Tema corrigível na publicação: FK composta com a empresa, então tema de outra empresa é recusado pelo banco.
-- MATCH SIMPLE (padrão): tema_id nulo não é checado contra tema nenhum.
ALTER TABLE app.envio_camada
    ADD COLUMN tema_id bigint,
    ADD COLUMN sistema_original text,
    ADD COLUMN srid_detectado integer,
    ADD COLUMN publicado_em timestamptz,
    ADD CONSTRAINT envio_camada_srid_detectado_positivo CHECK (srid_detectado IS NULL OR srid_detectado > 0),
    ADD CONSTRAINT envio_camada_tema_empresa_fk FOREIGN KEY (empresa_id, tema_id) REFERENCES app.tema (empresa_id, id);

-- Pendente = não publicado (R9: a lista e o contador usam esta condição; vencido é filtrado pela expira_em).
CREATE INDEX envio_camada_pendente_idx ON app.envio_camada (empresa_id, fazenda_id, expira_em) WHERE publicado_em IS NULL;
