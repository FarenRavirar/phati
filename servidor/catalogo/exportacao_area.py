"""Exportação GeoJSON da divisão ou do limite vigente do estudo (spec 015, R16, R27; 012 Q13).

A resposta traz só as feições que a pessoa alcança, com os atributos visíveis e `fonte`/`data` em cada uma. Acima do
teto de feições da ingestão a exportação é recusada com mensagem. O evento `dados_exportados` leva só a quantidade e o
formato, nunca justificativa nem valor de atributo (R16). Sem `exportar_dados`, `PermissionDenied`; a rota traduz para
404 (D063).
"""

import json

from django.core.exceptions import PermissionDenied
from django.db import transaction

from catalogo.alcance import alcance_de_feicoes, filtro_de_alcance
from catalogo.ingestao import LIMITES_PADRAO
from catalogo.models import ESTADO_VIGENTE, AtributoVersao, Feicao, ItemRevisao
from comum.auditoria import auditar
from permissao.pode import com_permissao, pode

TIPOS = ('divisao', 'limite')


class RecusaExportacao(Exception):
    """Exportação recusada por regra; `erros` tem uma linha por problema, para a tela."""

    def __init__(self, erros):
        super().__init__('; '.join(erros))
        self.erros = list(erros)


def _item(estudo, tipo):
    """Item da revisão vigente do estudo: o que é a divisão (`coluna_no`) ou o limite (`limite=True`)."""
    consulta = ItemRevisao.objects.filter(
        revisao__estudo=estudo, revisao__estado=ESTADO_VIGENTE,
    ).select_related('camada', 'revisao', 'versao').order_by('pk')
    if tipo == 'limite':
        return consulta.filter(limite=True).first()
    return consulta.exclude(coluna_no='').first()


def _feature(feicao, visiveis, fonte, data):
    """Uma feição GeoJSON com os atributos visíveis; `fonte` e `data` não podem ser sobrescritos pelo arquivo."""
    valores = feicao.valores if isinstance(feicao.valores, dict) else {}
    atributos = {chave: valor for chave, valor in valores.items() if chave in visiveis}
    atributos['fonte'] = fonte
    atributos['data'] = data
    return {'type': 'Feature', 'geometry': json.loads(feicao.geometria.json), 'properties': atributos}


def exportar_area(pessoa, estudo, tipo, limites=LIMITES_PADRAO):
    """`FeatureCollection` da divisão ou do limite vigente do estudo, auditada com a quantidade exportada (R16).

    `estudo` arquivado não entra (R22). Acima de `limites.feicoes`, levanta `RecusaExportacao` antes de montar a resposta.
    """
    if tipo not in TIPOS:
        raise RecusaExportacao(['tipo de exportação desconhecido'])
    with transaction.atomic(), com_permissao(pessoa, 'exportar_dados'):
        if estudo.arquivada_em is not None or not pode(pessoa, 'exportar_dados', estudo.fazenda):
            raise PermissionDenied
        item = _item(estudo, tipo)
        if item is None:
            return {'type': 'FeatureCollection', 'features': []}
        versao = item.versao
        alcance = alcance_de_feicoes(pessoa, estudo.fazenda)
        feicoes = Feicao.objects.filter(versao=versao).filter(filtro_de_alcance(alcance)).order_by('pk')
        total = feicoes.count()
        if total > limites.feicoes:
            raise RecusaExportacao([f'exportação acima do limite de {limites.feicoes} feições'])
        visiveis = set(AtributoVersao.objects.filter(versao=versao, visivel=True).values_list('nome', flat=True))
        data = versao.data_referencia.isoformat() if versao.data_referencia else None
        features = [_feature(feicao, visiveis, versao.origem, data) for feicao in feicoes]
        if features:
            auditar('dados_exportados', pessoa, estudo, estudo.empresa_id,
                    {'quantidade': len(features), 'formato': 'geojson', 'tipo': tipo})
        return {'type': 'FeatureCollection', 'features': features}
