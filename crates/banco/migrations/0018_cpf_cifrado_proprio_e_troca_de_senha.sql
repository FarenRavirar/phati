-- Spec 021 Fase 3 (troca de senha obrigatória e voluntária; Django `identidade/senha.py:trocar_senha` e
-- `projeto/paginas_acesso.py:trocar_senha`). Migração aditiva (AGENTS §Código; spec 009 R4 e R5): só cria função e
-- concede leitura, nada é removido, renomeado ou estreitado. Não edita 0001 a 0017.
--
-- Leitura de `senha_temporaria_ate` pelo papel app: o login precisa saber se a senha temporária ainda vale. A coluna
-- é um instante, não segredo; a 0003 concedeu só `deve_trocar_senha`.
GRANT SELECT (senha_temporaria_ate) ON app.pessoa TO app;
-- Empresa de origem da pessoa: o pedido de redefinição a leva para a auditoria (alvo empresa, como no Django). Só um id.
GRANT SELECT (empresa_origem_id) ON app.pessoa TO app;

-- CPF cifrado da própria pessoa do contexto assinado, para a confirmação do link e a troca conferirem o CPF na senha
-- (Django `validar_senha`, `user_attributes`). Sem GRANT de coluna: o papel app continua sem SELECT em `cpf_cifrado`.
-- Sem contexto válido, zero linhas, então a função devolve NULL. Dono phati_migracao (BYPASSRLS), como as de 0009 a 0017.
CREATE OR REPLACE FUNCTION app.cpf_cifrado_proprio()
RETURNS bytea
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
    SELECT p.cpf_cifrado FROM app.pessoa p
     WHERE p.id = (SELECT c.pessoa_id FROM app.contexto() c LIMIT 1)
$$;
ALTER FUNCTION app.cpf_cifrado_proprio() OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.cpf_cifrado_proprio() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.cpf_cifrado_proprio() TO app;

-- ===== Redefinição de senha iniciada por quem administra (spec 021 T3.2; Django `identidade/redefinicao.py:
-- pode_iniciar_redefinicao` e `permissao/pode.py:administrador_da_empresa`) =====
-- Miolo com a pessoa do solicitante como parâmetro (como `app.pode_convidar_de`, 0013). Quem pede tem de estar ativo e
-- a pessoa alvo tem de ter vínculo com a empresa (origem ou concessão vigente, `_pessoa_da_empresa`). Plataforma passa;
-- senão, só o Administrador da empresa inteira (base administrador, sem fazenda, catálogo inteiro, D043). Arquivamento
-- não entra: empresa arquivada continua valendo para redefinir_senha.
CREATE OR REPLACE FUNCTION app.pode_redefinir_senha_de(quem bigint, empresa_alvo bigint, pessoa_alvo bigint)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
#variable_conflict use_column
DECLARE
    ativo_quem boolean;
    admin_quem boolean;
BEGIN
    IF quem IS NULL OR empresa_alvo IS NULL OR pessoa_alvo IS NULL THEN
        RETURN false;
    END IF;
    SELECT p.ativo, p.administrador_plataforma INTO ativo_quem, admin_quem FROM app.pessoa p WHERE p.id = quem;
    IF NOT COALESCE(ativo_quem, false) THEN
        RETURN false;
    END IF;
    -- Como `pode_iniciar_redefinicao` (servidor/identidade/redefinicao.py, R5): a própria pessoa inicia a sua.
    IF quem = pessoa_alvo THEN
        RETURN true;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM app.pessoa a
         WHERE a.id = pessoa_alvo
           AND (a.empresa_origem_id = empresa_alvo OR EXISTS (
                SELECT 1 FROM app.concessao c
                 WHERE c.pessoa_id = a.id AND c.empresa_id = empresa_alvo AND c.revogada_em IS NULL
                   AND c.inicio <= now() AND (c.fim IS NULL OR c.fim > now())))) THEN
        RETURN false;
    END IF;
    IF COALESCE(admin_quem, false) THEN
        RETURN true;
    END IF;
    RETURN EXISTS (
        SELECT 1 FROM app.concessao c
          JOIN app.cargo ca ON ca.id = c.cargo_id AND ca.empresa_id = c.empresa_id
         WHERE c.pessoa_id = quem AND c.empresa_id = empresa_alvo
           AND c.fazenda_id IS NULL AND c.sub_area_id IS NULL AND ca.base = 'administrador'
           AND c.revogada_em IS NULL AND c.inicio <= now() AND (c.fim IS NULL OR c.fim > now())
           -- Como `administrador_da_empresa` (servidor/permissao/pode.py:212-219): o cargo precisa de `redefinir_senha`.
           AND EXISTS (SELECT 1 FROM app.cargo_permissao cp
                         JOIN app.permissao p ON p.id = cp.permissao_id
                        WHERE cp.cargo_id = ca.id AND p.chave = 'redefinir_senha'));
END
$$;
ALTER FUNCTION app.pode_redefinir_senha_de(bigint, bigint, bigint) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.pode_redefinir_senha_de(bigint, bigint, bigint) FROM PUBLIC;

-- Entrada do app: quem pede vem do contexto assinado. Sem contexto, nega (zero linhas, então NULL e falso).
CREATE OR REPLACE FUNCTION app.pode_redefinir_senha(empresa_alvo bigint, pessoa_alvo bigint)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = pg_catalog, app, pg_temp
AS $$
DECLARE
    quem bigint;
BEGIN
    SELECT c.pessoa_id INTO quem FROM app.contexto() c LIMIT 1;
    RETURN app.pode_redefinir_senha_de(quem, empresa_alvo, pessoa_alvo);
END
$$;
ALTER FUNCTION app.pode_redefinir_senha(bigint, bigint) OWNER TO phati_migracao;
REVOKE ALL ON FUNCTION app.pode_redefinir_senha(bigint, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.pode_redefinir_senha(bigint, bigint) TO app;
