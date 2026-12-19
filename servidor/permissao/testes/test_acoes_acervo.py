"""Ações novas do acervo (spec 017, T05.7; R43, R52; decisões 19, 27 e 28; A17). Dado sintético.

As seis ações são de dado (`Permissao`), não de lista de papel: o que decide é a concessão no cargo, pelo `pode()`.
Concedidas à base administrador; `ver_resultado_conferencia` também ao Curador de fábrica (P-B). Sem ação de erro grave
(C4 é checagem por base). A checagem por API (404 pela rota e pela URL direta) está em
`catalogo/testes/test_rotas_acervo_reservadas.py` (T05.7, decisão do mantenedor 2026-12-10).
"""

import importlib

import pytest
from django.apps import apps as apps_reais

from permissao.categorias_dado import NOME_CATEGORIA_PESSOAL
from permissao.models import Cargo, CargoPermissao, CategoriaDado, Permissao
from permissao.pode import pode

migracao = importlib.import_module('permissao.migrations.0017_acoes_acervo')
CODIGOS = [codigo for codigo, _descricao, _delegavel in migracao.ACOES]
SO_DO_ADMINISTRADOR = [codigo for codigo in CODIGOS if codigo != 'ver_resultado_conferencia']


def _permissoes_do_cargo(cargo):
    return set(CargoPermissao.objects.filter(cargo=cargo, permissao_id__in=CODIGOS).values_list('permissao_id', flat=True))


def test_catalogo_tem_as_seis_acoes_nao_delegaveis_e_nenhuma_excecao_de_erro_grave(db):
    assert set(Permissao.objects.filter(codigo__in=CODIGOS).values_list('codigo', flat=True)) == set(CODIGOS)
    assert Permissao.objects.filter(codigo__in=CODIGOS, delegavel=True).count() == 0
    assert not Permissao.objects.filter(codigo__startswith='aceitar_excecao').exists()


def test_administrador_recebe_as_seis_e_curador_de_fabrica_so_ver_resultado(cenario):
    assert _permissoes_do_cargo(cenario.cargos_x['administrador']) == set(CODIGOS)
    assert _permissoes_do_cargo(cenario.cargos_x['curador']) == {'ver_resultado_conferencia'}


def test_carga_da_migracao_concede_a_empresa_que_ja_existia(cenario):
    # Simula a empresa criada antes da migração: tira as concessões das seis e roda a carga de novo.
    CargoPermissao.objects.filter(cargo__empresa=cenario.x, permissao_id__in=CODIGOS).delete()
    migracao.carregar_acoes_do_acervo(apps_reais, None)
    assert _permissoes_do_cargo(cenario.cargos_x['administrador']) == set(CODIGOS)
    assert _permissoes_do_cargo(cenario.cargos_x['curador']) == {'ver_resultado_conferencia'}
    assert not CargoPermissao.objects.filter(cargo=cenario.cargos_x['tecnico'], permissao_id__in=CODIGOS).exists()


def test_carga_da_migracao_roda_duas_vezes_sem_duplicar(cenario):
    migracao.carregar_acoes_do_acervo(apps_reais, None)
    migracao.carregar_acoes_do_acervo(apps_reais, None)
    assert CargoPermissao.objects.filter(cargo=cenario.cargos_x['administrador'], permissao_id__in=CODIGOS).count() == len(CODIGOS)
    assert Permissao.objects.filter(codigo__in=CODIGOS).count() == len(CODIGOS)


def test_categoria_pessoal_da_migracao_para_empresa_existente_roda_duas_vezes(cenario):
    CategoriaDado.objects.filter(empresa=cenario.x, nome=NOME_CATEGORIA_PESSOAL).delete()
    migracao.carregar_categoria_pessoal(apps_reais, None)
    migracao.carregar_categoria_pessoal(apps_reais, None)
    assert CategoriaDado.objects.filter(empresa=cenario.x, nome=NOME_CATEGORIA_PESSOAL).count() == 1


def test_categoria_pessoal_legada_sem_chave_ganha_a_chave_com_o_mesmo_id(cenario):
    # Legada: criada antes da coluna `chave`, sem ela. A carga atribui 'pessoal' à mesma linha, sem criar outra.
    CategoriaDado.objects.filter(empresa=cenario.x, nome=NOME_CATEGORIA_PESSOAL).delete()
    legada = CategoriaDado.objects.create(empresa=cenario.x, nome=NOME_CATEGORIA_PESSOAL, chave=None)
    migracao.carregar_categoria_pessoal(apps_reais, None)
    legada.refresh_from_db()
    assert legada.chave == 'pessoal'
    assert list(CategoriaDado.objects.filter(empresa=cenario.x, chave='pessoal').values_list('pk', flat=True)) == [legada.pk]


def test_recarga_depois_de_renomear_nao_cria_outra_identidade(cenario):
    CategoriaDado.objects.filter(empresa=cenario.x, nome=NOME_CATEGORIA_PESSOAL).delete()
    legada = CategoriaDado.objects.create(empresa=cenario.x, nome=NOME_CATEGORIA_PESSOAL, chave=None)
    migracao.carregar_categoria_pessoal(apps_reais, None)
    CategoriaDado.objects.filter(pk=legada.pk).update(nome='Dados sensíveis')
    migracao.carregar_categoria_pessoal(apps_reais, None)
    assert list(CategoriaDado.objects.filter(empresa=cenario.x, chave='pessoal').values_list('pk', 'nome')) == [
        (legada.pk, 'Dados sensíveis')]
    assert not CategoriaDado.objects.filter(empresa=cenario.x, nome=NOME_CATEGORIA_PESSOAL).exists()


def test_cargo_personalizado_de_base_curador_nao_ganha_a_acao(cenario):
    # Negativo: cargo personalizado de base curador (de_base falso) não recebe a ação; o Curador de fábrica recebe.
    personalizado = Cargo.objects.create(empresa=cenario.x, nome='Curador personalizado', base='curador')
    migracao.carregar_acoes_do_acervo(apps_reais, None)
    assert _permissoes_do_cargo(personalizado) == set()
    assert _permissoes_do_cargo(cenario.cargos_x['curador']) == {'ver_resultado_conferencia'}


@pytest.mark.parametrize('codigo', SO_DO_ADMINISTRADOR)
def test_curador_de_fabrica_nao_decide_as_acoes_so_do_administrador(cenario, fabrica_pessoa, conceder_direto, codigo):
    # Negativo (R43): o Curador de fábrica não ganha as cinco ações que são só do Administrador.
    curador = fabrica_pessoa('Curador')
    conceder_direto(curador, cenario.cargos_x['curador'], cenario.f1)
    assert pode(curador, codigo, cenario.f1) is False


@pytest.mark.parametrize('base', ['tecnico', 'usuario'])
@pytest.mark.parametrize('codigo', CODIGOS)
def test_tecnico_e_usuario_de_fabrica_nao_recebem_nenhuma_das_seis(cenario, fabrica_pessoa, conceder_direto, base, codigo):
    pessoa = fabrica_pessoa('Sem ação')
    conceder_direto(pessoa, cenario.cargos_x[base], cenario.f1)
    assert pode(pessoa, codigo, cenario.f1) is False


def test_administrador_decide_as_seis_no_escopo(cenario, fabrica_pessoa, conceder_direto):
    administrador = fabrica_pessoa('Administradora')
    conceder_direto(administrador, cenario.cargos_x['administrador'], cenario.f1)
    assert all(pode(administrador, codigo, cenario.f1) for codigo in CODIGOS)


def test_cargo_personalizado_com_ver_resultado_le_o_resultado_so_no_escopo(cenario, fabrica_pessoa, conceder_direto):
    cargo = Cargo.objects.create(empresa=cenario.x, nome='Revisora de resultado', base='tecnico', de_base=False)
    CargoPermissao.objects.create(cargo=cargo, permissao_id='ver_resultado_conferencia')
    pessoa = fabrica_pessoa('Revisora')
    conceder_direto(pessoa, cargo, cenario.f1)
    assert pode(pessoa, 'ver_resultado_conferencia', cenario.f1) is True
    # Fora da fazenda da concessão (F2 é da mesma empresa, mas não está no escopo): nega.
    assert pode(pessoa, 'ver_resultado_conferencia', cenario.f2) is False
    # Outras ações do acervo não vêm junto com a concessão.
    assert pode(pessoa, 'gerenciar_regras_acervo', cenario.f1) is False


def test_cargo_personalizado_sem_a_acao_nao_le_o_resultado(cenario, fabrica_pessoa, conceder_direto):
    cargo = Cargo.objects.create(empresa=cenario.x, nome='Técnica comum', base='tecnico', de_base=False)
    pessoa = fabrica_pessoa('Técnica comum')
    conceder_direto(pessoa, cargo, cenario.f1)
    assert pode(pessoa, 'ver_resultado_conferencia', cenario.f1) is False

