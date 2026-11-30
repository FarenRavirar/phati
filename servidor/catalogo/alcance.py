"""Alcance de leitura das camadas (spec 012, R23; 008 R11): a única regra de quais camadas e feições a pessoa lê.

Usada pela API do catálogo (acesso à camada e filtro das feições), pelo contador da aba Camadas e pela tabela da aba.
Antes havia duas cópias (`catalogo.api` e `territorio.listagem`) que divergiam em detalhe; não existe mais a segunda.
"""

from django.db.models import Q

from catalogo.models import Camada
from permissao.pode import pode
from territorio.models import SubArea


def alcance_de_feicoes(pessoa, fazenda):
    """`None`: todas as feições (`ver` na fazenda). Senão, os ids dos nós em que `pode(ver)` vale (descendentes incluídos
    pela regra de `pode`); lista vazia: nenhuma. Feição da fazenda (nó None) só com `ver` na fazenda.
    Nó arquivado entra: `ver` é ação de leitura e vale em escopo arquivado (003 R11, `ACOES_DE_LEITURA`)."""
    if pode(pessoa, 'ver', fazenda):
        return None
    nos = SubArea.objects.filter(fazenda=fazenda).order_by('pk')
    return [no.pk for no in nos if pode(pessoa, 'ver', no)]


def filtro_de_alcance(alcance):
    """Filtro de `Feicao` que a pessoa lê: nenhum para `None` (todas), senão só as feições dos nós do alcance."""
    return Q() if alcance is None else Q(sub_area_id__in=alcance)


def camadas_visiveis(pessoa, fazenda):
    """Camadas da fazenda que a pessoa vê: todas com `ver` na fazenda inteira; as demais, só as que têm alguma feição no
    alcance. Sem nó alcançado, consulta vazia (a camada não existe para ela, R11)."""
    alcance = alcance_de_feicoes(pessoa, fazenda)
    consulta = Camada.objects.filter(fazenda_id=fazenda.pk)
    if alcance is None:
        return consulta
    return consulta.filter(versoes__feicoes__sub_area_id__in=alcance).distinct()


def camada_visivel(pessoa, camada):
    """Se a `camada` entra em `camadas_visiveis` da pessoa. Uma consulta de existência."""
    return camadas_visiveis(pessoa, camada.fazenda).filter(pk=camada.pk).exists()
