-- Spec 021 Fase 4, T4.1 (resto): nome de categoria de dado único por empresa. Migração aditiva (AGENTS §Código; spec 009
-- R4 e R5): só cria o índice único, sem remover nem estreitar nada.
--
-- Risco não medido: se a base real já tiver dois nomes iguais na mesma empresa, a criação falha. Esta migração não corrige dado.
-- Conferir antes do deploy: SELECT empresa_id, nome, count(*) FROM app.categoria_dado GROUP BY 1, 2 HAVING count(*) > 1
CREATE UNIQUE INDEX categoria_dado_nome_unico_por_empresa ON app.categoria_dado (empresa_id, nome);
