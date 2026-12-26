-- Spec 021 T1.2 (migração aditiva; AGENTS §Código, spec 009 R4 e R5). Nada é removido, renomeado ou estreitado.
-- Não edita as migrações 0001 a 0010, já aplicadas no deploy.

-- ===== Categorias do convite (Django `convite_categoria`, ConviteCategoria) =====
-- O convite leva as categorias de dado que a pessoa vai receber no aceite. Empresa na chave, para a FK composta
-- garantir que convite e categoria são da mesma empresa.
ALTER TABLE app.convite ADD CONSTRAINT convite_empresa_id_unico UNIQUE (empresa_id, id);
ALTER TABLE app.categoria_dado ADD CONSTRAINT categoria_dado_empresa_id_unico UNIQUE (empresa_id, id);

CREATE TABLE app.convite_categoria (
    empresa_id bigint NOT NULL,
    convite_id bigint NOT NULL,
    categoria_id bigint NOT NULL,
    PRIMARY KEY (convite_id, categoria_id),
    FOREIGN KEY (empresa_id, convite_id) REFERENCES app.convite(empresa_id, id) ON DELETE CASCADE,
    FOREIGN KEY (empresa_id, categoria_id) REFERENCES app.categoria_dado(empresa_id, id)
);
CREATE INDEX convite_categoria_categoria_idx ON app.convite_categoria (empresa_id, categoria_id);

-- Índices de chave estrangeira que o Django cria sozinho e a 0003 não criou (convite: pessoa, quem convidou, cargo e
-- fazenda; pedido de redefinição: quem pediu). Medido contra servidor/permissao/models.py e 0003_paridade_django.sql.
CREATE INDEX convite_pessoa_idx ON app.convite (pessoa_id);
CREATE INDEX convite_convidado_por_idx ON app.convite (convidado_por_id);
CREATE INDEX convite_cargo_idx ON app.convite (empresa_id, cargo_id);
CREATE INDEX convite_fazenda_idx ON app.convite (empresa_id, fazenda_id);
CREATE INDEX pedido_redefinicao_solicitado_por_idx ON app.pedido_redefinicao (solicitado_por_id);

-- Dono e RLS: a mesma regra das tabelas com escopo de empresa (0003). A categoria do convite segue a visão do convite:
-- a política usa app.autorizado sobre a empresa da própria linha, a mesma checagem de convite_escopo.
-- Sem GRANT ao papel app: como app.convite (0003:445-450), a leitura entra com a política da spec consumidora.
ALTER TABLE app.convite_categoria OWNER TO phati_migracao;
ALTER TABLE app.convite_categoria ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.convite_categoria FORCE ROW LEVEL SECURITY;
CREATE POLICY convite_categoria_escopo ON app.convite_categoria USING (app.autorizado(empresa_id, NULL, NULL, 'ver'));

-- ===== Catálogo: ação ver_tabela_atributos (spec 021 R5; decisão do mantenedor de 2026-12-17) =====
-- Ação nova só por migração (plan.md §Permissão/catálogo). Delegável: o Administrador a põe em cargo próprio.
-- O objeto `tabela_atributos` não tem coluna própria: a chave da permissão é o nome da ação sobre a tabela inteira.
-- Não existe no Django (a spec 021 marca "sem par Python"), então não há migração Django para copiar: o piso aqui é a
-- concessão dos cargos de base, como a 0014 e a 0017 fazem com as ações novas do Django.
-- Id fixo (900), não da sequência: a semente (seed/sintetico.sql) grava a mesma linha com o mesmo id, e a conferência
-- da semente de homologação compara o texto da linha inteira (lib.rs, semear). Com id da sequência, a linha ganharia o
-- id 1 num banco novo e colidiria com o 'ver' da semente (ON CONFLICT DO NOTHING pela chave primária, sem erro).
INSERT INTO app.permissao (id, chave, descricao, delegavel)
VALUES (900, 'ver_tabela_atributos', 'Ver a tabela de atributos da fazenda, como dado estratégico', true)
ON CONFLICT (chave) DO NOTHING;
-- A sequência não sabe do 900 gravado acima: avança para ele (nunca recua), para a próxima inserção sem id não colidir.
SELECT setval(pg_get_serial_sequence('app.permissao', 'id'),
              GREATEST(900, COALESCE(pg_sequence_last_value(pg_get_serial_sequence('app.permissao', 'id')), 0)));

-- Concessão aos cargos de base que a spec 021 R5 manda ler a tabela sempre: Administrador (todo cargo de base
-- administrador, como a 0014) e Curador de fábrica (de_base, como a 0017 faz com ver_resultado_conferencia). Técnico e
-- Usuário só recebem por concessão, com categoria. Cargo personalizado de base curador não herda por base.
-- app.cargo tem FORCE RLS: o dono sem contexto lê zero cargos e a concessão some em silêncio (medido em
-- migracao_0011_dono). Mesmo recurso da 0009: phati_migracao (BYPASSRLS) só nesta instrução.
-- Função da concessão: a importação (`banco importar`, instalação nova) a chama de novo depois de gravar os cargos do
-- Django, que não trazem a ação. Sem isso o cargo importado de Administrador ou Curador de fábrica ficaria sem a ação.
SET LOCAL ROLE phati_migracao;
CREATE OR REPLACE FUNCTION app.conceder_ver_tabela_atributos() RETURNS void LANGUAGE sql AS $$
    INSERT INTO app.cargo_permissao (cargo_id, permissao_id)
    SELECT c.id, 900
      FROM app.cargo c
     WHERE c.base = 'administrador' OR (c.base = 'curador' AND c.de_base)
    ON CONFLICT (cargo_id, permissao_id) DO NOTHING;
$$;
REVOKE EXECUTE ON FUNCTION app.conceder_ver_tabela_atributos() FROM PUBLIC;
SELECT app.conceder_ver_tabela_atributos();
RESET ROLE;

-- ===== Categoria de fábrica "Dado pessoal" (Django `CATEGORIAS_DE_FABRICA`, chave 'pessoal') =====
-- Por empresa. Primeiro dá a chave à categoria que já tem o nome (sem chave), como o Django; depois cria nas empresas
-- que não têm nem a chave nem o nome. Nome e chave não são estreitados: só ganha chave onde estava nula.
-- app.categoria_dado tem FORCE RLS e o dono não tem BYPASSRLS: sem o papel phati_migracao (BYPASSRLS, como em
-- `servidor/banco/papeis.sql`) o UPDATE e o INSERT alcançam 0 linhas e a categoria não nasce (medido em
-- migracao_0011_dono). Mesmo recurso da 0009: SET LOCAL ROLE e RESET ROLE logo depois.
GRANT SELECT, INSERT, UPDATE ON app.categoria_dado TO phati_migracao;
GRANT SELECT ON app.empresa TO phati_migracao;
-- Nome e chave aparecem uma vez (DECLARE), o que o Sonar cobra como literal repetido. Empresa com mais de uma
-- "Dado pessoal" sem chave: só a de menor id ganha a chave, porque (empresa_id, chave) é único (0003) e a segunda
-- faria a migração falhar (medido em migracao_0011_dono).
SET LOCAL ROLE phati_migracao;
DO $$
DECLARE
    nome_pessoal CONSTANT text := 'Dado pessoal';
    chave_pessoal CONSTANT text := 'pessoal';
BEGIN
    UPDATE app.categoria_dado c
       SET chave = chave_pessoal
     WHERE c.id IN (
               SELECT min(o.id)
                 FROM app.categoria_dado o
                WHERE o.nome = nome_pessoal AND o.chave IS NULL
                GROUP BY o.empresa_id)
       AND c.empresa_id NOT IN (
               SELECT p.empresa_id FROM app.categoria_dado p WHERE p.chave = chave_pessoal);

    INSERT INTO app.categoria_dado (empresa_id, nome, chave)
    SELECT e.id, nome_pessoal, chave_pessoal
      FROM app.empresa e
      LEFT JOIN app.categoria_dado c
        ON c.empresa_id = e.id AND (c.chave = chave_pessoal OR c.nome = nome_pessoal)
     WHERE c.id IS NULL;
END
$$;
RESET ROLE;
