WITH porrevisao AS (
  SELECT r.id, r.estado, COUNT(DISTINCT COALESCE(v.data_referencia::text, '<ausente>')) AS datas
  FROM catalogo_revisao_estudo r
  JOIN catalogo_item_revisao i ON i.revisao_id = r.id
  JOIN catalogo_versao_camada v ON v.id = i.versao_id
  GROUP BY r.id, r.estado
)
SELECT 'revisoes_total|' || (SELECT COUNT(*) FROM catalogo_revisao_estudo)
UNION ALL SELECT 'revisoes_divergentes|' || (SELECT COUNT(*) FROM porrevisao WHERE datas > 1)
UNION ALL SELECT 'vigentes_total|' || (SELECT COUNT(*) FROM catalogo_revisao_estudo WHERE estado = 'vigente')
UNION ALL SELECT 'vigentes_divergentes|' || (SELECT COUNT(*) FROM porrevisao WHERE estado = 'vigente' AND datas > 1);
