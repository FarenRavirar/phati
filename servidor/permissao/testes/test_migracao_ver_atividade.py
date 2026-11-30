"""Migração `permissao/0013`: carga da ação `ver_atividade` (012 T8.2, R34, Q20), no molde da 0012."""

from importlib import import_module

import pytest
from django.apps import apps

from permissao.models import Cargo, CargoPermissao, Permissao

pytestmark = pytest.mark.django_db

migracao = import_module('permissao.migrations.0013_ver_atividade')


def _tem(cargo):
    return CargoPermissao.objects.filter(cargo=cargo, permissao_id='ver_atividade').exists()


def _antes_da_carga():
    # Sem a Permissao, a carga só testaria a ligação: a ação precisa nascer dentro do teste, como na migração.
    CargoPermissao.objects.filter(permissao_id='ver_atividade').delete()
    Permissao.objects.filter(codigo='ver_atividade').delete()


def test_carga_liga_a_acao_so_aos_cargos_base_administrador_e_curador(cenario):
    _antes_da_carga()
    migracao.carregar_ver_atividade(apps, None)
    assert Permissao.objects.get(codigo='ver_atividade').delegavel is False
    assert _tem(cenario.cargos_x['administrador'])
    assert _tem(cenario.cargos_x['curador'])
    assert not _tem(cenario.cargos_x['tecnico'])
    assert not _tem(cenario.cargos_x['usuario'])


def test_carga_alcanca_administrador_personalizado_e_nao_o_curador_personalizado(cenario):
    administrador_extra = Cargo.objects.create(empresa=cenario.x, nome='Admin extra', base='administrador')
    curador_extra = Cargo.objects.create(empresa=cenario.x, nome='Curador extra', base='curador')
    _antes_da_carga()
    migracao.carregar_ver_atividade(apps, None)
    assert _tem(administrador_extra)  # por base, como `exportar_dados`
    assert not _tem(curador_extra)  # curador só pela marca `de_base`, nunca pelo nome ou pela base


def test_carga_refeita_nao_falha(cenario):
    _antes_da_carga()
    migracao.carregar_ver_atividade(apps, None)
    migracao.carregar_ver_atividade(apps, None)
    # O cenário tem duas empresas: Administrador e Curador de cada uma, sem linha duplicada.
    assert CargoPermissao.objects.filter(permissao_id='ver_atividade').count() == 4
