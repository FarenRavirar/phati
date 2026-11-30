"""Regra única de alcance das camadas (spec 012, R23; 008 R11): a API, o contador e a tabela leem `catalogo/alcance.py`."""

from uuid import uuid4

import pytest
from django.contrib.gis.geos import GEOSGeometry

from catalogo.alcance import alcance_de_feicoes, camada_visivel, camadas_visiveis, filtro_de_alcance
from catalogo.models import Camada, Estudo, Feicao, Tema, VersaoCamada

pytestmark = pytest.mark.django_db

QUADRADO = GEOSGeometry('POLYGON((-48.40 -10.80,-48.30 -10.80,-48.30 -10.60,-48.40 -10.60,-48.40 -10.80))', srid=4674)


def _camada(fazenda, enviou, nos=()):
    """Camada sintética com uma versão; cada item de `nos` põe uma feição nela (`None`: feição da fazenda, sem nó)."""
    sufixo = uuid4().hex
    tema = Tema.objects.create(empresa=fazenda.empresa, nome=f'Tema {sufixo}')
    estudo = Estudo.objects.create(empresa=fazenda.empresa, fazenda=fazenda, tema=tema, nome=f'Estudo {sufixo}')
    camada = Camada.objects.create(estudo=estudo, empresa=fazenda.empresa, fazenda=fazenda, nome=f'Camada {sufixo}')
    versao = VersaoCamada.objects.create(
        camada=camada, empresa=fazenda.empresa, fazenda=fazenda, numero=1, sistema_original='EPSG:4674',
        origem='Levantamento sintetico', hash_original='a' * 64, caminho_original='x.bin', enviada_por=enviou,
    )
    for no in nos:
        Feicao.objects.create(versao=versao, empresa=fazenda.empresa, fazenda=fazenda, geometria=QUADRADO, sub_area=no, valores={})
    return camada


def _leitor_de(fabrica_pessoa, conceder_direto, cenario, no):
    pessoa = fabrica_pessoa(f'Leitor de {no.nome}')
    conceder_direto(pessoa, cenario.cargos_x['usuario'], no)
    return pessoa


def test_alcance_de_quem_ve_a_fazenda_inteira_e_none(cenario, fabrica_pessoa, conceder_direto):
    admin = fabrica_pessoa('Admin')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    assert alcance_de_feicoes(admin, cenario.f1) is None  # None: todas as feições, sem filtro


def test_alcance_de_no_inclui_os_descendentes_e_nao_o_irmao(cenario, fabrica_pessoa, conceder_direto):
    g1_somente = _leitor_de(fabrica_pessoa, conceder_direto, cenario, cenario.g1)
    alcance = alcance_de_feicoes(g1_somente, cenario.f1)
    assert alcance is not None  # sem `ver` na fazenda inteira, o alcance é a lista dos nós
    assert set(alcance) == {cenario.g1.pk, cenario.t1.pk}  # T1 é filho de G1
    assert cenario.g2.pk not in alcance  # negativo: a irmã não entra


def test_alcance_de_quem_nao_tem_nenhum_no_e_lista_vazia(cenario, fabrica_pessoa):
    assert alcance_de_feicoes(fabrica_pessoa('Sem nada'), cenario.f1) == []


def test_filtro_de_alcance_none_le_tudo_e_lista_so_os_nos(cenario, fabrica_pessoa, conceder_direto):
    camada = _camada(cenario.f1, fabrica_pessoa('Enviou'), nos=(cenario.g2, cenario.t1, None))
    feicoes = Feicao.objects.filter(versao__camada=camada)
    assert feicoes.filter(filtro_de_alcance(None)).count() == 3  # sem filtro: inclusive a da fazenda (nó None)
    so_t1 = filtro_de_alcance([cenario.t1.pk])
    assert [f.sub_area_id for f in feicoes.filter(so_t1)] == [cenario.t1.pk]  # negativo: G2 e a da fazenda ficam de fora


def test_camadas_visiveis_de_quem_ve_a_fazenda_inteira_sao_todas(cenario, fabrica_pessoa, conceder_direto):
    admin = fabrica_pessoa('Admin')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    primeira = _camada(cenario.f1, admin)  # sem feição nenhuma: continua visível para quem vê a fazenda inteira
    segunda = _camada(cenario.f1, admin, nos=(cenario.g2,))
    assert set(camadas_visiveis(admin, cenario.f1)) == {primeira, segunda}


def test_camadas_visiveis_so_as_com_feicao_no_alcance(cenario, fabrica_pessoa, conceder_direto):
    enviou = fabrica_pessoa('Enviou')
    t1 = _leitor_de(fabrica_pessoa, conceder_direto, cenario, cenario.t1)
    so_g2 = _camada(cenario.f1, enviou, nos=(cenario.g2,))
    da_fazenda = _camada(cenario.f1, enviou, nos=(None,))
    no_t1 = _camada(cenario.f1, enviou, nos=(cenario.t1, cenario.g2))
    visiveis = set(camadas_visiveis(t1, cenario.f1))
    assert visiveis == {no_t1}  # negativo: a da G2 e a da fazenda inteira não existem para quem só vê o T1
    assert so_g2 not in visiveis
    assert da_fazenda not in visiveis


def test_camadas_visiveis_de_pessoa_sem_no_e_vazio(cenario, fabrica_pessoa):
    enviou = fabrica_pessoa('Enviou')
    _camada(cenario.f1, enviou, nos=(cenario.g1,))
    assert not camadas_visiveis(fabrica_pessoa('Sem nada'), cenario.f1).exists()  # negativo: nada alcançado, nada listado


def test_camada_visivel_so_com_feicao_alcancada(cenario, fabrica_pessoa, conceder_direto):
    enviou = fabrica_pessoa('Enviou')
    t1 = _leitor_de(fabrica_pessoa, conceder_direto, cenario, cenario.t1)
    no_t1 = _camada(cenario.f1, enviou, nos=(cenario.t1,))
    so_g2 = _camada(cenario.f1, enviou, nos=(cenario.g2,))
    assert camada_visivel(t1, no_t1) is True
    assert camada_visivel(t1, so_g2) is False  # negativo: a API responde 404 igual ao de camada inexistente (R11)


def test_camada_visivel_de_pessoa_sem_nenhum_no_e_falsa(cenario, fabrica_pessoa):
    enviou = fabrica_pessoa('Enviou')
    camada = _camada(cenario.f1, enviou, nos=(cenario.g1,))
    assert camada_visivel(fabrica_pessoa('Sem nada'), camada) is False
