-- Concessão aditiva (spec 020 R9): o backup da pilha Rust roda `pg_dump --role=phati_migracao` (dono das tabelas do
-- `app`, BYPASSRLS) e o dump também lê `public._sqlx_migrations`, criada pelo sqlx como `dono`; sem esta concessão o
-- `pg_dump` pede permissão na tabela e o backup obrigatório antes da migração falha.
GRANT SELECT ON public._sqlx_migrations TO phati_migracao;
