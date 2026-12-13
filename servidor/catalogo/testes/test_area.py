"""Área, área da sub-área e cultura da revisão vigente (spec 015, R13, R14; A10, A33).

Caminho feliz e infeliz: sem limite vigente é "Sem dados" (nunca zero), limite só em análise e estudo arquivado não
contam, quem só tem nó não recebe a área da fazenda, sobreposição não conta duas vezes e a área é geodésica no SRID
4674. Cultura: valores distintos alfabéticos, coluna oculta e ausência de valor não aparecem. Dado sintético.
"""

from datetime import date
from uuid import uuid4

import pytest
from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.utils import timezone

from catalogo import atributos
from catalogo.area import area_da_fazenda, area_da_sub_area, areas_das_fazendas, cultura_da_sub_area
from catalogo.models import AtributoVersao, Estudo
from catalogo.testes.suporte_area import QUADRADO, atributo, feicao, item, nova_camada, revisao
from territorio.models import Fazenda

pytestmark = pytest.mark.django_db


def _admin(cenario, fabrica_pessoa, conceder_direto):
    admin = fabrica_pessoa('Admin da area')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    return admin


def _com_limite(fazenda, pessoa, *, estado='vigente', limite=True, coluna_no='', coluna_cultura='', data_referencia=None):
    estudo, camada, versao = nova_camada(fazenda, pessoa, data_referencia=data_referencia)
    revisao_ = revisao(estudo, pessoa, estado=estado)
    item(revisao_, camada, versao, limite=limite, coluna_no=coluna_no, coluna_cultura=coluna_cultura)
    return estudo, camada, versao, revisao_


def test_sem_limite_vigente_a_area_e_sem_dados_nunca_zero(cenario, fabrica_pessoa, conceder_direto):
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    estudo, camada, versao = nova_camada(cenario.f1, admin)
    revisao_ = revisao(estudo, admin)
    item(revisao_, camada, versao, coluna_no='NOME')  # divisão, mas não limite
    feicao(versao, sub_area=cenario.t1)

    assert area_da_fazenda(admin, cenario.f1) is None
    assert areas_das_fazendas(admin, [cenario.f1]) == {}


def test_limite_so_em_analise_nao_conta(cenario, fabrica_pessoa, conceder_direto):
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    estudo, camada, versao, _ = _com_limite(cenario.f1, admin, estado='em_analise')
    feicao(versao)

    assert area_da_fazenda(admin, cenario.f1) is None


def test_estudo_arquivado_nao_conta_na_area(cenario, fabrica_pessoa, conceder_direto):
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    estudo, camada, versao, _ = _com_limite(cenario.f1, admin)
    feicao(versao)
    Estudo.objects.filter(pk=estudo.pk).update(arquivada_em=timezone.now(), arquivada_por=admin, arquivamento=uuid4())

    assert area_da_fazenda(admin, cenario.f1) is None


def test_area_geodesica_em_hectare_no_srid_4674(cenario, fabrica_pessoa, conceder_direto):
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    _, _, versao, _ = _com_limite(cenario.f1, admin, data_referencia=date(2026, 1, 15))
    feicao(versao, geometria=QUADRADO)

    medida = area_da_fazenda(admin, cenario.f1)

    assert medida is not None
    # 0,1° x 0,2° em SIRGAS 2000 fica na casa de 24 mil hectares; em graus quadrados seria 0,02 (não é área).
    assert 20_000 < medida.valor < 30_000
    assert medida.data == date(2026, 1, 15)
    assert 'revisão 1' in medida.fonte


def test_sobreposicao_conta_uma_vez_com_union(cenario, fabrica_pessoa, conceder_direto):
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    _, _, versao, _ = _com_limite(cenario.f1, admin)
    feicao(versao, geometria=QUADRADO)
    uma = area_da_fazenda(admin, cenario.f1)
    feicao(versao, geometria=QUADRADO)  # mesma geometria de novo: a união não soma duas vezes
    duas = area_da_fazenda(admin, cenario.f1)

    assert uma is not None
    assert duas is not None
    assert duas.valor == pytest.approx(uma.valor)


def test_quem_so_tem_no_nao_recebe_a_area_da_fazenda(cenario, fabrica_pessoa, conceder_direto):
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    _, _, versao, _ = _com_limite(cenario.f1, admin)
    feicao(versao, sub_area=cenario.t1)
    so_no = fabrica_pessoa('So no')
    conceder_direto(so_no, cenario.cargos_x['usuario'], cenario.t1)

    assert area_da_fazenda(admin, cenario.f1) is not None
    assert area_da_fazenda(so_no, cenario.f1) is None


def test_area_da_sub_area_vem_da_divisao_vigente(cenario, fabrica_pessoa, conceder_direto):
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    _, _, versao, _ = _com_limite(cenario.f1, admin, limite=False, coluna_no='NOME')
    feicao(versao, sub_area=cenario.t1)
    feicao(versao, sub_area=cenario.g2)

    medida = area_da_sub_area(admin, cenario.t1)

    assert medida is not None
    # Mesmo QUADRADO do limite: 0,1° x 0,2° em SIRGAS 2000 fica na casa de 24 mil hectares.
    assert 20_000 < medida.valor < 30_000
    assert area_da_sub_area(admin, cenario.g1) is None  # nó sem feição da divisão


def test_cultura_traz_valores_distintos_em_ordem_alfabetica(cenario, fabrica_pessoa, conceder_direto):
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    estudo, camada, versao = nova_camada(cenario.f1, admin)
    atributo(versao, 'CULTURA')
    feicao(versao, sub_area=cenario.t1, valores={'CULTURA': 'Soja'})
    feicao(versao, sub_area=cenario.t1, valores={'CULTURA': 'Milho'})
    feicao(versao, sub_area=cenario.t1, valores={'CULTURA': 'Soja'})
    feicao(versao, sub_area=cenario.t1, valores={})
    revisao_ = revisao(estudo, admin)
    item(revisao_, camada, versao, coluna_no='NOME', coluna_cultura='CULTURA')

    cultura = cultura_da_sub_area(admin, cenario.t1)

    assert cultura is not None
    assert cultura.valores == ('Milho', 'Soja')
    assert 'revisão 1' in cultura.fonte


def test_cultura_da_sub_area_mostra_o_validado_e_sem_validado_fica_o_importado(cenario, fabrica_pessoa, conceder_direto):
    """Achado 3 da PR 172: importado Soja; validado Milho sai na cultura. Sem validado, o importado (fallback)."""
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    tecnico = fabrica_pessoa('Técnica de cultura validada')
    conceder_direto(tecnico, cenario.cargos_x['tecnico'], cenario.x)
    estudo, camada, versao = nova_camada(cenario.f1, admin)
    atributo(versao, 'CULTURA')
    AtributoVersao.objects.filter(versao=versao, nome='CULTURA').update(tipo='texto')  # a proposta exige tipo definido
    cultivo = feicao(versao, sub_area=cenario.t1, valores={'CULTURA': 'Soja'})
    revisao_ = revisao(estudo, admin)
    item(revisao_, camada, versao, coluna_no='NOME', coluna_cultura='CULTURA')
    antes = cultura_da_sub_area(admin, cenario.t1)
    assert antes is not None
    assert antes.valores == ('Soja',)  # sem validado: o importado
    proposta = atributos.propor_valor(tecnico, cultivo.pk, 'CULTURA', 'Milho')
    atributos.decidir_proposta(admin, proposta.pk, aceitar=True)
    depois = cultura_da_sub_area(admin, cenario.t1)
    assert depois is not None
    assert depois.valores == ('Milho',)  # com validado: o oficial, não o importado


def test_cultura_oculta_e_sem_informacao(cenario, fabrica_pessoa, conceder_direto):
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    estudo, camada, versao = nova_camada(cenario.f1, admin)
    atributo(versao, 'CULTURA', visivel=False)
    feicao(versao, sub_area=cenario.t1, valores={'CULTURA': 'Soja'})
    revisao_ = revisao(estudo, admin)
    item(revisao_, camada, versao, coluna_no='NOME', coluna_cultura='CULTURA')

    assert cultura_da_sub_area(admin, cenario.t1) is None


def test_cultura_sem_coluna_marcada_e_sem_informacao(cenario, fabrica_pessoa, conceder_direto):
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    estudo, camada, versao = nova_camada(cenario.f1, admin)
    feicao(versao, sub_area=cenario.t1, valores={'CULTURA': 'Soja'})
    revisao_ = revisao(estudo, admin)
    item(revisao_, camada, versao, coluna_no='NOME')

    assert cultura_da_sub_area(admin, cenario.t1) is None


def test_cultura_zero_e_valor_real_e_ausente_nao_vira_zero(cenario, fabrica_pessoa, conceder_direto):
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    estudo, camada, versao = nova_camada(cenario.f1, admin)
    atributo(versao, 'CULTURA')
    feicao(versao, sub_area=cenario.t1, valores={'CULTURA': 0})
    feicao(versao, sub_area=cenario.t1, valores={'CULTURA': 'Soja'})
    revisao_ = revisao(estudo, admin)
    item(revisao_, camada, versao, coluna_no='NOME', coluna_cultura='CULTURA')

    cultura = cultura_da_sub_area(admin, cenario.t1)

    assert cultura is not None
    assert cultura.valores == ('0', 'Soja')


def test_cultura_sem_nenhum_valor_e_sem_informacao(cenario, fabrica_pessoa, conceder_direto):
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    estudo, camada, versao = nova_camada(cenario.f1, admin)
    atributo(versao, 'CULTURA')
    feicao(versao, sub_area=cenario.t1, valores={})
    revisao_ = revisao(estudo, admin)
    item(revisao_, camada, versao, coluna_no='NOME', coluna_cultura='CULTURA')

    assert cultura_da_sub_area(admin, cenario.t1) is None


def test_consultas_da_area_nao_crescem_com_o_numero_de_fazendas(cenario, fabrica_pessoa, conceder_direto):
    # A33: o lote de áreas faz o mesmo número de consultas com 1 ou 11 fazendas com limite vigente.
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    _, _, versao, _ = _com_limite(cenario.f1, admin)
    feicao(versao, geometria=QUADRADO)
    areas_das_fazendas(admin, [cenario.f1])  # aquece a memória de permissão
    with CaptureQueriesContext(connection) as pequena:
        areas_das_fazendas(admin, [cenario.f1])
    lote = [cenario.f1]
    for numero in range(10):
        fazenda = Fazenda.objects.create(empresa=cenario.x, nome=f'Area {numero:02d}')
        _, _, versao, _ = _com_limite(fazenda, admin)
        feicao(versao, geometria=QUADRADO)
        lote.append(fazenda)
    with CaptureQueriesContext(connection) as grande:
        medidas = areas_das_fazendas(admin, lote)
    assert len(medidas) == 11
    assert len(grande.captured_queries) == len(pequena.captured_queries)


def test_lote_sem_limite_em_algumas_fazendas_deixa_so_as_que_tem(cenario, fabrica_pessoa, conceder_direto):
    # Infeliz: a fazenda sem limite vigente fica de fora do lote ("Sem dados"), sem zero no lugar.
    admin = _admin(cenario, fabrica_pessoa, conceder_direto)
    _, _, versao, _ = _com_limite(cenario.f1, admin)
    feicao(versao, geometria=QUADRADO)
    medidas = areas_das_fazendas(admin, [cenario.f1, cenario.f2])
    assert set(medidas) == {cenario.f1.pk}
