-- Spec 020 (R33 c): identidade da origem da importação. Aditiva: tabela nova, nada existente é alterado.
-- Uma linha só (id = 1), gravada na primeira importação com a impressão da origem (hash do system_identifier do
-- cluster e do nome do banco, calculado em `identidade_da_origem`, importar.rs). Reexecução com outra origem neste
-- destino é recusada antes de qualquer escrita; o nome do banco não é guardado (dado de cliente fora do banco).
CREATE TABLE app.importacao_identidade_origem (
    id smallint PRIMARY KEY CHECK (id = 1),
    identidade text NOT NULL,
    gravada_em timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE app.importacao_identidade_origem OWNER TO phati_migracao;
ALTER TABLE app.importacao_identidade_origem ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.importacao_identidade_origem FORCE ROW LEVEL SECURITY;
CREATE POLICY importacao_identidade_origem_plataforma ON app.importacao_identidade_origem
    USING ((SELECT de_plataforma FROM app.contexto()));
REVOKE ALL ON app.importacao_identidade_origem FROM PUBLIC, app;
