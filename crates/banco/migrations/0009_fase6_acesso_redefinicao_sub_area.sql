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
    ADD CONSTRAINT fazenda_area_fonte_nao_vazia CHECK (area_fonte IS NULL OR btrim(area_fonte) IS DISTINCT FROM '');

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

-- ===== Versão e data de envio na aba Camadas (spec 020 T6.1; Django `VersaoCamada.numero` e `criada_em`) =====
-- Colunas nulas: versão antiga sem número ou data fica NULL, e a tela mostra "Sem informação", nunca zero.
-- "Por" já existe: `autor_envio_pessoa_id` (migração 0002). A leitura segue pelo GRANT de tabela de `versao_camada` (0001).
ALTER TABLE app.versao_camada
    ADD COLUMN numero integer,
    ADD COLUMN criada_em timestamptz;

-- Número começa em 1 (Django: PositiveIntegerField, sem zero); zero ou negativo não é versão.
ALTER TABLE app.versao_camada
    ADD CONSTRAINT versao_camada_numero_positivo CHECK (numero IS NULL OR numero >= 1);

-- ===== Sub-área: raiz sem pai e nível coerente com o pai (paridade com o Django) =====
-- Paridade com o Django (servidor/territorio/models.py: `sub_area_raiz_sem_pai`; servidor/territorio/migrations/0001_initial.py:
-- gatilho `sub_area_validar`, parte nível×pai). Uma constraint e um gatilho novos, nada removido.
-- Raiz tem nível 1 e nenhum pai; filho tem pai e nível acima do pai, na mesma fazenda.
-- Semente antiga gravou filhas com nível 1 (coluna omitida, padrão 1): antes da constraint, o nível gravado é corrigido
-- aqui (raiz = 1; filho = pai + 1, em voltas até não mudar mais). Sem isso a constraint falha em banco já semeado.
-- O dono não tem BYPASSRLS e app.sub_area tem FORCE RLS: o reparo roda como phati_migracao (BYPASSRLS, como em
-- `servidor/banco/papeis.sql`), com o GRANT de SELECT e UPDATE na tabela (aditivo; não se revoga: o RI de FK usa FOR KEY SHARE,
-- que exige UPDATE), e volta ao dono logo depois.
-- Sem isso o reparo não alcança as linhas (medido: 0 linhas e 23514 em `sub_area_raiz_sem_pai`, teste migracao_0009_dono).
GRANT SELECT, UPDATE ON app.sub_area TO phati_migracao;
SET LOCAL ROLE phati_migracao;
UPDATE app.sub_area SET nivel = 1 WHERE pai_id IS NULL AND nivel <> 1;
-- Cada volta leva o nível um degrau abaixo do pai; uma cadeia acíclica converge em no máximo uma volta por linha. Se ainda
-- muda depois disso, há ciclo em pai_id (o nível subiria sem parar): a migração recusa, sem laço infinito.
DO $$
DECLARE
    corrigidas integer;
    voltas integer := 0;
    limite integer;
BEGIN
    SELECT count(*) INTO limite FROM app.sub_area;
    LOOP
        UPDATE app.sub_area f SET nivel = p.nivel + 1
          FROM app.sub_area p
         WHERE f.pai_id = p.id AND f.nivel <> p.nivel + 1;
        GET DIAGNOSTICS corrigidas = ROW_COUNT;
        EXIT WHEN corrigidas = 0;
        voltas := voltas + 1;
        IF voltas > limite THEN
            RAISE EXCEPTION 'sub_area: pai_id em ciclo, reparo de nivel nao termina' USING ERRCODE = 'check_violation';
        END IF;
    END LOOP;
END $$;
RESET ROLE;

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
    -- Mudança de nível ou de pai do registro: as filhas dele continuam coerentes (nível = nível dele + 1, mesma fazenda).
    IF TG_OP = 'UPDATE' AND (NEW.nivel IS DISTINCT FROM OLD.nivel OR NEW.pai_id IS DISTINCT FROM OLD.pai_id) THEN
        IF EXISTS (SELECT 1 FROM app.sub_area f WHERE f.pai_id = NEW.id
                    AND (f.fazenda_id <> NEW.fazenda_id OR f.nivel <> NEW.nivel + 1)) THEN
            RAISE EXCEPTION 'sub_area: filha de outra fazenda ou de nivel incoerente com o pai alterado' USING ERRCODE = 'check_violation';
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

-- ===== Troca de senha derruba as sessões anteriores (spec 020 Fase 6; Django `definir_senha` e `_encerrar_credenciais_antigas`) =====
-- Momento da última troca de senha. A sessão aberta antes dele deixa de valer (`ArmazemSessao::load` em crates/web).
-- Coluna nula: pessoa que nunca trocou não tem corte. Só o app lê e grava esta coluna, nada mais.
ALTER TABLE app.pessoa ADD COLUMN senha_alterada_em timestamptz;
GRANT SELECT (senha_alterada_em) ON app.pessoa TO app;
GRANT UPDATE (senha_alterada_em) ON app.pessoa TO app;

-- ===== Nome do nível para quem vê só sub-área (spec 020 Fase 6; Django `nivel_divisao` lido com a sub-área) =====
-- `nivel_divisao_escopo` (0001) só aceita a empresa inteira. Esta política soma, por OR, a leitura do nome dos níveis
-- da empresa quando a pessoa vê alguma sub-área dela. Django (`servidor/projeto/fazenda.py::_ficha_da_area`) mostra o nome
-- do nível pai mesmo sem alcançar o pai (`nome_do_nivel` não filtra por alcance); a checagem continua sendo `app.autorizado`.
CREATE POLICY nivel_divisao_visivel_por_sub_area ON app.nivel_divisao FOR SELECT
    USING (EXISTS (
        SELECT 1 FROM app.sub_area s
        WHERE s.empresa_id = nivel_divisao.empresa_id
          AND app.autorizado(s.empresa_id, s.fazenda_id, s.id, 'ver')
    ));
