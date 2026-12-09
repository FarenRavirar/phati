"""Toda empresa criada pelo cadastro nasce com a categoria de dado `Geral` (spec 016, decisão de 2026-12-08), e o
Administrador criado já consegue criar outra. Caminho infeliz: quem não pode criar empresa não cria nada. Dado sintético.
"""

import pytest
from django.core.exceptions import PermissionDenied

from permissao import categorias_dado as servico
from permissao.models import CategoriaDado
from territorio.cadastro import criar_empresa

pytestmark = pytest.mark.django_db


def test_empresa_criada_pelo_cadastro_nasce_com_as_categorias_de_fabrica(plataforma, cpf_novo):
    # 017 (T05.12, decisão 28): a fábrica acrescentou "Dado pessoal" a "Geral"; nenhuma outra categoria nasce com a empresa.
    empresa, _, _ = criar_empresa(plataforma, 'Empresa Nova', 'Ana Administradora', 'ana@exemplo.test', cpf_novo())
    nomes = CategoriaDado.objects.filter(empresa=empresa).values_list('nome', flat=True)
    assert sorted(nomes) == ['Dado pessoal', 'Geral']


def test_administrador_criado_pelo_cadastro_cria_categoria_de_dado(plataforma, cpf_novo):
    empresa, administrador, _ = criar_empresa(plataforma, 'Empresa Nova', 'Ana Administradora', 'ana@exemplo.test', cpf_novo())
    categoria = servico.criar_categoria_dado(administrador, empresa, 'Solo')
    assert categoria.empresa_id == empresa.pk


def test_sem_permissao_de_criar_empresa_nao_cria_categoria(cenario, fabrica_pessoa, cpf_novo):
    # Quem não é da plataforma e não tem `criar_empresa` é barrado antes de qualquer escrita.
    intruso = fabrica_pessoa('Sem permissão sintética')
    antes = CategoriaDado.objects.count()
    cpf = cpf_novo()
    with pytest.raises(PermissionDenied):
        criar_empresa(intruso, 'Empresa Intrusa', 'Ana', 'ana@exemplo.test', cpf)
    assert CategoriaDado.objects.count() == antes
