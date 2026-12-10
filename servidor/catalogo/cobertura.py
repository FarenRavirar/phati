"""Cobertura de fechamento pelas funções de cobertura do PostGIS (spec 017, R16; A5).

Fontes, conferidas em 2026-12-10 (UTC) na doc PostGIS 3.7 (HTTP 200, `curl -s`):
- ST_CoverageInvalidEdges (janela; "Availability: 3.4.0", "Requires GEOS >= 3.12.0"): https://postgis.net/docs/ST_CoverageInvalidEdges.html
- ST_CoverageUnion (agregado; "Availability: 3.4.0", "requires GEOS >= 3.8.0"): https://postgis.net/docs/ST_CoverageUnion.html
GEOS da imagem medido em 2026-12-09 com `postgis_geos_version()` = `3.15.1-CAPI-1.21.2` (`postgis_full_version()` = `POSTGIS="3.7.0"`).

Lacuna = área do alvo sem cobertura da soma; excesso = área da cobertura fora do alvo; sobreposição ou aresta não casada =
bordas inválidas da soma (tolerância 0: buracos são aceitos). Toda consulta é parametrizada; nomes de tabela vêm da
própria model. Polígono inválido é erro grave (R7), recusado antes. Falha ou GEOS < 3.12 vira "não verificado".

Estados são os mesmos do motor (`catalogo.regras`); a constante fica aqui para o motor importar daqui sem ciclo.
"""

import re
from dataclasses import dataclass, field

from django.db import connection
from psycopg import sql

from catalogo.models import Feicao

ATENDIDO = 'atendido'
NAO_ATENDIDO = 'nao_atendido'
NAO_VERIFICADO = 'nao_verificado'
GEOS_MINIMO_BORDAS = (3, 12)  # ST_CoverageInvalidEdges; ST_CoverageUnion pede 3.8 e fica coberta por este piso
# Nome da tabela vem da model, escapado por `psycopg.sql.Identifier`; valores entram sempre como parâmetro (`%s`).
TABELA = sql.Identifier(Feicao._meta.db_table)


@dataclass(frozen=True)
class Cobertura:
    estado: str
    motivo: str = ''
    detalhe: dict = field(default_factory=dict)
    erro_grave: bool = False
    transitorio: bool = False  # falha do ambiente (GEOS): a execução não é reaproveitada (ver `catalogo.regras`)


def _nao_verificado(motivo, transitorio=False):
    return Cobertura(NAO_VERIFICADO, motivo, transitorio=transitorio)


def _versao_de_texto(texto):
    """'3.15.1-CAPI-1.21.2' -> (3, 15). None se não der para ler."""
    casa = re.match(r'(\d+)\.(\d+)', texto or '')
    return (int(casa[1]), int(casa[2])) if casa else None


def versao_geos():
    with connection.cursor() as consulta:
        consulta.execute('SELECT postgis_geos_version()')
        return _versao_de_texto(consulta.fetchone()[0])


def _geometrias_invalidas(ids):
    with connection.cursor() as consulta:
        consulta.execute(
            sql.SQL('SELECT count(*) FROM {tabela} WHERE id = ANY(%s) AND NOT ST_IsValid(geometria)').format(tabela=TABELA),
            [ids],
        )
        return consulta.fetchone()[0]


def _geometrias_nao_poligonais(ids):
    """Quantas feições de `ids` não são polígono ou multipolígono (linha, ponto, coleção)."""
    with connection.cursor() as consulta:
        consulta.execute(
            sql.SQL('SELECT count(*) FROM {tabela} WHERE id = ANY(%s) AND ST_GeometryType(geometria) NOT IN (%s, %s)')
            .format(tabela=TABELA),
            [ids, 'ST_Polygon', 'ST_MultiPolygon'],
        )
        return consulta.fetchone()[0]


def _bordas_invalidas(ids):
    """Feições da soma com borda inválida pela janela de ST_CoverageInvalidEdges (sem tolerância: buracos aceitos)."""
    with connection.cursor() as consulta:
        consulta.execute(
            sql.SQL('SELECT count(*) FROM (SELECT ST_CoverageInvalidEdges(geometria, 0) OVER () AS bordas FROM {tabela} '
                    'WHERE id = ANY(%s)) t WHERE t.bordas IS NOT NULL').format(tabela=TABELA),
            [ids],
        )
        return consulta.fetchone()[0]


def pares_sobrepostos(feicoes, declaradas, limite):
    """Pares (a, b), a < b, de feições de classes diferentes que se cruzam e cujo par de classes não está declarado (R17).

    `feicoes`: pares (id, classe), sem classe nula. `declaradas`: conjunto de pares de classes (menor, maior). A elegibilidade
    (classes diferentes, não declarado) é filtrada no banco, antes do `LIMIT`: pares da mesma classe não consomem o teto
    (CodeRabbit R2). Devolve `(pares, estourou)`; com mais de `limite` pares elegíveis, para em `limite + 1` e `estourou` é
    True, e quem chama trata como não verificado (nunca lista parcial). Junção com o índice espacial (`&&`)."""
    if len(feicoes) < 2:
        return [], False
    ids = [i for i, _ in feicoes]
    classes = [c for _, c in feicoes]
    lo = [min(a, b) for a, b in declaradas]
    hi = [max(a, b) for a, b in declaradas]
    with connection.cursor() as consulta:
        consulta.execute(
            sql.SQL(
                'SELECT a.id, b.id FROM unnest(%s::bigint[], %s::bigint[]) AS fa(id, cls) '
                'JOIN {tabela} a ON a.id = fa.id '
                'JOIN unnest(%s::bigint[], %s::bigint[]) AS fb(id, cls) ON fb.id > fa.id '
                'JOIN {tabela} b ON b.id = fb.id AND a.geometria && b.geometria '
                "AND ST_Relate(a.geometria, b.geometria, 'T********') "
                'WHERE fa.cls <> fb.cls '
                'AND NOT EXISTS (SELECT 1 FROM unnest(%s::bigint[], %s::bigint[]) d(lo, hi) '
                '  WHERE d.lo = LEAST(fa.cls, fb.cls) AND d.hi = GREATEST(fa.cls, fb.cls)) '
                'ORDER BY a.id, b.id LIMIT %s'
            ).format(tabela=TABELA),
            [ids, classes, ids, classes, lo, hi, limite + 1],
        )
        pares = consulta.fetchall()
    return pares[:limite], len(pares) > limite


def isentos_por_par_declarado(feicoes, declaradas):
    """Ids das feições que se cruzam com outra de classe diferente e par de classes declarado (R17). Só essas são isentas da
    checagem de aresta (CodeRabbit R1): o resto da soma continua verificado. Uma consulta por feição, com `EXISTS`: para na
    primeira correspondência, sem listar todos os pares (CodeRabbit R19)."""
    if len(feicoes) < 2 or not declaradas:
        return []
    ids = [i for i, _ in feicoes]
    classes = [c for _, c in feicoes]
    lo = [min(a, b) for a, b in declaradas]
    hi = [max(a, b) for a, b in declaradas]
    with connection.cursor() as consulta:
        consulta.execute(
            sql.SQL(
                'SELECT a.id FROM unnest(%s::bigint[], %s::bigint[]) AS fa(id, cls) '
                'JOIN {tabela} a ON a.id = fa.id '
                'WHERE EXISTS (SELECT 1 FROM unnest(%s::bigint[], %s::bigint[]) AS fb(id, cls) '
                '  JOIN {tabela} b ON b.id = fb.id '
                '  WHERE fb.id <> fa.id AND fb.cls <> fa.cls AND a.geometria && b.geometria '
                "  AND ST_Relate(a.geometria, b.geometria, 'T********') "
                '  AND EXISTS (SELECT 1 FROM unnest(%s::bigint[], %s::bigint[]) d(lo, hi) '
                '    WHERE d.lo = LEAST(fa.cls, fb.cls) AND d.hi = GREATEST(fa.cls, fb.cls)))'
            ).format(tabela=TABELA),
            [ids, classes, ids, classes, lo, hi],
        )
        return [linha[0] for linha in consulta.fetchall()]


def algum_toca(ids_a, ids_b):
    """True se alguma feição de `ids_a` encosta ou cruza alguma de `ids_b` (`ST_Intersects`, com índice)."""
    if not ids_a or not ids_b:
        return False
    with connection.cursor() as consulta:
        consulta.execute(
            sql.SQL('SELECT 1 FROM {tabela} a JOIN {tabela} b ON b.id = ANY(%s) AND b.id <> a.id '
                    'AND a.geometria && b.geometria AND ST_Intersects(a.geometria, b.geometria) '
                    'WHERE a.id = ANY(%s) LIMIT 1').format(tabela=TABELA),
            [ids_b, ids_a],
        )
        return consulta.fetchone() is not None


def _lacuna_e_excesso(ids_alvo, ids_soma, sobreposicao_permitida):
    """Áreas em m² (geography, WGS84): (alvo sem cobertura, cobertura fora do alvo).

    Com sobreposição permitida (par declarado, R17, decisão 24), a soma é a união (`ST_Union`): classe sobreposta conta
    o chão uma vez. `ST_CoverageUnion` exige polígonos sem sobreposição (medido: TopologyException), por isso não serve aqui.
    """
    uniao = sql.SQL('ST_Union' if sobreposicao_permitida else 'ST_CoverageUnion')  # só duas funções fixas, nunca entrada
    with connection.cursor() as consulta:
        consulta.execute(
            sql.SQL('SELECT COALESCE(ST_Area(ST_Difference(alvo.g, cob.g)::geography), 0), '
                    'COALESCE(ST_Area(ST_Difference(cob.g, alvo.g)::geography), 0) '
                    'FROM (SELECT ST_Union(geometria) AS g FROM {tabela} WHERE id = ANY(%s)) alvo, '
                    '(SELECT {uniao}(geometria) AS g FROM {tabela} WHERE id = ANY(%s)) cob').format(tabela=TABELA, uniao=uniao),
            [ids_alvo, ids_soma],
        )
        return consulta.fetchone()


def verificar_cobertura(ids_alvo, ids_soma, tolerancia, sobreposicao_permitida=False, ids_isentos=()):
    """Cobertura do alvo pela soma. `tolerancia` é área em m² (a unidade de `_comparar_areas`); distância, se houver, em metros.

    `sobreposicao_permitida`: a soma tem par declarado de sobreposição (R17). O motor já recusou sobreposição indevida antes
    de chamar esta função (`catalogo.regras._cobertura`); aqui a área é a união, sem a checagem de bordas.
    shortcut: com sobreposição permitida, aresta não casada entre classes não é acusada (a área é a união), até haver
    conferência de borda que aceite sobreposição declarada.
    """
    if tolerancia is None:
        return _nao_verificado('tolerância não definida pela empresa')
    geos = versao_geos()
    if geos is None:
        return _nao_verificado('versão do GEOS ilegível', transitorio=True)
    if geos < GEOS_MINIMO_BORDAS:
        return _nao_verificado(f'GEOS {geos[0]}.{geos[1]} < 3.12: ST_CoverageInvalidEdges indisponível', transitorio=True)
    if _geometrias_invalidas(ids_alvo + ids_soma):
        return Cobertura(NAO_ATENDIDO, 'geometria inválida: cobertura não calculada', erro_grave=True)
    # Linha ou ponto: as funções de cobertura do PostGIS dão erro de banco; não verificado, nunca atendido.
    if _geometrias_nao_poligonais(ids_alvo + ids_soma):
        return _nao_verificado('geometria não poligonal: cobertura não calculada')
    # Aresta: checada em toda a soma, menos as feições isentas do par declarado (`ids_isentos`, CodeRabbit R1). Sem par
    # declarado, `ids_isentos` é vazio e a checagem é a de antes.
    isentos = set(ids_isentos)
    verificaveis = [i for i in ids_soma if i not in isentos]
    if verificaveis:
        bordas = _bordas_invalidas(verificaveis)
        if bordas:
            # Medido (2026-12-09, PostGIS 3.7.0 / GEOS 3.15.1): ST_CoverageUnion sobre polígonos sobrepostos dá
            # "TopologyException: side location conflict", então sem par declarado a sobreposição é alerta, sem área.
            return Cobertura(NAO_ATENDIDO, f'sobreposição ou aresta não casada entre classes ({bordas})',
                             {'bordas_invalidas': bordas})
    lacuna, excesso = _lacuna_e_excesso(ids_alvo, ids_soma, sobreposicao_permitida)
    detalhe = {'lacuna_m2': f'{lacuna:.2f}', 'excesso_m2': f'{excesso:.2f}', 'bordas_invalidas': 0}
    motivos = []
    if lacuna > float(tolerancia):
        motivos.append('lacuna no perímetro')
    if excesso > float(tolerancia):
        motivos.append('excesso fora do perímetro')
    if motivos:
        return Cobertura(NAO_ATENDIDO, '; '.join(motivos), detalhe)
    return Cobertura(ATENDIDO, detalhe=detalhe)
