"""Guard do adaptador em memória de `armazenamento_atual` (016 T7.1): liga só em teste de navegador, recusa no resto."""

import pytest
from django.core.exceptions import ImproperlyConfigured

from catalogo import armazenamento
from catalogo.armazenamento import ArmazenamentoDesligado, armazenamento_atual
from catalogo.armazenamento_memoria import ArmazenamentoEmMemoria


@pytest.fixture(autouse=True)
def memoria_zerada(monkeypatch):
    monkeypatch.setattr(armazenamento, '_memoria_de_teste', None)


def test_memoria_em_ambiente_teste_liga_o_adaptador_em_memoria_e_o_mesmo_entre_chamadas(settings):
    settings.ARMAZENAMENTO_TESTE = 'memoria'
    settings.AMBIENTE = 'teste'
    primeiro = armazenamento_atual()
    assert isinstance(primeiro, ArmazenamentoEmMemoria)
    # o mesmo objeto entre requisições: o envio e o download de um teste de navegador enxergam o mesmo arquivo
    assert armazenamento_atual() is primeiro


@pytest.mark.parametrize('ambiente', ['producao', 'homologacao', 'local', ''])
def test_memoria_fora_do_ambiente_teste_e_recusada(settings, ambiente):
    settings.ARMAZENAMENTO_TESTE = 'memoria'
    settings.AMBIENTE = ambiente
    with pytest.raises(ImproperlyConfigured, match='PHATI_ARMAZENAMENTO_TESTE só vale'):
        armazenamento_atual()


@pytest.mark.parametrize('valor', ['nuvem', 'Memoria', 'sim'])
def test_valor_desconhecido_em_ambiente_teste_e_recusado(settings, valor):
    settings.ARMAZENAMENTO_TESTE = valor
    settings.AMBIENTE = 'teste'
    with pytest.raises(ImproperlyConfigured):
        armazenamento_atual()


def test_sem_variavel_o_comportamento_nao_muda(settings):
    settings.ARMAZENAMENTO_TESTE = ''
    settings.AMBIENTE = 'teste'
    settings.CLOUDINARY_URL = ''
    assert isinstance(armazenamento_atual(), ArmazenamentoDesligado)
