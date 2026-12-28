-- Administrador de plataforma para o spec navegador/rust-empresa-nova.spec.js. Dado sintético, sem CPF real, sem e-mail real (.invalid).
-- Aplicado pelo scripts/turbo/testes-navegador-rust.sh depois de `banco seed`, a cada execução do harness.
-- Idempotente: id fixo e ON CONFLICT garante a flag de plataforma. Mesma senha da semente (copiada da pessoa 1).
--
-- Conta de plataforma: pessoa 9020, CPF sintético 11144477735 (dígitos verificadores válidos). A busca do CPF é a HKDF
-- da chave do seed (crates/banco/src/cpf.rs), a mesma fórmula de rust-convites-seed.sql. O spec sem plataforma usa a pessoa 1.

INSERT INTO app.pessoa (id, cpf, senha_hash, cpf_busca, cpf_cifrado, nome, email, ativo, administrador_plataforma)
SELECT 9020, 'removido:9020', p1.senha_hash,
       encode(hmac(convert_to('11144477735', 'UTF8'),
                   hmac(convert_to('phati/cpf/busca', 'UTF8') || '\x01'::bytea,
                        hmac(decode('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', 'base64'),
                             decode(repeat('00', 32), 'hex'), 'sha256'),
                        'sha256'), 'sha256'), 'hex'),
       NULL, 'Administrador Plataforma Sintetico', 'plataforma.9020@exemplo.invalid', true, true
  FROM app.pessoa p1 WHERE p1.id = 1
ON CONFLICT (id) DO UPDATE SET administrador_plataforma = true, ativo = true;
