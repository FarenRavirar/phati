"""Migração `permissao/0015`: carga da ação `ver_revisao_em_analise` (015 T1.4, R18, A22)."""

from importlib import import_module

import pytest
from django.apps import apps

from permissao.models import Cargo, CargoPermissao, Permissao

pytestmark = pytest.mark.django_db

migracao = import_module('permissao.migrations.0015_ver_revisao_em_analise')
CODIGO = 'ver_revisao_em_analise'


def _tem(cargo):
    return CargoPermissao.objects.filter(cargo=cargo, permissao_id=CODIGO).exists()


def _antes_da_carga():
    CargoPermissao.objects.filter(permissao_id=CODIGO).delete()
    Permissao.objects.filter(codigo=CODIGO).delete()


def test_carga_liga_a_acao_aos_cargos_de_base_administrador_e_curador(cenario):
    _antes_da_carga()
    migracao.carregar_ver_revisao_em_analise(apps, None)
    assert Permissao.objects.get(codigo=CODIGO).delegavel is True
    assert _tem(cenario.cargos_x['administrador'])
    assert _tem(cenario.cargos_x['curador'])
    assert not _tem(cenario.cargos_x['tecnico'])
    assert not _tem(cenario.cargos_x['usuario'])


def test_carga_alcanca_cargo_personalizado_que_ja_tem_uma_das_tres_acoes(cenario):
    publica = Cargo.objects.create(empresa=cenario.x, nome='Publica', base='tecnico')
    CargoPermissao.objects.create(cargo=publica, permissao_id='publicar_camada')
    confere = Cargo.objects.create(empresa=cenario.x, nome='Confere', base='tecnico')
    CargoPermissao.objects.create(cargo=confere, permissao_id='conferir_revisao_enviada')
    torna = Cargo.objects.create(empresa=cenario.x, nome='Torna', base='curador')
    CargoPermissao.objects.create(cargo=torna, permissao_id='tornar_revisao_vigente')
    sem_as_tres = Cargo.objects.create(empresa=cenario.x, nome='Sem as três', base='curador')
    CargoPermissao.objects.create(cargo=sem_as_tres, permissao_id='ver')
    _antes_da_carga()
    CargoPermissao.objects.filter(cargo=publica, permissao_id=CODIGO).delete()
    CargoPermissao.objects.filter(cargo=confere, permissao_id=CODIGO).delete()
    CargoPermissao.objects.filter(cargo=torna, permissao_id=CODIGO).delete()
    migracao.carregar_ver_revisao_em_analise(apps, None)
    assert _tem(publica)
    assert _tem(confere)
    assert _tem(torna)
    assert not _tem(sem_as_tres)


def test_carga_refeita_nao_falha_nem_duplica(cenario):
    _antes_da_carga()
    migracao.carregar_ver_revisao_em_analise(apps, None)
    migracao.carregar_ver_revisao_em_analise(apps, None)
    # Duas empresas: Administrador e Curador de base de cada uma.
    assert CargoPermissao.objects.filter(permissao_id=CODIGO).count() == 4
