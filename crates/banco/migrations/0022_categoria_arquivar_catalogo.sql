-- Spec 021 Fase 4, T4.1 (cargos e categorias): catálogo de permissões para a tela de cargo, e arquivar e desarquivar
-- categoria de dado (Django `categorias_dado.arquivar_categoria_dado` e `desarquivar_categoria_dado`, categorias_dado.py:139-169).
-- Migração aditiva (AGENTS §Código; spec 009 R4 e R5): só cria funções, nada é removido ou estreitado. As colunas de
-- arquivamento já existem desde a 0003 (`arquivada_em`, `arquivada_por_id`, `arquivamento`, com a checagem de coerência).
--
-- Arquivada sai das opções de envio e de concessão nova (`ativas_para_nova_opcao`, Django), não de quem já a usa.
-- Erros por mensagem (a camada Rust traduz): sem_acesso e sem_alcance (42501, via `exigir_acao_empresa`),
-- categoria_nao_encontrada (404), categoria_ja_arquivada, categoria_ja_ativa e categoria_ultima_ativa (409).
-- A auditoria (`categoria_dado_arquivada` e `categoria_dado_desarquivada`) é gravada pela camada Rust na mesma transação.

-- Catálogo das permissões que cabem num cargo, com rótulo em português e a marca de delegável. As da plataforma
-- ficam de fora (Django `_permissoes_do_catalogo` e `_codigos_validos`): a mesma lista de `exigir_permissoes_delegaveis`.
CREATE OR REPLACE FUNCTION app.catalogo_permissoes(empresa_ref bigint)
RETURNS TABLE (chave text, descricao text, delegavel boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
BEGIN
    PERFORM app.exigir_acao_empresa(empresa_ref, 'gerenciar_cargo');
    RETURN QUERY
        SELECT p.chave, p.descricao, p.delegavel
          FROM app.permissao p
         WHERE p.chave NOT IN ('criar_empresa', 'ver_monitor_google', 'ver_armazenamento_plataforma')
         ORDER BY p.descricao, p.chave;
END $$;

-- Arquivar: trava todas as categorias da empresa (a contagem de ativas e a gravação não cruzam outra arquivação),
-- recusa a já arquivada e a última ativa, e grava o arquivamento com a pessoa e o `arquivamento` (uuid, como o Django).
CREATE OR REPLACE FUNCTION app.arquivar_categoria_dado(empresa_ref bigint, categoria_ref bigint)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
    quem bigint;
    atual_arquivada timestamptz;
    ativas integer;
BEGIN
    PERFORM app.exigir_acao_empresa(empresa_ref, 'gerenciar_categoria_dado');
    PERFORM app.exigir_escrita_empresa(empresa_ref);
    SELECT c.pessoa_id INTO quem FROM app.contexto() c LIMIT 1;
    PERFORM 1 FROM app.categoria_dado d WHERE d.empresa_id = empresa_ref FOR UPDATE;
    SELECT d.arquivada_em INTO atual_arquivada FROM app.categoria_dado d
     WHERE d.id = categoria_ref AND d.empresa_id = empresa_ref;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'categoria_nao_encontrada';
    END IF;
    IF atual_arquivada IS NOT NULL THEN
        RAISE EXCEPTION 'categoria_ja_arquivada';
    END IF;
    SELECT count(*) INTO ativas FROM app.categoria_dado d
     WHERE d.empresa_id = empresa_ref AND d.arquivada_em IS NULL;
    IF ativas <= 1 THEN
        RAISE EXCEPTION 'categoria_ultima_ativa';
    END IF;
    UPDATE app.categoria_dado d
       SET arquivada_em = now(), arquivada_por_id = quem, arquivamento = gen_random_uuid()
     WHERE d.id = categoria_ref;
END $$;

-- Desarquivar: volta às opções. Recusa a que já está ativa; mesma trava de arquivar.
CREATE OR REPLACE FUNCTION app.desarquivar_categoria_dado(empresa_ref bigint, categoria_ref bigint)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
    atual_arquivada timestamptz;
BEGIN
    PERFORM app.exigir_acao_empresa(empresa_ref, 'gerenciar_categoria_dado');
    PERFORM app.exigir_escrita_empresa(empresa_ref);
    PERFORM 1 FROM app.categoria_dado d WHERE d.empresa_id = empresa_ref FOR UPDATE;
    SELECT d.arquivada_em INTO atual_arquivada FROM app.categoria_dado d
     WHERE d.id = categoria_ref AND d.empresa_id = empresa_ref;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'categoria_nao_encontrada';
    END IF;
    IF atual_arquivada IS NULL THEN
        RAISE EXCEPTION 'categoria_ja_ativa';
    END IF;
    UPDATE app.categoria_dado d
       SET arquivada_em = NULL, arquivada_por_id = NULL, arquivamento = NULL
     WHERE d.id = categoria_ref;
END $$;

REVOKE ALL ON FUNCTION app.catalogo_permissoes(bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.arquivar_categoria_dado(bigint, bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.desarquivar_categoria_dado(bigint, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.catalogo_permissoes(bigint), app.arquivar_categoria_dado(bigint, bigint),
    app.desarquivar_categoria_dado(bigint, bigint) TO app;

-- Dono phati_migracao (BYPASSRLS), como nas 0019 e 0021: a função de entrada chama `exigir_acao_empresa` e
-- `exigir_escrita_empresa`, e o dono precisa ver a categoria inteira para travar e contar as ativas.
ALTER FUNCTION app.catalogo_permissoes(bigint) OWNER TO phati_migracao;
ALTER FUNCTION app.arquivar_categoria_dado(bigint, bigint) OWNER TO phati_migracao;
ALTER FUNCTION app.desarquivar_categoria_dado(bigint, bigint) OWNER TO phati_migracao;
