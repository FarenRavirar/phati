"""Consulta `revisoes_com_datas_divergentes` (spec 017, R22): executa o SQL do arquivo que o script da homologação usa.

O arquivo `scripts/consultas/revisoes_com_datas_divergentes.sql` é lido aqui e pelo script (`scripts/consulta-homologacao.sh`),
sem cópia. Dado sintético: pessoas, empresas e fazendas do `cenario` e revisões criadas pelo ORM.
"""

import itertools
from pathlib import Path

import pytest
from django.db import connection
from django.utils import timezone

from catalogo.models import Camada, Estudo, ItemRevisao, RevisaoEstudo, Tema, VersaoCamada
from catalogo.testes.suporte_revisao import pessoa_sintetica

RAIZ = Path(__file__).resolve().parents[3]
CONSULTA = RAIZ / 'scripts' / 'consultas' / 'revisoes_com_datas_divergentes.sql'
CHAVES = ('revisoes_total', 'revisoes_divergentes', 'vigentes_total', 'vigentes_divergentes')
_sequencia = itertools.count(1)

JAN = '2024-01-01'
FEV = '2024-02-01'
MAR = '2024-03-01'
JUN = '2024-06-01'
ANO_SEGUINTE = '2025-01-01'


def _contagens():
    """Executa o SQL do arquivo, como o script faz depois do BEGIN READ ONLY, e devolve as quatro contagens."""
    with connection.cursor() as cursor:
        cursor.execute(CONSULTA.read_text(encoding='utf-8'))
        linhas = [linha for (linha,) in cursor.fetchall()]
    return {chave: int(valor) for chave, valor in (linha.split('|') for linha in linhas)}


def _revisao(estudo, numero, estado, pessoa):
    campos = {}
    if estado != 'em_analise':
        campos = {'decidida_por': pessoa, 'decidida_em': timezone.now(), 'justificativa': 'Decisão sintética',
                  'resumo_mudanca': 'Resumo sintético'}
    if estado == 'substituida':
        campos['substituida_em'] = timezone.now()
    return RevisaoEstudo.objects.create(
        empresa=estudo.empresa, fazenda=estudo.fazenda, estudo=estudo, numero=numero, estado=estado,
        criada_por=pessoa, **campos,
    )


def _item(revisao, data_referencia, pessoa):
    estudo = revisao.estudo
    n = next(_sequencia)
    camada = Camada.objects.create(estudo=estudo, empresa=estudo.empresa, fazenda=estudo.fazenda, nome=f'Camada sintética {n}')
    versao = VersaoCamada.objects.create(
        camada=camada, empresa=estudo.empresa, fazenda=estudo.fazenda, numero=1, sistema_original='EPSG:4674',
        origem='Levantamento sintético', hash_original='a' * 64, caminho_original='originais/x.bin',
        enviada_por=pessoa, data_referencia=data_referencia,
    )
    return ItemRevisao.objects.create(
        revisao=revisao, camada=camada, versao=versao, estudo=estudo, empresa=estudo.empresa, fazenda=estudo.fazenda,
        coluna_no='', coluna_cultura='', limite=False,
    )


@pytest.fixture
def estudo(cenario):
    tema = Tema.objects.create(empresa=cenario.x, nome=f'Tema sintético {next(_sequencia)}')
    return Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tema, nome=f'Estudo sintético {next(_sequencia)}')


def test_banco_sem_revisao_devolve_zeros(db):
    assert RevisaoEstudo.objects.count() == 0
    assert _contagens() == {chave: 0 for chave in CHAVES}


def test_revisao_sem_itens_conta_no_total_e_nao_diverge(estudo):
    _revisao(estudo, 1, 'em_analise', pessoa_sintetica())
    assert _contagens() == {'revisoes_total': 1, 'revisoes_divergentes': 0, 'vigentes_total': 0, 'vigentes_divergentes': 0}


# (estado da revisão, datas de referência das versões, divergente?, vigente divergente?)
CASOS = [
    ('vigente', [JAN, FEV], True, True),
    ('vigente', [JAN, JAN], False, False),
    ('vigente', [None, JAN], True, True),
    ('em_analise', [MAR, None], True, False),
    ('em_analise', [None, None], False, False),
    ('em_analise', [JAN], False, False),
    ('substituida', [JAN, JUN], True, False),
]


@pytest.mark.parametrize('estado,datas,divergente,vigente_divergente', CASOS)
def test_contagem_por_estado_e_datas(estudo, estado, datas, divergente, vigente_divergente):
    pessoa = pessoa_sintetica()
    revisao = _revisao(estudo, 1, estado, pessoa)
    for data in datas:
        _item(revisao, data, pessoa)
    assert _contagens() == {
        'revisoes_total': 1,
        'revisoes_divergentes': int(divergente),
        'vigentes_total': int(estado == 'vigente'),
        'vigentes_divergentes': int(vigente_divergente),
    }


def test_item_de_outra_revisao_nao_conta(estudo):
    pessoa = pessoa_sintetica()
    antiga = _revisao(estudo, 1, 'substituida', pessoa)
    _item(antiga, JAN, pessoa)
    _item(antiga, JUN, pessoa)
    atual = _revisao(estudo, 2, 'vigente', pessoa)
    _item(atual, ANO_SEGUINTE, pessoa)
    assert _contagens() == {'revisoes_total': 2, 'revisoes_divergentes': 1, 'vigentes_total': 1, 'vigentes_divergentes': 0}
