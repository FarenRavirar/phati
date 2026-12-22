-- Spec 020 T5.5.3 (R21, R22, R26; D121): sub-área e versão do raster. Migração aditiva (spec 009 R4):
-- coluna nula ou com DEFAULT, FK nova, política trocada por `ALTER POLICY` (mesmo nome, mesma ação `ALL`).
-- Nenhuma linha existente muda de escopo: todas nascem com `sub_area_id` nulo (fazenda inteira) e `versao` 1.

-- Sub-área do raster (nula = fazenda inteira). A FK composta usa o molde das outras tabelas de escopo.
ALTER TABLE app.raster_fonte
    ADD COLUMN sub_area_id bigint,
    ADD COLUMN versao bigint NOT NULL DEFAULT 1 CHECK (versao >= 1),
    ADD CONSTRAINT raster_fonte_sub_area_fk
        FOREIGN KEY (empresa_id, fazenda_id, sub_area_id) REFERENCES app.sub_area (empresa_id, fazenda_id, id);

-- O raster vale para a sub-área quando ela existe; sem sub-área, a regra é a da fazenda (como antes).
ALTER POLICY raster_fonte_escopo ON app.raster_fonte
    USING (app.autorizado(empresa_id, fazenda_id, sub_area_id, 'ver'));

CREATE INDEX raster_fonte_sub_area_idx ON app.raster_fonte (empresa_id, fazenda_id, sub_area_id);
