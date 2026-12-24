-- Spec 020 Fase 6 em uma migração só (ordem do mantenedor, 2026-12-24: sem deploy, as antigas 0009 a 0013 foram unificadas).
-- Ordem e efeito iguais aos das cinco antigas, nesta sequência: redefinição e envio (T6.1), duas colunas de área da fazenda
-- (T6.1 fatia C), acesso só por sub-área (Django, regra de paridade), empresa visível por sub-área e coerência nível×pai.
-- Migração aditiva (spec 009 R4 e R5; AGENTS §Código): nada é removido, renomeado ou estreitado.

-- ===== Redefinição de senha e envio do link (spec 020 T6.1) =====
-- Paridade com o Django: `identidade/redefinicao.py` (pedido com teto e intervalo, confirmação com 5 tentativas) e
-- `identidade/email.py` (nome e e-mail da pessoa para a mensagem; senha nova gravada e flags zeradas na confirmação).

-- Mensagem: nome e e-mail da pessoa. CPF cifrado e flag de plataforma continuam sem GRANT.
GRANT SELECT (nome, email) ON app.pessoa TO app;
-- Confirmação: senha nova, troca de flags de temporária e a limpeza do bloqueio (falhas_login e bloqueado_ate já têm GRANT).
GRANT UPDATE (senha_hash, deve_trocar_senha, senha_temporaria_ate) ON app.pessoa TO app;

-- Pedido: o app cria, conta tentativas, marca uso e limpa pedido vencido da própria pessoa. O RLS de pedido_redefinicao
-- (pessoa do contexto assinado) continua valendo em toda consulta; sem contexto, zero linhas.
GRANT SELECT, INSERT, DELETE ON app.pedido_redefinicao TO app;
GRANT UPDATE (tentativas, usado_em) ON app.pedido_redefinicao TO app;
GRANT USAGE ON SEQUENCE app.pedido_redefinicao_id_seq TO app;

-- Confirmação anônima: o link leva só o segredo, então a pessoa dona do pedido é descoberta por hash (sem contexto).
-- Dono phati_migracao (BYPASSRLS) lê a coluna do hash; devolve só o id da pessoa, nunca a linha.
CREATE OR REPLACE FUNCTION app.pessoa_do_pedido_redefinicao(hash text)
RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    SELECT pessoa_id FROM app.pedido_redefinicao WHERE hash_segredo = hash
$$;
ALTER FUNCTION app.pessoa_do_pedido_redefinicao(text) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.pessoa_do_pedido_redefinicao(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.pessoa_do_pedido_redefinicao(text) TO app;

-- ===== Fonte e data da área da fazenda (spec 020 T6.1 fatia C, decisão do mantenedor, 2026-12-23) =====
-- Duas colunas nulas em app.fazenda; sem valor fica NULL, e a tela mostra "Sem informação": a fonte e a data nunca são inventadas.
-- O GRANT SELECT de app.fazenda (0001) já cobre as colunas novas; a leitura continua sob a RLS fazenda_escopo.

ALTER TABLE app.fazenda
    ADD COLUMN area_fonte text,
    ADD COLUMN area_data date;

-- Fonte preenchida não pode ser só espaço (texto vazio não é fonte).
ALTER TABLE app.fazenda
    ADD CONSTRAINT fazenda_area_fonte_nao_vazia CHECK (area_fonte IS NULL OR btrim(area_fonte) <> '');

-- ===== Acesso para quem tem concessão só de sub-área (spec 020 Fase 6; AGENTS.md, regra de paridade) =====
-- Só CREATE POLICY ... FOR SELECT, somadas por OR às políticas de escopo já existentes.
-- As políticas de escrita (ALL) seguem na fazenda inteira.
--
-- Django (medido por leitura de código e teste, 2026-12-24):
-- - a fazenda abre para quem tem concessão só numa sub-área dela (`servidor/territorio/listagem.py::_consulta_fazendas`,
--   `fazendas_das_sub_areas`; `servidor/projeto/testes/test_fazenda.py::test_acesso_so_a_uma_sub_area_mostra_ela_e_as_descendentes`);
-- - a camada aparece só se tem feição no alcance da pessoa (`servidor/catalogo/alcance.py::_camadas`, `camadas_visiveis`);
-- - a versão aparece só com feição no alcance (`servidor/catalogo/alcance.py::versoes_visiveis`).
-- A checagem continua sendo `app.autorizado` (a única regra de acesso do banco): aqui ela é chamada sobre cada sub-área
-- e sobre cada feição, nunca sobre um predicado paralelo.

-- Fazenda: visível por uma de suas sub-áreas concedidas. A escrita segue em `fazenda_escopo` (fazenda inteira).
CREATE POLICY fazenda_visivel_por_sub_area ON app.fazenda FOR SELECT
    USING (EXISTS (
        SELECT 1 FROM app.sub_area s
        WHERE s.empresa_id = fazenda.empresa_id AND s.fazenda_id = fazenda.id
          AND app.autorizado(s.empresa_id, s.fazenda_id, s.id, 'ver')
    ));

-- Versão: visível se tem feição no alcance da pessoa (mesma checagem de `feicao_escopo`, sobre a sub-área da feição).
CREATE POLICY versao_com_feicao_visivel ON app.versao_camada FOR SELECT
    USING (EXISTS (
        SELECT 1 FROM app.feicao f
        WHERE f.versao_id = versao_camada.id
          AND app.autorizado(f.empresa_id, f.fazenda_id, f.sub_area_id, 'ver')
    ));

-- Camada: visível se alguma versão dela tem feição no alcance (Django `_camadas`: `versao__feicoes__sub_area_id__in`).
CREATE POLICY camada_com_feicao_visivel ON app.camada FOR SELECT
    USING (EXISTS (
        SELECT 1 FROM app.versao_camada v
        JOIN app.feicao f ON f.versao_id = v.id
        WHERE v.camada_id = camada.id
          AND app.autorizado(f.empresa_id, f.fazenda_id, f.sub_area_id, 'ver')
    ));

-- ===== Empresa visível por sub-área (spec 020 Fase 6; AGENTS.md, regra de paridade) =====
-- Somada por OR à `empresa_escopo` já existente. Nada removido, renomeado ou estreitado.
--
-- Django (medido por leitura de código e teste, 2026-12-24): o seletor de escopo lista a empresa que só contém uma
-- fazenda ou sub-área concedida (`servidor/territorio/listagem.py::empresas_autorizadas`, `empresas_das_fazendas`;
-- `servidor/projeto/escopo.py::seletor_da_pessoa`). Sem esta política, a RLS de `app.empresa` esconde a empresa
-- e o seletor do Rust perde também a fazenda, que sai de `LEFT JOIN app.empresa`.
-- A checagem continua sendo `app.autorizado` sobre a sub-área, a única regra de acesso do banco.

CREATE POLICY empresa_visivel_por_sub_area ON app.empresa FOR SELECT
    USING (EXISTS (
        SELECT 1 FROM app.sub_area s
        WHERE s.empresa_id = empresa.id
          AND app.autorizado(s.empresa_id, s.fazenda_id, s.id, 'ver')
    ));

-- ===== Sub-área: raiz sem pai e nível coerente com o pai (paridade com o Django) =====
-- Paridade com o Django (servidor/territorio/models.py: `sub_area_raiz_sem_pai`; servidor/territorio/migrations/0001_initial.py:
-- gatilho `sub_area_validar`, parte nível×pai). Uma constraint e um gatilho novos, nada removido.
-- Raiz tem nível 1 e nenhum pai; filho tem pai e nível acima do pai, na mesma fazenda.
ALTER TABLE app.sub_area
    ADD CONSTRAINT sub_area_raiz_sem_pai CHECK (
        (nivel = 1 AND pai_id IS NULL) OR (nivel > 1 AND pai_id IS NOT NULL));

-- SECURITY DEFINER com dono phati_migracao (BYPASSRLS, papeis.sql): a checagem de coerência lê o pai sob FORCE RLS sem
-- depender do escopo de quem grava. Com dono sem BYPASSRLS, o pai some para a função e a filha é recusada (medido: 23514).
-- search_path fixo impede sombreamento por pg_temp.
CREATE FUNCTION app.sub_area_validar_nivel_pai() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, app AS $$
DECLARE
    p app.sub_area%ROWTYPE;
BEGIN
    IF NEW.pai_id IS NOT NULL THEN
        SELECT * INTO p FROM app.sub_area WHERE id = NEW.pai_id;
        IF p.id IS NULL OR p.fazenda_id <> NEW.fazenda_id OR p.nivel <> NEW.nivel - 1 THEN
            RAISE EXCEPTION 'sub_area: pai de outra fazenda ou de nivel incoerente' USING ERRCODE = 'check_violation';
        END IF;
    END IF;
    RETURN NEW;
END $$;

ALTER FUNCTION app.sub_area_validar_nivel_pai() OWNER TO phati_migracao;

-- AFTER: roda no fim da instrução, com as linhas do mesmo INSERT já visíveis (o seed grava raiz e filha juntas), e ainda
-- aborta a instrução inteira. Não isolei por medição BEFORE contra AFTER; a causa medida da recusa foi o dono (linha acima).
-- O teste de INSERT de várias linhas (crates/banco/tests/sub_area_raiz_nivel_pai.rs) cobre o caso.
CREATE TRIGGER sub_area_validar_nivel_pai AFTER INSERT OR UPDATE ON app.sub_area
    FOR EACH ROW EXECUTE FUNCTION app.sub_area_validar_nivel_pai();
