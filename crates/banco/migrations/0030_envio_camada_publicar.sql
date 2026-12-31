-- Spec 023 R9 e paridade com o Django (`catalogo/pendencias.py`): a lista de camadas pendentes é de quem tem
-- `publicar_camada` na fazenda inteira. A 0003 só permitia ler `app.envio_camada` sob `ver` na fazenda inteira; quem
-- tinha `publicar_camada` na fazenda e `ver` só em uma sub-área via o link e passava pela rota, mas a RLS escondia
-- todas as linhas. Policy PERMISSIVA FOR SELECT soma por OR à `envio_camada_escopo` existente, sem removê-la nem
-- alterá-la (migração aditiva; spec 009 R4 e R5). No Django, `com_permissao(pessoa, 'publicar_camada')` abre a mesma
-- leitura. Sub-área isolada não tem `publicar_camada` na fazenda inteira: `app.autorizado` recusa.
CREATE POLICY envio_camada_publicar ON app.envio_camada FOR SELECT
    USING (app.autorizado(empresa_id, fazenda_id, NULL, 'publicar_camada'));
