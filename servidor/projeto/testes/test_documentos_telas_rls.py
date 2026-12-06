"""Telas de anexos sob o papel `app` (016, achados 6, 8, 9, 10 e 11): a RLS vale para a página, não só para o serviço.

Banco transacional com os dois aliases. A sessão de cada pessoa entra antes do `como_app`, e as requisições rodam como `app`
(com a RLS). Antes da correção, cada rota aqui devolvia 500 (`DoesNotExist` ao ler uma relação fora do contexto). Dado
sintético. Caso negativo: a administradora de outra empresa não abre a fazenda da X (404, não 500).
"""

from datetime import datetime, timezone as fuso
from types import SimpleNamespace

import pytest
from django.urls import reverse

from catalogo import documentos
from catalogo.armazenamento import ArmazenamentoDesligado
from catalogo.models import CategoriaDocumento, Estudo, Tema
from catalogo.testes.suporte_anexos import ArmazenamentoEmMemoria
from permissao.models import CategoriaDado
from projeto.testes.test_documentos_paginas import _entrar

pytestmark = pytest.mark.django_db(transaction=True, databases=['default', 'app'])

AGORA = datetime(2026, 12, 5, 12, 0, tzinfo=fuso.utc)
PDF = b'%PDF-1.4\n% sintetico ' + b'x' * 40


@pytest.fixture
def arm(monkeypatch):
    falso = ArmazenamentoEmMemoria()
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: falso)
    return falso


@pytest.fixture
def mundo(catalogo_da_corrida, cenario, arm):
    """Anexo ativo na F1 (e depois arquivado em um teste), categoria, dado e um estudo com revisão de anexo."""
    categoria = CategoriaDocumento.objects.create(empresa=cenario.x, nome='Laudo', validade_usual_dias=30)
    dado = CategoriaDado.objects.create(empresa=cenario.x, nome='Dado sintético')
    tema = Tema.objects.create(empresa=cenario.x, nome='Solo')
    estudo = Estudo.objects.create(empresa=cenario.x, fazenda=cenario.f1, tema=tema, nome='Estudo sintético')
    return SimpleNamespace(categoria=categoria, dado=dado, estudo=estudo)


# Os fixtures que tocam o cenário pedem `mundo` antes: ele recarrega o catálogo (`catalogo_da_corrida`) antes do `cenario`.
@pytest.fixture
def admin_x(mundo, cenario, cpf_novo, conceder_direto):
    """Administrador da X logado antes da troca de papel: a sessão é criada pelo papel dono."""
    return _entrar(cpf_novo, conceder_direto, cenario, cenario.cargos_x['administrador'], cenario.x)


@pytest.fixture
def admin_y(mundo, cenario, cpf_novo, conceder_direto):
    return _entrar(cpf_novo, conceder_direto, cenario, cenario.cargos_y['administrador'], cenario.y)


@pytest.fixture
def documento(mundo, cenario, admin_x):
    return documentos.enviar_documento(admin_x.pessoa, cenario.f1, PDF, 'laudo.pdf', mundo.categoria, mundo.dado, agora=AGORA)


def _url(nome, **kwargs):
    return reverse(nome, kwargs=kwargs)


# --- Achado 6: formulário de envio (GET e reapresentação de erro) sem 500 ----------------------------------------------


def test_formulario_de_envio_e_reapresentacao_de_erro_pelo_papel_app(admin_x, cenario, como_app):
    url = _url('documentos_fazenda', empresa_id=cenario.x.pk, fazenda_id=cenario.f1.pk)
    assert admin_x.cliente.get(url).status_code == 200
    resposta = admin_x.cliente.post(url, {'categoria_documento_id': '', 'categoria_dado_id': ''})
    assert resposta.status_code == 400  # campo ausente: recusa na casca, sem 500


def test_envio_de_outra_empresa_e_404_pelo_papel_app(admin_y, cenario, como_app):
    url = _url('documentos_fazenda', empresa_id=cenario.x.pk, fazenda_id=cenario.f1.pk)
    assert admin_y.cliente.get(url).status_code == 404


# --- Achados 8 e 9: ficha, erro de download e confirmações com a empresa lida na própria RLS ----------------------------


def test_ficha_do_anexo_pelo_papel_app(admin_x, documento, como_app):
    resposta = admin_x.cliente.get(_url('anexo_ficha', publico_id=documento.publico_id))
    assert resposta.status_code == 200
    assert 'Enviado' in resposta.content.decode()  # histórico do envio, com a hora local


def test_erro_de_download_503_pelo_papel_app(admin_x, documento, como_app, monkeypatch):
    monkeypatch.setattr(documentos, 'armazenamento_atual', lambda: ArmazenamentoDesligado())
    resposta = admin_x.cliente.get(_url('anexo_baixar', publico_id=documento.publico_id))
    assert resposta.status_code == 503  # a página do erro lê a empresa e a fazenda dentro da RLS, sem 500


def test_validade_e_eliminacao_com_erro_pelo_papel_app(admin_x, documento, como_app):
    """Reapresentação de erro lê `documento.empresa` para a casca: validade inválida e eliminação sem justificativa."""
    url_validade = _url('anexo_validade', publico_id=documento.publico_id)
    assert admin_x.cliente.post(url_validade, {'validade_em': 'nao-e-data'}).status_code == 400
    url_eliminar = _url('anexo_eliminar', publico_id=documento.publico_id)
    assert admin_x.cliente.post(url_eliminar, {'justificativa': ''}).status_code == 400


# --- Achado 10: fazenda com anexo ativo e arquivado, sem 500 ----------------------------------------------------------


def test_fazenda_com_anexo_arquivado_pelo_papel_app(admin_x, cenario, documento, como_app):
    documentos.arquivar_documento(admin_x.pessoa, documento, agora=AGORA)
    resposta = admin_x.cliente.get(_url('fazenda', empresa_id=cenario.x.pk, fazenda_id=cenario.f1.pk))
    assert resposta.status_code == 200  # antes: 500 (`Fazenda.DoesNotExist` ao listar o anexo arquivado)


# --- Achado 11: menu "Categorias de documento" para o administrador autorizado ----------------------------------------


def test_menu_de_categorias_aparece_para_o_administrador_pelo_papel_app(admin_x, cenario, como_app):
    html = admin_x.cliente.get(_url('fazenda', empresa_id=cenario.x.pk, fazenda_id=cenario.f1.pk)).content.decode()
    assert 'Categorias de documento' in html
