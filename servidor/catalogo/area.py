"""Área e cultura da fazenda a partir da revisão vigente (spec 015, R13, R14).

A área é geodésica: `ST_Area(ST_Union(geometria)::geography)` em m², dividida por 10 000 (hectare), sobre o item
`limite=True` da revisão vigente de estudo não arquivado. O lote usa uma consulta agregada por fazenda, sem carregar
geometria no Python (E18, A33). A cultura vem dos valores distintos da coluna marcada no item que é a divisão, só se o
atributo continua visível (R14). Dado ausente é `None` ("Sem dados"/"Sem informação"), nunca zero.

Quem só tem `ver` num nó não recebe a área da fazenda inteira (R13): o acesso é conferido por `tem_acesso_integral`,
a mesma regra da listagem. O SRID das geometrias é SIRGAS 2000 (4674), geográfico: o cast para `geography` calcula a
área no esferoide, em metros quadrados.
"""

from dataclasses import dataclass
from datetime import date

from django.db import connection
from django.utils.formats import number_format

from catalogo.alcance import tem_acesso_integral
from catalogo.atributos import lidos_no, valor_oficial_json
from catalogo.models import ESTADO_VIGENTE, Feicao, ItemRevisao
from permissao.pode import com_permissao, escopos_da_acao, pode

METODO_AREA = 'ST_Area sobre geografia, depois da união das feições'


@dataclass(frozen=True)
class Area:
    """Área em hectare, com a fonte e a data de referência da versão que a produziu; o método é o mesmo sempre."""

    valor: float
    fonte: str
    data: date | None
    metodo: str = METODO_AREA

    @property
    def formatada(self) -> str:
        """Área em hectare no padrão pt-BR (vírgula decimal e ponto de milhar), como o Início."""
        return number_format(self.valor, decimal_pos=1, force_grouping=True)


@dataclass(frozen=True)
class Cultura:
    """Valores distintos da coluna de cultura, em ordem alfabética, com fonte e data de referência."""

    valores: tuple[str, ...]
    fonte: str
    data: date | None


def _fonte(item):
    return f'{item.camada.nome} · revisão {item.revisao.numero}'


def _item_vigente(fazenda_id, *, divisao=False):
    """Item da revisão vigente de estudo não arquivado: `limite=True` ou o item que é a divisão (coluna do nó)."""
    consulta = ItemRevisao.objects.filter(
        fazenda_id=fazenda_id, revisao__estado=ESTADO_VIGENTE, revisao__estudo__arquivada_em__isnull=True,
    ).select_related('camada', 'revisao', 'versao').order_by('pk')
    if divisao:
        consulta = consulta.exclude(coluna_no='')
    else:
        consulta = consulta.filter(limite=True)
    return consulta.first()


def _areas_por_versao(versao_ids):
    """{id da versão: hectares} em uma consulta agregada, com a união antes da área para não somar sobreposição (A33)."""
    if not versao_ids:
        return {}
    with connection.cursor() as consulta:
        consulta.execute(
            'SELECT f.versao_id, ST_Area(ST_Union(f.geometria)::geography) '
            'FROM catalogo_feicao f WHERE f.versao_id = ANY(%s) GROUP BY f.versao_id',
            [[int(versao_id) for versao_id in versao_ids]],
        )
        return {versao_id: area_m2 / 10_000 for versao_id, area_m2 in consulta.fetchall() if area_m2 is not None}


def areas_das_fazendas(pessoa, fazendas):
    """{id da fazenda: `Area`} das fazendas em que a pessoa vê a fazenda inteira e há limite vigente.

    Uma consulta de itens e outra agregada de área, qualquer que seja o número de fazendas (A33). Sem limite vigente,
    ou sem acesso à fazenda inteira, a fazenda não aparece no dicionário ("Sem dados"), nunca em zero.
    """
    fazendas = list(fazendas)
    if not fazendas:
        return {}
    with com_permissao(pessoa, 'ver'):
        escopos = escopos_da_acao(pessoa, 'ver')
        integrais = [fazenda.pk for fazenda in fazendas if tem_acesso_integral(escopos, fazenda)]
        if not integrais:
            return {}
        itens = {}
        consulta = ItemRevisao.objects.filter(
            fazenda_id__in=integrais, limite=True, revisao__estado=ESTADO_VIGENTE,
            revisao__estudo__arquivada_em__isnull=True,
        ).select_related('camada', 'revisao', 'versao').order_by('fazenda_id', 'pk')
        for item in consulta:
            itens.setdefault(item.fazenda_id, item)
        areas = _areas_por_versao([item.versao_id for item in itens.values()])
        return {
            fazenda_id: Area(valor=areas[item.versao_id], fonte=_fonte(item), data=item.versao.data_referencia)
            for fazenda_id, item in itens.items()
            if item.versao_id in areas
        }


def area_da_fazenda(pessoa, fazenda):
    """Área (ha) do limite vigente da fazenda; `None` sem limite ou sem `ver` na fazenda inteira (R13)."""
    return areas_das_fazendas(pessoa, [fazenda]).get(fazenda.pk)


def item_do_limite_vigente(pessoa, fazenda):
    """Item que é o limite vigente da fazenda, para a exportação da ficha (R16); `None` sem `ver` ou sem limite.

    Usa a mesma consulta de `area_da_fazenda` (`_item_vigente`): o estudo pode ser outro, e o link aponta para o estudo
    do próprio item, que é o que a rota de exportação resolve.
    """
    with com_permissao(pessoa, 'ver'):
        if not pode(pessoa, 'ver', fazenda):
            return None
        return _item_vigente(fazenda.pk)


def _area_do_item(item, sub_area):
    """Área (ha) das feições do nó na versão do item da divisão vigente; `None` sem feição no nó."""
    with connection.cursor() as consulta:
        consulta.execute(
            'SELECT ST_Area(ST_Union(f.geometria)::geography) '
            'FROM catalogo_feicao f WHERE f.versao_id = %s AND f.sub_area_id = %s',
            [item.versao_id, sub_area.pk],
        )
        linha = consulta.fetchone()
    if linha is None or linha[0] is None:
        return None
    return Area(valor=linha[0] / 10_000, fonte=_fonte(item), data=item.versao.data_referencia)


def _texto_do_valor(valor):
    """Valor de cultura como texto; nulo, vazio, booleano e objeto não são cultura. Zero é valor real, nunca ausente."""
    if valor is None or isinstance(valor, bool):
        return ''
    if isinstance(valor, str):
        return valor.strip()
    if isinstance(valor, int | float):
        return str(valor)
    return ''


def _cultura_do_item(pessoa, item, sub_area):
    """Cultura do nó na versão do item da divisão vigente; `None` sem coluna, coluna oculta, coluna restrita que a pessoa
    não lê (017 R34, `_cultura_do_item` é a saída de cultura) ou nenhum valor (R14)."""
    if not item.coluna_cultura:
        return None
    # Recorte por nó, não `atributos_visiveis` (união dos nós): a união deixa sair cultura do nó com valor de outro nó em que a
    # pessoa não lê a coluna (017 R34, PR 149). Medido: teste de cultura do outro nó falha com a união.
    if item.coluna_cultura not in lidos_no(pessoa, item.versao, sub_area):
        return None
    valores = set()
    # Cultura do valor oficial (último validado, ou o importado): mesma expressão do filtro e da lista (achado 2).
    culturas = Feicao.objects.filter(versao_id=item.versao_id, sub_area_id=sub_area.pk).annotate(
        _cultura=valor_oficial_json(item.coluna_cultura)).values_list('_cultura', flat=True)
    for valor in culturas:
        texto = _texto_do_valor(valor)
        if texto:
            valores.add(texto)
    if not valores:
        return None
    return Cultura(valores=tuple(sorted(valores)), fonte=_fonte(item), data=item.versao.data_referencia)


def resolver_divisao(pessoa, sub_area):
    """Área, cultura e item da divisão vigente do nó, resolvendo o item uma vez (R13, R14); `(None, None, None)` sem
    acesso ou sem divisão.

    A ficha da área usa o item devolvido para os atalhos de histórico e exportação do estudo da divisão, sem uma segunda
    leitura do item vigente (que poderia cair em outra revisão sob aprovação concorrente).
    """
    with com_permissao(pessoa, 'ver'):
        if not pode(pessoa, 'ver', sub_area):
            return None, None, None
        item = _item_vigente(sub_area.fazenda_id, divisao=True)
        if item is None:
            return None, None, None
        return _area_do_item(item, sub_area), _cultura_do_item(pessoa, item, sub_area), item


def medidas_da_sub_area(pessoa, sub_area):
    """Área e cultura do nó resolvendo a divisão vigente uma vez (R13, R14); `(None, None)` sem acesso ou sem divisão."""
    area, cultura, _ = resolver_divisao(pessoa, sub_area)
    return area, cultura


def area_da_sub_area(pessoa, sub_area):
    """Área (ha) da feição do nó na divisão vigente; `None` sem divisão vigente, sem feição no nó ou sem `ver` no nó."""
    return medidas_da_sub_area(pessoa, sub_area)[0]


def cultura_da_sub_area(pessoa, sub_area):
    """Cultura do nó na divisão vigente, com fonte e data; `None` sem coluna marcada, coluna oculta ou nenhum valor (R14)."""
    return medidas_da_sub_area(pessoa, sub_area)[1]


def fonte_e_data(area=None, cultura=None):
    """Fonte e data de referência da divisão vigente, da área ou da cultura (as duas vêm da mesma versão)."""
    medida = area or cultura
    if medida is None:
        return None, None
    return medida.fonte, medida.data
