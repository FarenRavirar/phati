"""Histórico do estudo (spec 015, R11): o que mudou entre a revisão e a precedente.

`o_que_mudou` compara com `precedente` — a vigente gravada na abertura da revisão (R1) —, nunca com `base`, que pode ser
outra revisão. Cada camada entra como acrescentada, retirada, trocada (com os dois números de versão) ou mantida, com a
contagem de feições que a pessoa lê (filtro de alcance). A lista de revisões é paginada pelo mesmo `ITENS_POR_PAGINA`
da listagem (E22) e lê a classe consultável (`revisoes_consultaveis`), que já aplica a permissão de R9.
"""

from dataclasses import dataclass

from django.core.exceptions import PermissionDenied
from django.core.paginator import Paginator
from django.db.models import Count

from catalogo.alcance import alcance_de_feicoes, filtro_de_alcance, revisoes_consultaveis
from catalogo.models import Feicao, ItemRevisao
from permissao.pode import com_permissao
from territorio.listagem import ITENS_POR_PAGINA
from territorio.models import Fazenda

ACRESCENTADA = 'acrescentada'
RETIRADA = 'retirada'
TROCADA = 'trocada'
MANTIDA = 'mantida'


@dataclass(frozen=True)
class Mudanca:
    """Uma camada no "o que mudou": versões e contagem de feições de cada lado, quando existem."""

    camada: str
    situacao: str
    versao_anterior: int | None
    versao_atual: int | None
    feicoes_anterior: int | None
    feicoes_atual: int | None


def _itens(revisao, alcance):
    """Itens da revisão que a pessoa alcança: a mesma regra de `camadas_visiveis` (`catalogo/alcance.py`).

    Com `ver` só em sub-área, a camada cuja versão não tem feição no alcance não aparece nem pelo nome (R9, R11).
    """
    if revisao is None:
        return {}
    itens = ItemRevisao.objects.filter(revisao=revisao).select_related('camada', 'versao')
    if alcance is not None:
        itens = itens.filter(versao__feicoes__sub_area_id__in=alcance).distinct()
    return {item.camada_id: item for item in itens}


def _contagem(versao_ids, alcance):
    """{id da versão: feições que a pessoa lê} em uma consulta, sem consulta por camada."""
    if not versao_ids:
        return {}
    return dict(
        Feicao.objects.filter(versao_id__in=versao_ids).filter(filtro_de_alcance(alcance))
        .order_by().values('versao_id').annotate(n=Count('pk')).values_list('versao_id', 'n')
    )


def _situacao(anterior, atual):
    if anterior is None:
        return ACRESCENTADA
    if atual is None:
        return RETIRADA
    if anterior.versao_id != atual.versao_id:
        return TROCADA
    return MANTIDA


def _validar_precedente(atual, precedente):
    if (atual.precedente_id or None) != (precedente.pk if precedente is not None else None):
        raise ValueError('precedente diferente da revisão gravada na abertura')


def _numero_da_versao(item):
    return item.versao.numero if item is not None else None


def _feicoes_da_versao(item, contagem):
    return contagem.get(item.versao_id, 0) if item is not None else None


def _mudanca_de_camada(anterior, novo, contagem):
    referencia = novo or anterior
    assert referencia is not None  # a chave veio de um dos dois dicionários
    return Mudanca(
        camada=referencia.camada.nome,
        situacao=_situacao(anterior, novo),
        versao_anterior=_numero_da_versao(anterior),
        versao_atual=_numero_da_versao(novo),
        feicoes_anterior=_feicoes_da_versao(anterior, contagem),
        feicoes_atual=_feicoes_da_versao(novo, contagem),
    )


def o_que_mudou(atual, precedente, pessoa):
    """Lista de `Mudanca`, uma por camada da união das duas revisões, em ordem de nome (R11, A14, A16).

    `precedente` precisa ser a revisão gravada em `atual.precedente` (R1) e as duas precisam ser consultáveis pela
    pessoa (`revisoes_consultaveis`, R9); qualquer outra leitura é recusada.
    """
    _validar_precedente(atual, precedente)
    with com_permissao(pessoa, 'ver'):
        fazenda = Fazenda(pk=atual.fazenda_id, empresa_id=atual.empresa_id)
        consultaveis = revisoes_consultaveis(pessoa, fazenda)
        if not consultaveis.filter(pk=atual.pk).exists():
            raise PermissionDenied
        if precedente is not None and not consultaveis.filter(pk=precedente.pk).exists():
            raise PermissionDenied
        alcance = alcance_de_feicoes(pessoa, fazenda)
        itens_atual = _itens(atual, alcance)
        itens_anterior = _itens(precedente, alcance)
        contagem = _contagem(
            {item.versao_id for item in (*itens_atual.values(), *itens_anterior.values())}, alcance,
        )
        mudancas = [
            _mudanca_de_camada(itens_anterior.get(camada_id), itens_atual.get(camada_id), contagem)
            for camada_id in set(itens_atual) | set(itens_anterior)
        ]
        return sorted(mudancas, key=lambda mudanca: mudanca.camada)


def revisoes_do_estudo(pessoa, estudo, pagina=None):
    """Página de revisões consultáveis do estudo, da mais recente para a mais antiga (R11, E22)."""
    with com_permissao(pessoa, 'ver'):
        consulta = revisoes_consultaveis(pessoa, estudo.fazenda).filter(estudo_id=estudo.pk).order_by('-numero')
        resultado = Paginator(consulta, ITENS_POR_PAGINA).get_page(pagina)
        # Materializa a página ainda sob a RLS: a fatia é `QuerySet` preguiçoso e, lida fora do bloco, voltaria vazia.
        resultado.object_list = list(resultado.object_list)
        return resultado
