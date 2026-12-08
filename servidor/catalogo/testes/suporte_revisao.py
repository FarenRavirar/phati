"""Suporte dos testes de leitura (spec 015, R1 e R9): põe uma camada numa revisão vigente, como a aprovação faz.

Desde a Fase 3 a leitura só enxerga camada com item numa revisão atual; a fixture que só cria `Camada` e `VersaoCamada`
já não aparece para ninguém. Este módulo é o único lugar que monta essa revisão nos testes de leitura.
"""

from itertools import count

from django.utils import timezone

from catalogo.models import ItemRevisao, RevisaoEstudo, VersaoCamada
from comum.sintetico import cpf_sintetico
from identidade.models import Pessoa

_sequencia = count(1)


def pessoa_sintetica():
    """Pessoa sintética para os campos de autoria da revisão (dado de teste, nunca de cliente)."""
    n = next(_sequencia)
    return Pessoa.objects.criar(nome=f'Pessoa sintética {n}', email='fulana@exemplo.test', cpf=cpf_sintetico(500_000 + n))


def na_revisao_vigente(camada, pessoa=None):
    """Põe a versão mais recente da `camada` num item da revisão vigente do estudo, criada se não houver (R1: uma vigente
    por estudo). O item herda a camada esperada da camada, como a primeira publicação. Devolve o item."""
    pessoa = pessoa or pessoa_sintetica()
    estudo = camada.estudo
    versao = VersaoCamada.objects.filter(camada=camada).order_by('-numero').first()
    revisao = RevisaoEstudo.objects.filter(estudo=estudo, estado='vigente').first()
    if revisao is None:
        numero = (RevisaoEstudo.objects.filter(estudo=estudo).order_by('-numero').values_list('numero', flat=True).first() or 0) + 1
        revisao = RevisaoEstudo.objects.create(
            empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id, estudo=estudo, numero=numero, estado='vigente',
            criada_por=pessoa, edicao=1, resumo_mudanca='Resumo sintético', decidida_por=pessoa, decidida_em=timezone.now(),
            justificativa='Aprovação sintética',
        )
    return ItemRevisao.objects.create(
        revisao=revisao, camada=camada, versao=versao, estudo=estudo, empresa_id=estudo.empresa_id, fazenda_id=estudo.fazenda_id,
        camada_esperada_id=camada.camada_esperada_id,
    )
