"""Suporte dos testes de área, cultura, exportação e histórico (spec 015, R11, R13, R14, R16).

Monta estudo, camada, versão, feição, revisão e item com as marcas que o banco exige, em dado sintético. Um módulo só
para os testes de leitura da vigência, no molde de `suporte_revisao.py`.
"""

from uuid import uuid4

from django.contrib.gis.geos import GEOSGeometry
from django.utils import timezone

from catalogo.models import AtributoVersao, Camada, Estudo, Feicao, ItemRevisao, RevisaoEstudo, Tema, VersaoCamada

QUADRADO = GEOSGeometry('POLYGON((-48.40 -10.80,-48.30 -10.80,-48.30 -10.60,-48.40 -10.60,-48.40 -10.80))', srid=4674)


def nova_camada(fazenda, pessoa, nome='Camada', data_referencia=None, estudo=None):
    """Estudo (novo, se `estudo` não vem) e camada nova (nome único por sufixo) com a versão 1; devolve
    `(estudo, camada, versao)`."""
    sufixo = uuid4().hex
    if estudo is None:
        tema = Tema.objects.create(empresa=fazenda.empresa, nome=f'Tema {sufixo}')
        estudo = Estudo.objects.create(empresa=fazenda.empresa, fazenda=fazenda, tema=tema, nome=f'Estudo {sufixo}')
    camada = Camada.objects.create(estudo=estudo, empresa=fazenda.empresa, fazenda=fazenda, nome=f'{nome} {sufixo}')
    versao = nova_versao(camada, pessoa, numero=1, data_referencia=data_referencia)
    return estudo, camada, versao


def nova_versao(camada, pessoa, numero=2, data_referencia=None):
    """Versão nova da `camada`, já ligada ao estudo (o código novo sempre grava `estudo`)."""
    return VersaoCamada.objects.create(
        camada=camada, empresa_id=camada.empresa_id, fazenda_id=camada.fazenda_id, numero=numero,
        sistema_original='EPSG:4674', origem='Levantamento sintetico', hash_original='a' * 64,
        caminho_original='x.bin', enviada_por=pessoa, estudo_id=camada.estudo_id, data_referencia=data_referencia,
    )


def feicao(versao, geometria=QUADRADO, sub_area=None, valores=None):
    return Feicao.objects.create(
        versao=versao, empresa_id=versao.empresa_id, fazenda_id=versao.fazenda_id, geometria=geometria,
        sub_area=sub_area, valores=valores or {},
    )


def atributo(versao, nome, visivel=True):
    return AtributoVersao.objects.create(
        versao=versao, empresa_id=versao.empresa_id, fazenda_id=versao.fazenda_id, nome=nome, visivel=visivel,
    )


def revisao(estudo, pessoa, numero=1, estado='vigente', precedente=None, base=None):
    """Revisão com os campos que o CHECK exige para o estado; `em_analise` nasce sem decisão."""
    campos: dict = {'resumo_mudanca': 'Resumo sintetico'}
    if estado in ('vigente', 'substituida', 'arquivada'):
        campos.update(decidida_por=pessoa, decidida_em=timezone.now(), justificativa='Aprovacao sintetica')
    if estado == 'substituida':
        campos['substituida_em'] = timezone.now()
    return RevisaoEstudo.objects.create(
        empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id, estudo=estudo, numero=numero, estado=estado,
        criada_por=pessoa, edicao=1, precedente=precedente, base=base, **campos,
    )


def item(revisao_, camada, versao, **marcas):
    return ItemRevisao.objects.create(
        revisao=revisao_, camada=camada, versao=versao, estudo_id=revisao_.estudo_id,
        empresa_id=revisao_.empresa_id, fazenda_id=revisao_.fazenda_id, **marcas,
    )
