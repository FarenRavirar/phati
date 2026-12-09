"""Padrões pessoais de fábrica (spec 017, T05.12; R5, R33, decisão 28; A24). Dado sintético.

A lista de padrões vem do serviço; a casa de nome (palavra inteira, sem acento e sem caixa) tem caso feliz e infeliz.
"""

import pytest
from django.utils import timezone

from catalogo.models import Regra
from catalogo.padroes_pessoais import carregar_padroes_pessoais, casa, padroes_vivos
from permissao.categorias_dado import NOME_CATEGORIA_PESSOAL
from permissao.models import CategoriaDado
from territorio.cadastro import criar_empresa


def test_carga_de_fabrica_cria_a_categoria_e_os_nove_padroes(cenario):
    carregar_padroes_pessoais(cenario.x)
    assert CategoriaDado.objects.filter(empresa=cenario.x, nome=NOME_CATEGORIA_PESSOAL).count() == 1
    assert Regra.objects.filter(empresa=cenario.x, tipo='classificacao').count() == 9
    assert set(padroes_vivos(cenario.x.pk)) == {
        'cpf', 'cnpj', 'rg', 'titular', 'proprietario', 'telefone', 'e mail', 'email', 'endereco pessoal'
    }


def test_seed_rodado_duas_vezes_nao_duplica(cenario):
    carregar_padroes_pessoais(cenario.x)
    carregar_padroes_pessoais(cenario.x)
    assert Regra.objects.filter(empresa=cenario.x, tipo='classificacao').count() == 9
    assert CategoriaDado.objects.filter(empresa=cenario.x, nome=NOME_CATEGORIA_PESSOAL).count() == 1


def test_padrao_arquivado_sai_da_lista_viva(cenario):
    carregar_padroes_pessoais(cenario.x)
    Regra.objects.filter(empresa=cenario.x, codigo='pessoal_cpf').update(arquivada_em=timezone.now())
    assert 'cpf' not in padroes_vivos(cenario.x.pk)


def test_padroes_sao_da_empresa_e_nao_vazam_para_outra(cenario):
    carregar_padroes_pessoais(cenario.x)
    assert padroes_vivos(cenario.y.pk) == []


def test_criar_empresa_ja_nasce_com_os_padroes_de_fabrica(plataforma, cpf_novo):
    empresa, _administrador, _senha = criar_empresa(plataforma, 'Empresa Padrões', 'Administradora Sintética', 'admin@exemplo.test', cpf_novo())
    assert len(padroes_vivos(empresa.pk)) == 9
    assert CategoriaDado.objects.filter(empresa=empresa, nome=NOME_CATEGORIA_PESSOAL).count() == 1


@pytest.mark.parametrize('nome,padrao,esperado', [
    ('CPF_titular', 'cpf', True),
    ('Titular', 'titular', True),
    ('Telefone celular', 'telefone', True),
    ('RG do titular', 'rg', True),
    ('E-MAIL', 'e mail', True),
    ('endereço pessoal', 'endereco pessoal', True),
    ('CPF–contato', 'cpf', True),  # travessão (en dash) separa, como o hífen
    ('CPF-contato', 'cpf', True),
    ('Endereço pessoal', 'endereco pessoal', True),  # ç em NFD: a marca combinante não quebra a palavra
    ('CPFcontato', 'cpf', False),  # sem separador, é uma palavra só
    ('Organização', 'rg', False),
    ('Área total', 'cpf', False),
    ('', 'cpf', False),
    ('cpf', '', False),
])
def test_casa_por_palavra_inteira_sem_acento_e_sem_caixa(nome, padrao, esperado):
    assert casa(nome, padrao) is esperado
