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
from catalogo.atributos import lidos_por_no, valores_oficiais
from catalogo.ingestao import LIMITES_PADRAO
from catalogo.models import ESTADO_VIGENTE, Estudo, Feicao, ItemRevisao
from comum.auditoria import auditar
from permissao.pode import com_permissao, pode

TIPOS = ('divisao', 'limite')
MENSAGEM_GENERICA = 'exportação recusada'
MENSAGENS_DA_RECUSA = {
    'tipo': 'tipo de exportação desconhecido',
    'teto': 'exportação acima do limite de feições',
}


class RecusaExportacao(Exception):
    """Exportação recusada por regra; `erros` tem uma linha por problema, para a tela."""

    def __init__(self, erros, codigo='recusada'):
        super().__init__('; '.join(erros))
        self.erros = list(erros)
        self.codigo = codigo


def mensagem_de_recusa(recusa):
    """Mensagem controlada para a resposta HTTP: só constantes do módulo, nunca o texto da exceção (CodeQL)."""
    return MENSAGENS_DA_RECUSA.get(recusa.codigo, MENSAGEM_GENERICA)


def _item(estudo, tipo):
    """Item da revisão vigente do estudo: o que é a divisão (`coluna_no`) ou o limite (`limite=True`)."""
    consulta = ItemRevisao.objects.filter(
        revisao__estudo=estudo, revisao__estado=ESTADO_VIGENTE,
    ).select_related('camada', 'revisao', 'versao').order_by('pk')
    if tipo == 'limite':
        return consulta.filter(limite=True).first()
    return consulta.exclude(coluna_no='').first()


def _feature(feicao, visiveis, fonte, data, oficiais=None):
    """Uma feição GeoJSON em WGS 84 (RFC 7946 §4), no molde da prévia de publicação (`catalogo/publicacao.py`).

    `fonte` e `data` não podem ser sobrescritos pelo arquivo. `oficiais`: {nome: valor} do último validado da feição, que
    vale sobre o importado (achado 2); sem validado, sai o importado.
    """
    valores = feicao.valores if isinstance(feicao.valores, dict) else {}
    valores = {**valores, **(oficiais or {})}
    atributos = {chave: valor for chave, valor in valores.items() if chave in visiveis}
    atributos['fonte'] = fonte
    atributos['data'] = data
    geometria = feicao.geometria.transform(4326, clone=True)
    return {'type': 'Feature', 'geometry': json.loads(geometria.json), 'properties': atributos}


def exportar_area(pessoa, estudo, tipo, limites=LIMITES_PADRAO):
    """`FeatureCollection` da divisão ou do limite vigente do estudo, auditada com a quantidade exportada (R16).

    `estudo` arquivado não entra (R22). Acima de `limites.feicoes`, levanta `RecusaExportacao` antes de montar a resposta.
    """
    with transaction.atomic(), com_permissao(pessoa, 'exportar_dados'):
        # Relê o estudo dentro da transação: o objeto recebido pode ter sido arquivado depois da leitura da rota (R22).
        estudo = Estudo.objects.select_for_update().filter(
            pk=estudo.pk, fazenda_id=estudo.fazenda_id, empresa_id=estudo.empresa_id,
        ).first()
        # A permissão vem antes do tipo: sem `exportar_dados` a resposta é sempre 404, nunca um 400 por parâmetro.
        if estudo is None or estudo.arquivada_em is not None or not pode(pessoa, 'exportar_dados', estudo.fazenda):
            raise PermissionDenied
        if tipo not in TIPOS:
            raise RecusaExportacao(['tipo de exportação desconhecido'], codigo='tipo')
        item = _item(estudo, tipo)
        features = []
        # Sem item vigente o arquivo sai vazio, mas continua exportação atendida: o mesmo ponto de auditoria abaixo o registra (R16).
        if item is not None:
            versao = item.versao
            alcance = alcance_de_feicoes(pessoa, estudo.fazenda)
            # Carrega no máximo o teto + 1: se vier mais, recusa sem trazer a versão inteira para a memória.
            feicoes = list(Feicao.objects.filter(versao=versao).filter(filtro_de_alcance(alcance)).order_by('pk')[:limites.feicoes + 1])
            if len(feicoes) > limites.feicoes:
                raise RecusaExportacao([f'exportação acima do limite de {limites.feicoes} feições'], codigo='teto')
            # 017 R34: coluna restrita que a pessoa não lê no nó da feição não sai na exportação, junto com a marca `visivel`.
            lidos = lidos_por_no(pessoa, versao)
            data = versao.data_referencia.isoformat() if versao.data_referencia else None
            # Valor oficial (achado 2): um validado por feição e atributo, em lote, só das feições exportadas (do alcance).
            oficiais = valores_oficiais(feicao_ids=[feicao.pk for feicao in feicoes])
            features = [_feature(feicao, lidos.get(feicao.sub_area_id, frozenset()), versao.origem, data,
                                 {nome: validado.valor for nome, validado in oficiais.get(feicao.pk, {}).items()})
                        for feicao in feicoes]
        # R16: exportação atendida audita sempre, inclusive com 0 feições.
        auditar('dados_exportados', pessoa, estudo, estudo.empresa_id,
                {'quantidade': len(features), 'formato': 'geojson', 'tipo': tipo})
        return {'type': 'FeatureCollection', 'features': features}
