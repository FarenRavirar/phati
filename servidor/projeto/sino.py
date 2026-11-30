"""Sino do topo (spec 012, R32, Q14): fragmento HTML com os convites recebidos e as camadas aguardando publicação da pessoa.

Não marca nada como lido e não tem selo de contagem. Os convites são os de `permissao.convite.convites_da_pessoa` (aceitar e
recusar ficam no Início); as camadas são as de `catalogo.pendencias.pendencias_da_pessoa`, a mesma função do contador do menu.
"""

from django.shortcuts import render
from django.urls import reverse
from django.views.decorators.http import require_GET

from catalogo.pendencias import pendencias_da_pessoa
from permissao import convite
from projeto.camadas_paginas import linhas_de_pendencia
from projeto.paginas_autenticadas import PROPRIA_PESSOA, exige_acao, exige_entrada

# Limite de camadas no sino: dez. Decisão do mantenedor (2026-11-30); a spec 012 não fixa o número. O restante fica em "Ver todas".
LIMITE_DE_PENDENCIAS = 10


@require_GET
@exige_entrada
@exige_acao(PROPRIA_PESSOA)
def sino(requisicao):
    pessoa = requisicao.user
    convites = convite.convites_da_pessoa(pessoa)
    # shortcut: `pendencias_da_pessoa` traz todas e o corte de dez é em Python; cortar no banco se a lista de pendências crescer.
    pendencias = linhas_de_pendencia(pendencias_da_pessoa(pessoa)[:LIMITE_DE_PENDENCIAS])
    contexto = {
        'convites': convites, 'pendencias': pendencias,
        'url_inicio': reverse('inicio'), 'url_camadas': reverse('camadas_pendencias'),
    }
    return render(requisicao, 'sino.html', contexto)


setattr(sino, 'dados_da_web', True)  # entra na matriz de cobertura: o fragmento é dado (R21)
