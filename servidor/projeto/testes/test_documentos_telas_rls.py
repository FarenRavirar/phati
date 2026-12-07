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
from catalogo.armazenamento_memoria import ArmazenamentoEmMemoria
from permissao.models import Cargo, CargoPermissao, CategoriaDado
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


# --- Achado 1 (016 review): ações da linha sob o papel `app`, cada uma no próprio contexto -----------------------------------

ACOES_DE_ESCRITA = ('>Eliminar<', '>Editar validade<', '>Arquivar<')  # linha da lista e da ficha
ACAO_DE_ENVIO = '>Enviar anexo<'  # só no cabeçalho da lista (fazenda e estudo), nunca na ficha


@pytest.fixture
def leitor_x(mundo, cenario, cpf_novo, conceder_direto):
    """Quem só lê anexos da X: `ver` e `baixar_documento`, sem escrever nem eliminar."""
    cargo = Cargo.objects.create(empresa=cenario.x, nome='Só lê anexos', base='usuario', de_base=False)
    CargoPermissao.objects.bulk_create(CargoPermissao(cargo=cargo, permissao_id=codigo) for codigo in ('ver', 'baixar_documento'))
    return _entrar(cpf_novo, conceder_direto, cenario, cargo, cenario.x, categorias=(mundo.dado,))


@pytest.fixture
def anexo_no_estudo(mundo, cenario, admin_x, arm):
    return documentos.enviar_documento(admin_x.pessoa, cenario.f1, PDF, 'estudo.pdf', mundo.categoria, mundo.dado,
                                       estudo=mundo.estudo, agora=AGORA)


def test_acoes_de_escrita_aparecem_para_o_administrador_na_fazenda_no_estudo_e_na_ficha(
        admin_x, cenario, documento, anexo_no_estudo, como_app):
    """Sob `app`, Eliminar, Editar validade, Arquivar e Enviar anexo saem para quem tem a permissão de cada um."""
    lista_fazenda = admin_x.cliente.get(_url('fazenda', empresa_id=cenario.x.pk, fazenda_id=cenario.f1.pk)).content.decode()
    lista_estudo = admin_x.cliente.get(
        _url('estudo', empresa_id=cenario.x.pk, fazenda_id=cenario.f1.pk, estudo_id=anexo_no_estudo.estudo_id)).content.decode()
    ficha = admin_x.cliente.get(_url('anexo_ficha', publico_id=documento.publico_id)).content.decode()
    for html in (lista_fazenda, lista_estudo, ficha):
        for rotulo in ACOES_DE_ESCRITA:
            assert rotulo in html, rotulo
    assert ACAO_DE_ENVIO in lista_fazenda
    assert ACAO_DE_ENVIO in lista_estudo
    assert ACAO_DE_ENVIO not in ficha


def test_acoes_de_escrita_somem_para_quem_so_le_pelo_papel_app(leitor_x, cenario, documento, como_app):
    """Negativo: quem só lê vê o anexo e Baixar, sem Eliminar, Editar validade, Arquivar nem Enviar anexo."""
    html = leitor_x.cliente.get(_url('fazenda', empresa_id=cenario.x.pk, fazenda_id=cenario.f1.pk)).content.decode()
    assert '>Baixar<' in html  # a linha existe: quem lê vê o anexo
    for rotulo in (*ACOES_DE_ESCRITA, ACAO_DE_ENVIO):
        assert rotulo not in html, rotulo
