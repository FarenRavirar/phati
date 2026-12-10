"""Regras de fábrica R14 e R15 por empresa (spec 017, decisões 20 e 23; R18).

Dado só sintético. Nascem sem tolerância: o Administrador define (R18). Carga idempotente, pela função de empresa nova e pela
migração 0009 (empresas existentes). Caminho feliz: seed e execução sem tolerância. Infeliz: duas cargas, sem tolerância.
"""

import importlib

import django.apps
import pytest

from catalogo.models import Regra
from catalogo.padroes_pessoais import REGRAS_DE_FABRICA, carregar_padroes_pessoais
from catalogo.regras import executar_regras
from catalogo.testes.test_regras_acervo import _camada, _poligono, _resultado, _revisao, mundo  # noqa: F401  (fixture `mundo`)

CODIGOS = ('aef_fechamento', 'area_util_fechamento')


def _migracao():
    return importlib.import_module('catalogo.migrations.0009_regras_e_marca_atributo')


def test_empresa_nova_recebe_regras_de_fabrica_sem_tolerancia_e_idempotente(cenario):
    carregar_padroes_pessoais(cenario.x)
    carregar_padroes_pessoais(cenario.x)  # segunda carga: nenhuma duplicata
    for codigo in CODIGOS:
        regras = Regra.objects.filter(empresa=cenario.x, codigo=codigo)
        assert regras.count() == 1, codigo
        regra = regras.get()
        assert regra.tipo == 'fechamento'
        assert regra.severidade == 'alerta_de_regra'
        assert 'tolerancia' not in regra.parametros  # R18: o valor é da empresa, nunca do código
    assert {c for c, _p, _m in REGRAS_DE_FABRICA} == set(CODIGOS)


def test_migracao_carrega_regras_de_fabrica_duas_vezes_sem_duplicar(cenario):
    migracao = _migracao()
    migracao._carregar_regras_de_fabrica(django.apps.apps, None)
    migracao._carregar_regras_de_fabrica(django.apps.apps, None)
    for codigo in CODIGOS:
        assert Regra.objects.filter(empresa=cenario.x, codigo=codigo).count() == 1, codigo


def test_regra_de_fabrica_sem_tolerancia_avalia_como_nao_verificado(mundo):
    # Caminho infeliz (R18, R14): a regra de fábrica sem tolerância nunca vira atendido, mesmo com geometria perfeita.
    carregar_padroes_pessoais(mundo.cenario.x)
    regra = Regra.objects.get(empresa=mundo.cenario.x, codigo='aef_fechamento')
    _camada(mundo, 'AEF', [(_poligono(0, 0, 2, 2), {})])
    _camada(mundo, 'AEF Aberta', [(_poligono(0, 0, 1, 2), {})])
    _camada(mundo, 'ARD', [(_poligono(1, 0, 2, 2), {})])
    execucao = executar_regras(mundo.pessoa, _revisao(mundo), [regra])
    resultado = _resultado(execucao, 'aef_fechamento')
    assert resultado.estado == 'nao_verificado'
    assert resultado.motivo == 'tolerância não definida pela empresa'


@pytest.mark.parametrize('codigo', CODIGOS)
def test_regra_de_fabrica_sem_camada_na_revisao_e_nao_verificado(mundo, codigo):
    # Caminho infeliz: classe da regra ausente na revisão não vira atendido nem zero.
    carregar_padroes_pessoais(mundo.cenario.x)
    regra = Regra.objects.get(empresa=mundo.cenario.x, codigo=codigo)
    _camada(mundo, 'AEF', [(_poligono(0, 0, 2, 2), {})])
    execucao = executar_regras(mundo.pessoa, _revisao(mundo), [regra])
    assert _resultado(execucao, codigo).estado == 'nao_verificado'


def test_regra_de_fabrica_com_tolerancia_sem_camada_mostra_camada_ausente(mundo):
    # Caso com tolerância definida (decisão da empresa): a ausência de classe aparece como motivo, não como tolerância.
    carregar_padroes_pessoais(mundo.cenario.x)
    regra = Regra.objects.get(empresa=mundo.cenario.x, codigo='aef_fechamento')
    Regra.objects.filter(pk=regra.pk).update(parametros={**regra.parametros, 'tolerancia': 0.5})
    regra.refresh_from_db()
    _camada(mundo, 'AEF', [(_poligono(0, 0, 2, 2), {})])
    execucao = executar_regras(mundo.pessoa, _revisao(mundo), [regra])
    resultado = _resultado(execucao, 'aef_fechamento')
    assert resultado.estado == 'nao_verificado'
    assert resultado.motivo.startswith('camada ausente na revisão')
    assert 'tolerância não definida' not in resultado.motivo
