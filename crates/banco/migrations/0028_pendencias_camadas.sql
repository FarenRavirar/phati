-- Spec 023 T3.8 (R9): leitura das camadas aguardando publicação. Migração aditiva (AGENTS §Código; spec 009 R4 e R5):
-- só um GRANT de colunas novo, sem tabela, função, política ou remoção.
-- O papel app não lia app.envio_camada (0003 revogou de PUBLIC e de app). Concede-se só o que a lista usa: sem
-- `arquivo_temporario` e sem `hash_original`, que não saem à tela. A RLS de envio_camada (0003, `ver`) continua valendo.
-- A checagem de `publicar_camada` fica em banco::pode_publicar_na_transacao, uma vez por transação, antes das
-- consultas (o mesmo app.autorizado de todo o banco).

GRANT SELECT (id, publico_id, empresa_id, fazenda_id, criado_por_id, criado_em, expira_em, nome_original, nome_camada, tipo,
              publicado_em)
    ON app.envio_camada TO app;
