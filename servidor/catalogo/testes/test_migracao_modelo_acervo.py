"""Carga do acervo na migração `catalogo/0004` (spec 014, R4, A3): dá a carga às empresas que já existem, sem duplicar; a volta é noop."""

import uuid
from importlib import import_module

import pytest
from django.apps import apps
from django.db import migrations
from django.utils import timezone

from catalogo.models import CamadaEsperada, Tema
from territorio.models import Empresa

pytestmark = pytest.mark.django_db

migracao = import_module('catalogo.migrations.0004_modelo_acervo')


def _contagens():
    return (Tema.objects.count(), CamadaEsperada.objects.count())


def test_migracao_da_os_seis_tipos_e_as_quatorze_camadas_do_uso_do_solo_a_empresa_que_ja_existe(cenario):
    # `cenario` cria as empresas como dono, sem carga: a migração é que as alcança, como em produção.
    assert not Tema.objects.filter(empresa=cenario.x).exists()
    migracao.carregar_modelo_acervo_congelado(apps, None)
    assert Tema.objects.filter(empresa=cenario.x).count() == 6
    uso = Tema.objects.get(empresa=cenario.x, nome='Uso e Ocupação do Solo')
    assert CamadaEsperada.objects.filter(tema=uso).count() == 14
    assert Tema.objects.filter(empresa=cenario.y).count() == 6  # todas as empresas existentes


def test_migracao_rodada_de_novo_nao_duplica(cenario):
    migracao.carregar_modelo_acervo_congelado(apps, None)
    antes = _contagens()
    migracao.carregar_modelo_acervo_congelado(apps, None)
    assert antes == (12, 78)  # duas empresas, 6 tipos e 39 camadas cada
    assert _contagens() == antes


def test_migracao_alcanca_empresa_arquivada(cenario, plataforma):
    Empresa.objects.filter(pk=cenario.y.pk).update(arquivada_em=timezone.now(), arquivada_por=plataforma, arquivamento=uuid.uuid4())
    migracao.carregar_modelo_acervo_congelado(apps, None)
    assert Tema.objects.filter(empresa=cenario.y).count() == 6


def test_migracao_nao_apaga_nem_altera_tema_que_a_empresa_ja_tinha(cenario):
    Tema.objects.create(empresa=cenario.x, nome='Solo', descricao='Tipo da empresa')
    migracao.carregar_modelo_acervo_congelado(apps, None)
    assert Tema.objects.filter(empresa=cenario.x, nome='Solo', descricao='Tipo da empresa').count() == 1
    assert Tema.objects.filter(empresa=cenario.x).count() == 7


def test_volta_da_migracao_e_noop():
    operacao = migracao.Migration.operations[0]
    assert isinstance(operacao, migrations.RunPython)
    assert operacao.reverse_code is migrations.RunPython.noop
