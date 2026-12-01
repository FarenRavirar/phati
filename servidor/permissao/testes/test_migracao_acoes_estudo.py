"""Migração `permissao/0014` (spec 014 T1.4, R9): ações `criar_estudo` e `gerenciar_tipo_estudo`, no molde da 0013."""

from importlib import import_module

import pytest
from django.apps import apps

from permissao.cargos_base import criar_cargos_base
from permissao.models import Cargo, CargoPermissao, Permissao
from permissao.pode import pode
from territorio.models import Empresa

pytestmark = pytest.mark.django_db

migracao = import_module('permissao.migrations.0014_acoes_estudo')
ACOES_NOVAS = ('criar_estudo', 'gerenciar_tipo_estudo')
BASES_SEM_A_ACAO = ('curador', 'tecnico', 'usuario')


def _tem(cargo, codigo):
    return CargoPermissao.objects.filter(cargo=cargo, permissao_id=codigo).exists()


def _antes_da_carga():
    # Sem a Permissao, a carga só testaria a ligação: as ações nascem dentro do teste, como na migração.
    CargoPermissao.objects.filter(permissao_id__in=ACOES_NOVAS).delete()
    Permissao.objects.filter(codigo__in=ACOES_NOVAS).delete()


def test_carga_cria_as_acoes_como_delegaveis(cenario):
    _antes_da_carga()
    migracao.carregar_acoes_estudo(apps, None)
    assert set(Permissao.objects.filter(codigo__in=ACOES_NOVAS).values_list('delegavel', flat=True)) == {True}
    assert Permissao.objects.filter(codigo__in=ACOES_NOVAS).count() == len(ACOES_NOVAS)


@pytest.mark.parametrize('codigo', ACOES_NOVAS)
def test_carga_liga_a_acao_so_ao_administrador_de_base(cenario, codigo):
    _antes_da_carga()
    migracao.carregar_acoes_estudo(apps, None)
    for cargos in (cenario.cargos_x, cenario.cargos_y):
        assert _tem(cargos['administrador'], codigo)
        assert not any(_tem(cargos[base], codigo) for base in BASES_SEM_A_ACAO)


def test_carga_alcanca_administrador_personalizado_por_base(cenario):
    administrador_extra = Cargo.objects.create(empresa=cenario.x, nome='Admin extra', base='administrador')
    _antes_da_carga()
    migracao.carregar_acoes_estudo(apps, None)
    for codigo in ACOES_NOVAS:
        assert _tem(administrador_extra, codigo)  # por base, nunca pelo nome


def test_empresa_criada_depois_leva_as_acoes_so_no_administrador(cenario):
    cargos = criar_cargos_base(Empresa.objects.create(nome='Empresa Z'))
    for codigo in ACOES_NOVAS:
        assert _tem(cargos['administrador'], codigo)
        assert not any(_tem(cargos[base], codigo) for base in BASES_SEM_A_ACAO)


def test_carga_refeita_nao_duplica(cenario):
    _antes_da_carga()
    migracao.carregar_acoes_estudo(apps, None)
    migracao.carregar_acoes_estudo(apps, None)
    administradores = Cargo.objects.filter(base='administrador').count()
    for codigo in ACOES_NOVAS:
        assert Permissao.objects.filter(codigo=codigo).count() == 1
        assert CargoPermissao.objects.filter(permissao_id=codigo).count() == administradores


@pytest.mark.parametrize(('codigo', 'alvo'), [('gerenciar_tipo_estudo', 'x'), ('criar_estudo', 'f1')])
def test_administrador_de_base_pode_e_os_outros_cargos_de_base_nao(cenario, fabrica_pessoa, conceder_direto, codigo, alvo):
    alvo = getattr(cenario, alvo)
    admin = fabrica_pessoa('Administrador de X')
    conceder_direto(admin, cenario.cargos_x['administrador'], cenario.x)
    assert pode(admin, codigo, alvo) is True
    assert pode(admin, codigo) is False  # sem alvo, nenhuma ação de escopo é concedida
    for base in BASES_SEM_A_ACAO:
        pessoa = fabrica_pessoa(f'{base} de X')
        conceder_direto(pessoa, cenario.cargos_x[base], cenario.x)
        assert pode(pessoa, codigo, alvo) is False


@pytest.mark.parametrize(('codigo', 'alvo'), [('gerenciar_tipo_estudo', 'x'), ('criar_estudo', 'f1')])
def test_administrador_de_outra_empresa_nao_pode(cenario, fabrica_pessoa, conceder_direto, codigo, alvo):
    admin_y = fabrica_pessoa('Administrador de Y')
    conceder_direto(admin_y, cenario.cargos_y['administrador'], cenario.y)
    assert pode(admin_y, codigo, getattr(cenario, alvo)) is False
