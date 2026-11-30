"""Busca do topo (spec 012, R33, Q15): fragmento HTML com fazendas, sub-áreas e pessoas que a pessoa já pode ver.

Fazenda e sub-área vêm de `territorio.listagem.buscar_fazendas_e_areas` (alcance D121, sem arquivadas). Pessoa vem por nome,
nunca por CPF, pelo mesmo filtro `_da_empresa` da lista de Pessoas, em cada empresa em que a pessoa tem uma ação de pessoas.
"""

from urllib.parse import urlencode

from django.shortcuts import render
from django.urls import reverse
from django.views.decorators.http import require_GET

from permissao.pode import com_permissao
from projeto.escopo import alcance_na_empresa
from projeto.paginas_autenticadas import PROPRIA_PESSOA, exige_acao, exige_entrada
from projeto.painel import ACOES_DE_PESSOAS
from projeto.pessoas_paginas import _da_empresa
from territorio.listagem import _texto_da_busca, buscar_fazendas_e_areas, empresas_autorizadas

# Limite de resultados por grupo: cinco. Decisão do mantenedor (2026-11-30); a spec 012 só exige um limite (R33).
LIMITE_POR_GRUPO = 5


def _pessoas(pessoa, texto, limite):
    """Pessoas cujo nome contém `texto`, nas empresas em que `pessoa` tem uma ação de pessoas, até `limite`. O filtro é o da
    lista de Pessoas (`_da_empresa`), então quem busca só acha quem já aparece para ela. Para na primeira que completa o limite.
    """
    achadas = []
    # Mesmo contexto de `pessoas_paginas._contexto`: a lista e a busca abrem a RLS com as mesmas ações.
    with com_permissao(pessoa, *ACOES_DE_PESSOAS, 'ver'):
        # shortcut: um laço por empresa, cada um com uma consulta de pessoas; subir para uma consulta única se a lista de empresas crescer.
        for empresa in empresas_autorizadas(pessoa):
            if len(achadas) >= limite:
                break
            if not alcance_na_empresa(pessoa, empresa, ACOES_DE_PESSOAS):
                continue
            consulta = _da_empresa(pessoa, empresa).filter(nome__unaccent__icontains=texto).order_by('nome', 'pk')
            achadas += [(empresa, achada) for achada in consulta[:limite - len(achadas)]]
    return achadas


def buscar(pessoa, texto):
    """Resultados por grupo, cada um até `LIMITE_POR_GRUPO`. `texto` já limpo; vazio devolve listas vazias sem consultar."""
    if not texto:
        return {'fazendas': [], 'areas': [], 'pessoas': []}
    fazendas, areas = buscar_fazendas_e_areas(pessoa, texto, LIMITE_POR_GRUPO)
    return {
        'fazendas': [
            {'nome': fazenda.nome, 'detalhe': fazenda.empresa.nome,
             'url': reverse('fazenda', kwargs={'empresa_id': fazenda.empresa_id, 'fazenda_id': fazenda.pk})}
            for fazenda in fazendas
        ],
        'areas': [
            {'nome': area.nome, 'detalhe': area.fazenda.nome,
             'url': reverse('sub_area', kwargs={'empresa_id': area.fazenda.empresa_id, 'fazenda_id': area.fazenda_id, 'sub_area_id': area.pk})}
            for area in areas
        ],
        'pessoas': [
            {'nome': achada.nome, 'detalhe': empresa.nome,
             'url': f"{reverse('pessoas', kwargs={'empresa_id': empresa.pk})}?{urlencode({'pessoa': achada.pk})}"}
            for empresa, achada in _pessoas(pessoa, texto, LIMITE_POR_GRUPO)
        ],
    }


@require_GET
@exige_entrada
@exige_acao(PROPRIA_PESSOA)
def busca(requisicao):
    """Fragmento da busca do topo para `?q=`. Sem texto (depois de limpo) não consulta e devolve o fragmento vazio."""
    texto = _texto_da_busca(requisicao.GET.get('q', ''))
    if not texto:
        return render(requisicao, 'busca.html', {'consultou': False})
    return render(requisicao, 'busca.html', {'consultou': True, **buscar(requisicao.user, texto)})


setattr(busca, 'dados_da_web', True)  # entra na matriz de cobertura: o fragmento é dado (R21)
