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


def _nao_verificado(motivo):
    return Cobertura(NAO_VERIFICADO, motivo)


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


def _bordas_invalidas(ids):
    """Feições da soma com borda inválida pela janela de ST_CoverageInvalidEdges (sem tolerância: buracos aceitos)."""
    with connection.cursor() as consulta:
        consulta.execute(
            sql.SQL('SELECT count(*) FROM (SELECT ST_CoverageInvalidEdges(geometria, 0) OVER () AS bordas FROM {tabela} '
                    'WHERE id = ANY(%s)) t WHERE t.bordas IS NOT NULL').format(tabela=TABELA),
            [ids],
        )
        return consulta.fetchone()[0]


def pares_sobrepostos(ids):
    """Pares (a, b), a < b, de feições de `ids` cujas áreas se cruzam (interiores). Junção com o índice espacial (`&&`)."""
    if not ids:
        return []
    with connection.cursor() as consulta:
        consulta.execute(
            sql.SQL('SELECT a.id, b.id FROM {tabela} a JOIN {tabela} b ON a.id < b.id AND a.geometria && b.geometria '
                    "AND ST_Relate(a.geometria, b.geometria, 'T********') "
                    'WHERE a.id = ANY(%s) AND b.id = ANY(%s)').format(tabela=TABELA),
            [ids, ids],
        )
        return consulta.fetchall()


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


def verificar_cobertura(ids_alvo, ids_soma, tolerancia, sobreposicao_permitida=False):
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
        return _nao_verificado('versão do GEOS ilegível')
    if geos < GEOS_MINIMO_BORDAS:
        return _nao_verificado(f'GEOS {geos[0]}.{geos[1]} < 3.12: ST_CoverageInvalidEdges indisponível')
    if _geometrias_invalidas(ids_alvo + ids_soma):
        return Cobertura(NAO_ATENDIDO, 'geometria inválida: cobertura não calculada', erro_grave=True)
    if not sobreposicao_permitida:
        bordas = _bordas_invalidas(ids_soma)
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
