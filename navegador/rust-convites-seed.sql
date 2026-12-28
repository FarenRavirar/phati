-- Convites para o spec navegador/rust-convites.spec.js. Dado sintético, sem CPF real, sem e-mail real (.invalid).
-- Aplicado pelo scripts/turbo/testes-navegador-rust.sh depois de `banco seed`, a cada execução do harness.
-- Idempotente: ids fixos e ON CONFLICT devolve cada convite ao estado pendente. Cada uso (aceitar, recusar, cancelar,
-- reenviar) tem convite próprio, então o projeto de celular e o de computador não se tiram o dado.
--
-- Conta de convites: pessoa 9010 (CPF sintético 39053344705, mesma senha da semente). Ela não é a pessoa 1: o aceite
-- cria acesso a empresa 9003, e na pessoa 1 isso mudaria o seletor dos outros specs rust-* (medido: quebrou rust-front
-- e rust-acesso). Pessoa 9010 é curadora na empresa 9002 (convida) e recebe convites da 9003, onde o convidador 9002
-- é curador (precisa de autoridade no aceite). A busca do CPF é a HKDF da chave do seed (crates/banco/src/cpf.rs);
-- o DO no fim confere o cálculo contra a pessoa 1 e recusa se divergir.

INSERT INTO app.empresa (id, nome) VALUES
    (9002, 'Organizacao Convites Enviados'),
    (9003, 'Organizacao Convites Recebidos')
ON CONFLICT (id) DO NOTHING;

INSERT INTO app.cargo (id, empresa_id, nome, nivel, base) VALUES
    (9002, 9002, 'Curador Sintetico', 0, 'curador'),
    (9003, 9002, 'Leitura Sintetica', 0, 'usuario'),
    (9004, 9003, 'Curador Sintetico', 0, 'curador'),
    (9005, 9003, 'Leitura Sintetica', 0, 'usuario'),
    (9006, 9003, 'Cargo Alheio Sintetico', 0, 'usuario')
ON CONFLICT (id) DO NOTHING;

-- O /escopo só lista concessão cujo cargo tem a permissão 'ver' (como o cargo 1 da semente). Sem ela, o aceite
-- cria acesso que o seletor não mostra.
-- Autoridade do aceite (0013 `pode_convidar_de`): quem convida precisa ter toda permissão do cargo concedido.
-- Por isso o curador 9004 também recebe 'ver', igual ao 9005 que o convite concede.
INSERT INTO app.cargo_permissao (cargo_id, permissao_id)
SELECT c.id, p.id FROM app.cargo c, app.permissao p
 WHERE c.id IN (9004, 9005) AND p.chave = 'ver'
ON CONFLICT DO NOTHING;

-- O seletor só lista empresa com fazenda: a recebida precisa de uma para o aceite aparecer em /escopo.
INSERT INTO app.fazenda (id, empresa_id, nome) VALUES (9003, 9003, 'Fazenda Sintetica Recebida')
ON CONFLICT (id) DO NOTHING;

INSERT INTO app.pessoa (id, cpf, senha_hash, cpf_busca, nome, email, ativo) VALUES
    (9002, 'sintetico-convidador-9002', 'hash-sintetico-sem-login', 'busca-sintetica-convites-9002',
     '<script>window.xssConvite = true</script>Convidador Sintetico', 'convidador.9002@exemplo.invalid', true),
    (9003, 'sintetico-destino-9003', 'hash-sintetico-sem-login', 'busca-sintetica-convites-9003',
     'Destino Sintetico 9003', 'destino.9003@exemplo.invalid', true),
    (9004, 'sintetico-destino-9004', 'hash-sintetico-sem-login', 'busca-sintetica-convites-9004',
     'Destino Sintetico 9004', 'destino.9004@exemplo.invalid', true),
    (9005, 'sintetico-destino-9005', 'hash-sintetico-sem-login', 'busca-sintetica-convites-9005',
     'Destino Sintetico 9005', 'destino.9005@exemplo.invalid', true),
    (9006, 'sintetico-destino-9006', 'hash-sintetico-sem-login', 'busca-sintetica-convites-9006',
     'Destino Sintetico 9006', 'destino.9006@exemplo.invalid', true),
    (9007, 'sintetico-destino-9007', 'hash-sintetico-sem-login', 'busca-sintetica-convites-9007',
     'Destino Sintetico 9007', 'destino.9007@exemplo.invalid', true),
    (9009, 'sintetico-alheio-9009', 'hash-sintetico-sem-login', 'busca-sintetica-convites-9009',
     'Pessoa Alheia Sintetica', 'alheia.9009@exemplo.invalid', true)
ON CONFLICT (id) DO NOTHING;

-- Busca do CPF (cpf.rs): subchave = HKDF-SHA256(sal zero, raiz = PHATI_CHAVE_CPF) com rótulo 'phati/cpf/busca';
-- busca = HMAC(subchave, dígitos). Só a semente da chave de teste (32 bytes zero em base64, como no harness).
DO $$
BEGIN
    IF (SELECT cpf_busca FROM app.pessoa WHERE id = 1) IS DISTINCT FROM
       encode(hmac(convert_to('52998224725', 'UTF8'),
                   hmac(convert_to('phati/cpf/busca', 'UTF8') || '\x01'::bytea,
                        hmac(decode('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', 'base64'),
                             decode(repeat('00', 32), 'hex'), 'sha256'),
                        'sha256'), 'sha256'), 'hex') THEN
        RAISE EXCEPTION 'cpf_busca calculado no seed de convites diverge da pessoa 1';
    END IF;
END $$;

INSERT INTO app.pessoa (id, cpf, senha_hash, cpf_busca, cpf_cifrado, nome, email, ativo)
SELECT 9010, 'removido:9010', p1.senha_hash,
       encode(hmac(convert_to('39053344705', 'UTF8'),
                   hmac(convert_to('phati/cpf/busca', 'UTF8') || '\x01'::bytea,
                        hmac(decode('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', 'base64'),
                             decode(repeat('00', 32), 'hex'), 'sha256'),
                        'sha256'), 'sha256'), 'hex'),
       NULL, 'Pessoa Convites Sintetica', 'convites.9010@exemplo.invalid', true
  FROM app.pessoa p1 WHERE p1.id = 1
ON CONFLICT (id) DO NOTHING;

INSERT INTO app.concessao (id, pessoa_id, empresa_id, fazenda_id, sub_area_id, cargo_id) VALUES
    (9001, 9010, 9002, NULL, NULL, 9002),
    (9002, 9002, 9003, NULL, NULL, 9004)
ON CONFLICT (id) DO NOTHING;

-- Recebidos (pessoa 1 é a destinatária; convidador 9002). 9101/9102 são de aceitar, 9103/9104 de recusar.
-- 9105 tem cargo com <script> (o texto tem de sair escapado). 9106 é de outra pessoa (não pode aparecer para a 1).
-- Enviados (pessoa 1 convidou). 9111/9112 cancelar, 9113/9114 reenviar com sucesso, 9115 com o teto de 4 envios.
INSERT INTO app.convite (id, pessoa_id, convidado_por_id, cargo_id, empresa_id, fazenda_id, sub_area_id, inicio, fim,
                         empresa_nome, cargo_nome, criado_em, expira_em, aceito_em, recusado_em, cancelado_em,
                         enviado_em, envios)
VALUES
    (9101, 9010, 9002, 9005, 9003, 9003, NULL, NULL, NULL, 'Organizacao Convites Recebidos', 'Cargo recebido A',
        now() - interval '1 day', now() + interval '7 days', NULL, NULL, NULL, now() - interval '1 day', 1),
    (9102, 9010, 9002, 9005, 9003, 9003, NULL, NULL, NULL, 'Organizacao Convites Recebidos', 'Cargo recebido B',
        now() - interval '1 day', now() + interval '7 days', NULL, NULL, NULL, now() - interval '1 day', 1),
    (9103, 9010, 9002, 9005, 9003, 9003, NULL, NULL, NULL, 'Organizacao Convites Recebidos', 'Cargo recebido C',
        now() - interval '1 day', now() + interval '7 days', NULL, NULL, NULL, now() - interval '1 day', 1),
    (9104, 9010, 9002, 9005, 9003, 9003, NULL, NULL, NULL, 'Organizacao Convites Recebidos', 'Cargo recebido D',
        now() - interval '1 day', now() + interval '7 days', NULL, NULL, NULL, now() - interval '1 day', 1),
    (9105, 9010, 9002, 9005, 9003, 9003, NULL, NULL, NULL, 'Organizacao Convites Recebidos',
        '<script>window.xssConvite = true</script>Cargo hostil sintetico',
        now() - interval '1 day', now() + interval '7 days', NULL, NULL, NULL, now() - interval '1 day', 1),
    (9106, 9009, 9002, 9006, 9003, 9003, NULL, NULL, NULL, 'Organizacao Convites Recebidos', 'Cargo alheio sintetico',
        now() - interval '1 day', now() + interval '7 days', NULL, NULL, NULL, now() - interval '1 day', 1),
    (9111, 9003, 9010, 9003, 9002, NULL, NULL, NULL, NULL, 'Organizacao Convites Enviados', 'Leitura enviada A',
        now() - interval '1 hour', now() + interval '7 days', NULL, NULL, NULL, now() - interval '1 hour', 1),
    (9112, 9004, 9010, 9003, 9002, NULL, NULL, NULL, NULL, 'Organizacao Convites Enviados', 'Leitura enviada B',
        now() - interval '1 hour', now() + interval '7 days', NULL, NULL, NULL, now() - interval '1 hour', 1),
    (9113, 9005, 9010, 9003, 9002, NULL, NULL, NULL, NULL, 'Organizacao Convites Enviados', 'Leitura enviada C',
        now() - interval '1 hour', now() + interval '7 days', NULL, NULL, NULL, now() - interval '1 hour', 1),
    (9114, 9006, 9010, 9003, 9002, NULL, NULL, NULL, NULL, 'Organizacao Convites Enviados', 'Leitura enviada D',
        now() - interval '1 hour', now() + interval '7 days', NULL, NULL, NULL, now() - interval '1 hour', 1),
    (9115, 9007, 9010, 9003, 9002, NULL, NULL, NULL, NULL, 'Organizacao Convites Enviados', 'Leitura enviada E',
        now() - interval '1 hour', now() + interval '7 days', NULL, NULL, NULL, now() - interval '1 hour', 4)
ON CONFLICT (id) DO UPDATE SET
    pessoa_id = EXCLUDED.pessoa_id, convidado_por_id = EXCLUDED.convidado_por_id, cargo_id = EXCLUDED.cargo_id,
    empresa_id = EXCLUDED.empresa_id, fazenda_id = EXCLUDED.fazenda_id, sub_area_id = EXCLUDED.sub_area_id,
    inicio = EXCLUDED.inicio, fim = EXCLUDED.fim, empresa_nome = EXCLUDED.empresa_nome, cargo_nome = EXCLUDED.cargo_nome,
    criado_em = EXCLUDED.criado_em, expira_em = EXCLUDED.expira_em, aceito_em = NULL, recusado_em = NULL,
    cancelado_em = NULL, enviado_em = EXCLUDED.enviado_em, envios = EXCLUDED.envios;
