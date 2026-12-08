"""Carga da migração 0016 (spec 016, decisão de 2026-12-08): ação `gerenciar_categoria_dado` e `Geral` nas empresas que já
existiam. As funções de `RunPython` rodam sobre o registro real de apps, duas vezes, sem duplicar. Dado sintético.
"""

import importlib

import pytest
from django.apps import apps as registro

from permissao.models import CargoPermissao, CategoriaDado, Permissao
from territorio.models import Empresa

pytestmark = pytest.mark.django_db

migracao = importlib.import_module('permissao.migrations.0016_categoria_dado_fabrica')


def test_carga_da_acao_liga_so_ao_administrador_e_roda_duas_vezes(cenario):
    # Estado anterior à 0016: nenhum cargo tem a ação. Sem tirar o vínculo antes, a carga seria um no-op e o teste não provaria nada.
    CargoPermissao.objects.filter(permissao_id='gerenciar_categoria_dado').delete()
    assert not CargoPermissao.objects.filter(permissao_id='gerenciar_categoria_dado').exists()
    migracao.carregar_gerenciar_categoria_dado(registro, None)
    assert CargoPermissao.objects.filter(permissao_id='gerenciar_categoria_dado', cargo=cenario.cargos_x['administrador']).exists()
    ligados = set(CargoPermissao.objects.filter(permissao_id='gerenciar_categoria_dado').values_list('cargo__base', flat=True))
    assert ligados == {'administrador'}  # Curador e Técnico não ganham a ação (Alcance: Administrador)
    quantos = CargoPermissao.objects.filter(permissao_id='gerenciar_categoria_dado').count()
    migracao.carregar_gerenciar_categoria_dado(registro, None)
    assert CargoPermissao.objects.filter(permissao_id='gerenciar_categoria_dado').count() == quantos  # roda de novo sem duplicar
    assert Permissao.objects.filter(codigo='gerenciar_categoria_dado', delegavel=True).count() == 1


def test_carga_da_geral_cria_em_empresa_existente_sem_categoria(cenario):
    assert not CategoriaDado.objects.filter(empresa=cenario.x).exists()
    migracao.carregar_categorias_de_fabrica(registro, None)
    migracao.carregar_categorias_de_fabrica(registro, None)
    assert list(CategoriaDado.objects.filter(empresa=cenario.x).values_list('nome', flat=True)) == ['Geral']
    assert CategoriaDado.objects.filter(empresa=cenario.y, nome='Geral').exists()


def test_carga_da_geral_nao_mexe_em_categoria_ja_existente(cenario):
    CategoriaDado.objects.create(empresa=cenario.x, nome='Geral')
    migracao.carregar_categorias_de_fabrica(registro, None)
    assert CategoriaDado.objects.filter(empresa=cenario.x, nome='Geral').count() == 1


def test_empresas_do_banco_estao_todas_cobertas(cenario):
    migracao.carregar_categorias_de_fabrica(registro, None)
    assert all(CategoriaDado.objects.filter(empresa=empresa, nome='Geral').exists() for empresa in Empresa.objects.all())
