"""Envio de anexo sem categoria (telas §3): o ramo vazio renderiza o aviso, nunca 500.

Regressão do bug da homologação: `anexos_envio.html` passava `icone="paperclip"` (inexistente) ao `componentes/vazio.html`,
e a tag `{% icone %}` levantava `TemplateSyntaxError`. Cobre as três combinações sem categoria: nenhuma, só de documento
e só de dado. Dado sintético.
"""

from types import SimpleNamespace

import pytest
from django.test import Client
from django.urls import reverse

from identidade.models import Pessoa
from permissao.models import CategoriaDado
from catalogo.models import CategoriaDocumento
from projeto.testes.conftest import SENHA

pytestmark = pytest.mark.django_db

AVISO_VAZIO = 'Nenhuma categoria disponível'


def _entrar(cpf_novo, conceder_direto, cargo, escopo):
    cpf = cpf_novo()
    pessoa = Pessoa.objects.criar(nome='Pessoa sintética', email='fulana@exemplo.test', cpf=cpf)
    pessoa.set_password(SENHA)
    pessoa.save()
    conceder_direto(pessoa, cargo, escopo)
    cliente = Client()
    assert cliente.post('/entrar', {'cpf': cpf, 'senha': SENHA}).status_code == 302
    return SimpleNamespace(pessoa=pessoa, cliente=cliente)


def _url_envio(cenario):
    return reverse('documentos_fazenda', kwargs={'empresa_id': cenario.x.pk, 'fazenda_id': cenario.f1.pk})


COMBINACOES = [
    pytest.param(False, False, id='sem-categoria-nenhuma'),
    pytest.param(True, False, id='so-categoria-de-documento'),
    pytest.param(False, True, id='so-categoria-de-dado'),
]


@pytest.mark.parametrize('com_documento, com_dado', COMBINACOES)
def test_envio_sem_categoria_renderiza_o_aviso_vazio(cenario, cpf_novo, conceder_direto, com_documento, com_dado):
    if com_documento:
        CategoriaDocumento.objects.create(empresa=cenario.x, nome='Laudo', validade_usual_dias=30)
    if com_dado:
        CategoriaDado.objects.create(empresa=cenario.x, nome='Dado sintético')
    admin = _entrar(cpf_novo, conceder_direto, cenario.cargos_x['administrador'], cenario.x)
    resposta = admin.cliente.get(_url_envio(cenario))
    assert resposta.status_code == 200
    html = resposta.content.decode()
    assert AVISO_VAZIO in html
    assert 'Categorias de dado' in html  # o vazio diz onde criar (decisão de 2026-12-08)
    assert 'class="ag-vazio-icone"' in html
    assert 'name="chave_envio"' not in html  # sem categoria não há formulário de envio (a casca tem outros forms)


def test_envio_com_as_duas_categorias_mostra_o_formulario_e_nao_o_aviso(cenario, cpf_novo, conceder_direto):
    CategoriaDocumento.objects.create(empresa=cenario.x, nome='Laudo', validade_usual_dias=30)
    CategoriaDado.objects.create(empresa=cenario.x, nome='Dado sintético')
    admin = _entrar(cpf_novo, conceder_direto, cenario.cargos_x['administrador'], cenario.x)
    resposta = admin.cliente.get(_url_envio(cenario))
    assert resposta.status_code == 200
    html = resposta.content.decode()
    assert AVISO_VAZIO not in html
    assert 'name="chave_envio"' in html


def test_envio_sem_permissao_nao_mostra_o_aviso_por_url_direta(cenario, cpf_novo, conceder_direto):
    # Usuário sem cargo na fazenda: 404, sem vazar o ramo vazio nem a existência das categorias.
    CategoriaDado.objects.create(empresa=cenario.x, nome='Dado sintético')
    quem = _entrar(cpf_novo, conceder_direto, cenario.cargos_x['administrador'], cenario.f2)
    resposta = quem.cliente.get(_url_envio(cenario))
    assert resposta.status_code == 404
    assert AVISO_VAZIO not in resposta.content.decode()
